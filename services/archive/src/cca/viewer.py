"""Read-only local web viewer data access.

The viewer is a derived, read-only surface over the archive: it never writes,
never deletes and never talks to ChatGPT. Query semantics mirror
``cca.render.readable`` so the web page shows the same logical conversation as
the Markdown readable view:

* every archived ``message_nodes`` row of the conversation is shown, ordered by
  ``sequence`` (unknown sequences last), then ``first_seen_at``, then the
  provider message key;
* one node is one logical message; per node the most recent *settled* version
  with a body is displayed (the browser's selected branch is not claimed);
* the displayed version is labelled ``provider`` when a provider-history
  capture is used (directly, or because the newer DOM capture only echoes the
  same visible text) and ``dom`` when only the rendered page is available;
* nodes without any body or asset are skipped;
* an attachment is only linkable when its bytes are archived (``verified_blob``
  and the blob file exists); references without bytes are shown as references.

Everything is served from the per-account ``index/archive.sqlite3`` opened in
read-only mode; no archive file is modified by viewing.
"""

from __future__ import annotations

import json
import mimetypes
import re
import sqlite3
from collections import Counter
from pathlib import Path
from typing import Any

from .render.markup import visible_text
from .render.presentation import MessagePresentation
from .render.images import ImagePresentation, _structure_blocks

LEGACY_ACCOUNT = "local"
"""Account id used for the control/legacy root archive."""

DEFAULT_LIMIT = 100
MAX_LIMIT = 200

_MAX_QUERY_CHARS = 200
_MAX_SEARCH_HITS = 100
_CONFIRMED_CONVERSATION_SQL = (
    "(NULLIF(trim(c.title, ' ' || char(9) || char(10) || char(13)), '') IS NOT NULL"
    " OR EXISTS (SELECT 1 FROM message_nodes n WHERE n.conversation_id = c.id)"
    " OR EXISTS (SELECT 1 FROM asset_refs a WHERE a.conversation_id = c.id)"
    " OR EXISTS (SELECT 1 FROM snapshots s WHERE s.conversation_id = c.id"
    " AND s.completeness = 'provider_history_api'))"
)
_LAST_ACTIVITY_SQL = (
    "COALESCE((SELECT MAX(v.provider_created_at) FROM message_nodes n"
    " JOIN message_versions v ON v.node_id = n.id"
    " WHERE n.conversation_id = c.id AND n.role IN ('user', 'assistant')),"
    " (SELECT MAX(n.first_seen_at) FROM message_nodes n"
    " WHERE n.conversation_id = c.id AND n.role IN ('user', 'assistant')),"
    " c.first_seen_at)"
)


_ACCOUNT_RE = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")
_CONVERSATION_RE = re.compile(r"^[0-9a-zA-Z-]{8,80}$")
_ASSET_RE = re.compile(r"^[0-9a-zA-Z-]{8,80}$")

_WARNING_NOTES = {
    "visible_dom_only": "该会话的最近快照来自网页 DOM，可能缺少部分消息。",
    "asset_references_not_materialized": "部分附件只有引用记录，原件未备份。",
    "assistant_without_user_bubble": "部分助手回复缺少对应的用户消息。",
    "turn_without_assistant": "部分轮次缺少助手回复。",
    "virtualized_list_possible": "页面可能使用虚拟列表，捕获到的消息可能不完整。",
    "history_api_branch_unresolved": "历史数据中的当前分支不完整。",
    "no_visible_messages": "最近快照没有可见消息。",
    "pending_local_conversation_owner": "该会话仍在本地待归属。",
}

_ASSET_STATUS_NOTES = {
    "verified_blob": "已验证备份",
    "referenced_only": "仅引用，未备份",
    "failed": "备份失败",
}

_INLINE_TYPES = {
    "image/png": "image/png",
    "image/jpeg": "image/jpeg",
    "image/gif": "image/gif",
    "image/webp": "image/webp",
    "image/avif": "image/avif",
    "image/bmp": "image/bmp",
    "image/x-icon": "image/x-icon",
    "text/plain": "text/plain; charset=utf-8",
}



def _inline_aliases(blocks: list[dict[str, Any]]) -> dict[str, str]:
    aliases = {}
    for block in blocks:
        if not isinstance(block, dict):
            continue
        key, legacy = block.get("asset_key"), block.get("legacy_asset_key")
        if block.get("kind") == "image" and isinstance(key, str) and isinstance(legacy, str):
            scope, separator, _digest = key.partition(":inline:")
            if separator and legacy.startswith(scope + ":asset:"):
                aliases[legacy] = key
        children = block.get("children")
        if isinstance(children, list):
            aliases.update(_inline_aliases(children))
    return aliases




def _user_asset_rows(rows: list[sqlite3.Row]) -> list[sqlite3.Row]:
    def position(row: sqlite3.Row) -> int:
        suffix = str(row["asset_key"]).rpartition(":multimodal:")[2]
        return int(suffix) if suffix and suffix.isascii() and suffix.isdecimal() and len(suffix) < 8 else 1_000_000_000

    seen: set[str] = set()
    result = []
    for row in sorted(rows, key=position):
        mime = (row["mime_hint"] or row["blob_mime"] or "").lower()
        digest = row["blob_sha256"] if row["status"] == "verified_blob" and mime.startswith("image/") else None
        if digest in seen:
            continue
        if digest:
            seen.add(digest)
        result.append(row)
    return result


def _visible_assets(
    assets: list[dict[str, Any]], aliases: dict[str, str], structure: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    verified = {asset["key"]: asset for asset in assets if asset["url"]}
    if not verified:
        return assets
    names = Counter(asset["name"] for asset in verified.values())
    # Lazy placeholders and repeated images can shift numeric DOM keys.
    # Only reconcile a unique title within this message and an explicit inline alias.
    legacy_names = Counter(a["name"] for a in assets if a["status"] == "referenced_only")
    named = {
        (key.partition(":inline:")[0], asset["name"]): key
        for key, asset in verified.items()
        if key in aliases.values() and ":inline:" in key and asset["mime"].lower().startswith("image/")
        and asset["name"] and asset["name"] != "内嵌图片" and names[asset["name"]] == 1
    }
    for asset in assets:
        scope, _, index = asset["key"].partition(":asset:")
        name = asset["name"]
        if index.isdecimal() and legacy_names[name] == 1 and (scope, name) in named:
            aliases[asset["key"]] = named[scope, name]

    # Older DOM captures assigned numeric keys before recording explicit aliases.
    # Require the image's position and unique archived title to agree.
    images = (block for block in _structure_blocks(structure) if block.get("kind") == "image")
    for position, block in enumerate(images):
        key = block.get("asset_key")
        if not isinstance(key, str) or key not in verified or block.get("legacy_asset_key"):
            continue
        scope, separator, _digest = key.partition(":inline:")
        asset = verified[key]
        name = asset["name"]
        if separator and asset["mime"].lower().startswith("image/") and names[name] == 1 and block.get("alt") == name:
            aliases.setdefault(f"{scope}:asset:{position}", key)

    return [
        asset for asset in assets
        if not (
            asset["status"] == "referenced_only"
            and (not asset["mime"] or asset["mime"].lower().startswith("image/"))
            and (replacement := verified.get(aliases.get(asset["key"])))
            and replacement["name"] == asset["name"]
        )
    ]


class ViewerError(Exception):
    """A viewer request that cannot be served (mapped to an HTTP error)."""

    def __init__(self, code: str, http_status: int = 404, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code
        self.http_status = http_status
        self.message = message or code

    def to_payload(self) -> dict[str, Any]:
        return {"error": {"code": self.code, "message": self.message}}


class Viewer:
    """Read-only queries over the archive for the local web page."""

    def __init__(self, control_root: Path) -> None:
        self.control_root = Path(control_root).resolve()
        self.web_dir = Path(__file__).with_name("web")

    # --- accounts -----------------------------------------------------------
    def accounts(self) -> list[dict[str, Any]]:
        roots = self._account_roots()
        summaries: list[dict[str, Any]] = []
        for account_id, root in roots.items():
            legacy = account_id == LEGACY_ACCOUNT
            summaries.append(self._account_summary(account_id, root, legacy=legacy))
        summaries.sort(
            key=lambda item: (item["last_active_at"] or "", item["id"]), reverse=True
        )
        if summaries:
            summaries[0]["default"] = True
        return summaries

    def account_label(self, account_id: str) -> str:
        if account_id == LEGACY_ACCOUNT:
            return "本机历史归档"
        try:
            state = json.loads((self.control_root / "state" / "accounts.json").read_text("utf-8"))
            entry = state.get("accounts", {}).get(account_id, {})
            email = entry.get("email")
            if isinstance(email, str) and email:
                return email
        except (OSError, ValueError, AttributeError):
            pass
        short = account_id[5:] if account_id.startswith("acct-") else account_id
        return f"账号 {short[:8]}" if short else "账号"

    def _account_summary(
        self, account_id: str, root: Path, *, legacy: bool
    ) -> dict[str, Any]:
        connection = self._connect(root)
        try:
            row = connection.execute(
                "SELECT COUNT(*) AS total, MAX(last_seen_at) AS last FROM conversations c"
                f" WHERE {_CONFIRMED_CONVERSATION_SQL}"
            ).fetchone()
            labels = [
                item["label"]
                for item in connection.execute(
                    "SELECT label FROM scopes ORDER BY created_at, id"
                ).fetchall()
            ]
        finally:
            connection.close()
        scope_labels = [label for label in labels if isinstance(label, str) and label]
        label = self.account_label(account_id)
        if legacy and scope_labels:
            label = f"本机历史归档（{scope_labels[0]}）"
        return {
            "id": account_id,
            "label": label,
            "conversations": int(row["total"] or 0),
            "last_active_at": row["last"],
            "legacy": legacy,
            "scopes": scope_labels,
            "default": False,
        }

    def _account_roots(self) -> dict[str, Path]:
        mapping: dict[str, Path] = {}
        state_path = self.control_root / "state" / "accounts.json"
        try:
            state = json.loads(state_path.read_text("utf-8"))
        except (OSError, ValueError):
            state = {}
        accounts = state.get("accounts") if isinstance(state, dict) else None
        if isinstance(accounts, dict):
            for account_id in sorted(accounts):
                entry = accounts[account_id]
                if not _ACCOUNT_RE.match(account_id):
                    continue
                root_relative = entry.get("root") if isinstance(entry, dict) else None
                if not isinstance(root_relative, str) or not root_relative:
                    continue
                root = self._safe_child(root_relative)
                if root is None or not self._db_path(root).is_file():
                    continue
                mapping[account_id] = root
        legacy_root = self.control_root
        claimed_control = any(
            root == legacy_root.resolve() for root in mapping.values()
        )
        if not claimed_control and self._db_path(legacy_root).is_file():
            mapping.setdefault(LEGACY_ACCOUNT, legacy_root)
        return mapping

    def _root_for(self, account_id: str) -> Path:
        if not isinstance(account_id, str) or not _ACCOUNT_RE.match(account_id):
            raise ViewerError("unknown_account", 404, "unknown account")
        roots = self._account_roots()
        root = roots.get(account_id)
        if root is None:
            raise ViewerError("unknown_account", 404, "unknown account")
        return root

    def _safe_child(self, relative: str) -> Path | None:
        try:
            candidate = (self.control_root / relative).resolve()
        except OSError:
            return None
        control = self.control_root.resolve()
        if candidate == control or control in candidate.parents:
            return candidate
        return None

    # --- conversations ------------------------------------------------------
    def conversations(
        self,
        account_id: str,
        query: str | None = None,
        limit: int = DEFAULT_LIMIT,
        offset: int = 0,
    ) -> dict[str, Any]:
        root = self._root_for(account_id)
        limit = max(1, min(int(limit), MAX_LIMIT))
        offset = max(0, int(offset))
        needle = (query or "").strip()[:_MAX_QUERY_CHARS]
        matcher = re.compile(re.escape(needle), re.IGNORECASE | re.ASCII) if needle else None
        clause = f" WHERE {_CONFIRMED_CONVERSATION_SQL}"
        params: list[Any] = []
        if needle:
            escaped = (
                needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            )
            pattern = f"%{escaped}%"
            clause += (
                " AND (viewer_title(c.title) LIKE ? ESCAPE '\\' OR EXISTS ("
                "SELECT 1 FROM message_versions v"
                " JOIN message_nodes n ON n.id = v.node_id"
                " WHERE n.conversation_id = c.id AND v.text LIKE ? ESCAPE '\\'))"
            )
            params = [pattern, pattern]
        connection = self._connect(root)
        try:
            if matcher:
                connection.create_function("viewer_title", 1, self._clean_title, deterministic=True)
            total = 0 if matcher else int(
                connection.execute(f"SELECT COUNT(*) FROM conversations c{clause}").fetchone()[0]
            )
            rows = connection.execute(
                "SELECT c.id AS id, c.title AS title, c.last_seen_at AS last_seen_at,"
                f" {_LAST_ACTIVITY_SQL} AS last_activity_at,"
                " (SELECT COUNT(*) FROM message_nodes n"
                "  WHERE n.conversation_id = c.id) AS message_count"
                f" FROM conversations c{clause}"
                " ORDER BY last_activity_at DESC, c.id" + ("" if matcher else " LIMIT ? OFFSET ?"),
                params if matcher else [limit, offset],
            )
            items = []
            for row in rows:
                item = {
                    "id": row["id"],
                    "title": self._clean_title(row["title"]),
                    "last_seen_at": row["last_seen_at"],
                    "last_activity_at": row["last_activity_at"],
                    "message_count": int(row["message_count"] or 0),
                }
                if matcher:
                    hits, count = self._search_hits(connection, root, row["id"], pattern, matcher)
                    if not count and not matcher.search(item["title"]):
                        continue
                    total += 1
                    if total <= offset or len(items) >= limit:
                        continue
                    item.update(search_hits=hits, search_hit_count=count)
                items.append(item)
        finally:
            connection.close()
        return {
            "account": account_id,
            "query": needle,
            "total": total,
            "limit": limit,
            "offset": offset,
            "conversations": items,
        }

    def _search_hits(
        self, connection: sqlite3.Connection, root: Path, conversation_id: str,
        pattern: str, matcher: re.Pattern[str],
    ) -> tuple[list[dict[str, Any]], int]:
        provider_floor = connection.execute(
            "SELECT MAX(observed_at) FROM snapshots WHERE conversation_id = ? AND source = 'history_api'",
            (conversation_id,),
        ).fetchone()[0] or ""
        by_node: dict[str, list[sqlite3.Row]] = {}
        for version in connection.execute(
            "SELECT v.* FROM message_nodes n JOIN message_versions v ON v.node_id = n.id"
            " WHERE n.conversation_id = ? AND EXISTS (SELECT 1 FROM message_versions hit"
            " WHERE hit.node_id = n.id AND hit.text LIKE ? ESCAPE '\\')"
            " ORDER BY (n.sequence IS NULL), n.sequence, n.first_seen_at, n.provider_message_key, v.observed_at, v.id",
            (conversation_id, pattern),
        ):
            by_node.setdefault(version["node_id"], []).append(version)
        hits: list[dict[str, Any]] = []
        count = 0
        for node_id, versions in by_node.items():
            version, _, _ = self._choose_version(versions, root, {}, provider_floor)
            text = (version["text"] or "") if version is not None else ""
            for occurrence, match in enumerate(matcher.finditer(text)):
                count += 1
                if len(hits) >= _MAX_SEARCH_HITS:
                    continue
                start, end = match.span()
                before = text[max(0, start - 16):start].rsplit("\n", 1)[-1]
                after = text[end:end + 44].split("\n", 1)[0]
                hits.append({
                    "message_id": node_id,
                    "occurrence": occurrence,
                    "before": ("…" if start > len(before) and text[start - len(before) - 1] != "\n" else "") + before,
                    "match": match.group(),
                    "after": after + ("…" if end + len(after) < len(text) and text[end + len(after)] != "\n" else ""),
                })
        return hits, count

    # --- conversation detail ------------------------------------------------
    def conversation(self, account_id: str, conversation_id: str) -> dict[str, Any]:
        if not isinstance(conversation_id, str) or not _CONVERSATION_RE.match(
            conversation_id
        ):
            raise ViewerError("unknown_conversation", 404, "unknown conversation")
        root = self._root_for(account_id)
        connection = self._connect(root)
        try:
            conversation = connection.execute(
                f"SELECT c.*, {_LAST_ACTIVITY_SQL} AS last_activity_at FROM conversations c WHERE c.id = ?",
                (conversation_id,),
            ).fetchone()
            if conversation is None:
                conversation = connection.execute(
                    f"SELECT c.*, {_LAST_ACTIVITY_SQL} AS last_activity_at FROM conversations c WHERE c.source_key = ?",
                    (conversation_id,),
                ).fetchone()
            if conversation is None:
                raise ViewerError("unknown_conversation", 404, "unknown conversation")
            conversation_id = conversation["id"]
            nodes = connection.execute(
                "SELECT * FROM message_nodes WHERE conversation_id = ?"
                " ORDER BY (sequence IS NULL), sequence, first_seen_at,"
                " provider_message_key",
                (conversation_id,),
            ).fetchall()
            versions_by_node: dict[str, list[sqlite3.Row]] = {}
            for version in connection.execute(
                "SELECT * FROM message_versions WHERE node_id IN"
                " (SELECT id FROM message_nodes WHERE conversation_id = ?)"
                " ORDER BY observed_at, id",
                (conversation_id,),
            ).fetchall():
                versions_by_node.setdefault(version["node_id"], []).append(version)
            assets = connection.execute(
                "SELECT asset_refs.*, blobs.mime_hint AS blob_mime FROM asset_refs"
            " LEFT JOIN blobs ON blobs.sha256 = asset_refs.blob_sha256"
            " WHERE conversation_id = ?"
                " ORDER BY created_at, id",
                (conversation_id,),
            ).fetchall()
            latest_snapshot = connection.execute(
                "SELECT * FROM snapshots WHERE conversation_id = ?"
                " ORDER BY observed_at DESC, id DESC LIMIT 1",
                (conversation_id,),
            ).fetchone()
            latest_provider_snapshot = connection.execute(
                "SELECT * FROM snapshots WHERE conversation_id = ?"
                " AND completeness = 'provider_history_api'"
                " ORDER BY observed_at DESC, id DESC LIMIT 1",
                (conversation_id,),
            ).fetchone()
            provider_floor_row = connection.execute(
                "SELECT MAX(observed_at) AS value FROM snapshots"
                " WHERE conversation_id = ? AND source = 'history_api'",
                (conversation_id,),
            ).fetchone()
            provider_floor = (provider_floor_row["value"] or "") if provider_floor_row else ""
        finally:
            connection.close()

        assets_by_node: dict[str, list[sqlite3.Row]] = {}
        for asset in assets:
            node_id = asset["message_node_id"]
            if node_id:
                assets_by_node.setdefault(node_id, []).append(asset)

        payload_cache: dict[str, dict[str, Any]] = {}
        messages: list[dict[str, Any]] = []
        shown_assets: set[str] = set()
        skipped_nodes = 0
        for node in nodes:
            versions = versions_by_node.get(node["id"], [])
            version, _settled, source = self._choose_version(
                versions, root, payload_cache, provider_floor
            )
            structure = self._structure(version, root, payload_cache)
            payload = self._version_payload(version, root, payload_cache) if version is not None else {}
            warnings = payload.get("warnings")
            warnings = warnings if isinstance(warnings, list) else []
            text = (version["text"] or "") if version is not None else ""
            node_assets = assets_by_node.get(node["id"], [])
            if not (text.strip() or structure or node_assets):
                skipped_nodes += 1
                continue
            for asset in node_assets:
                shown_assets.add(asset["id"])
            provider_at = (
                version["provider_created_at"]
                if version is not None and "provider_created_at" in version.keys()
                else None
            )
            provider_finished = (
                version["provider_updated_at"]
                if version is not None and "provider_updated_at" in version.keys()
                else None
            )
            observed_at = (
                version["observed_at"] if version is not None else node["last_seen_at"]
            )
            rows_for_view = _user_asset_rows(node_assets) if node["role"] == "user" else node_assets
            asset_views = [self._asset_view(asset, account_id, root) for asset in rows_for_view]
            aliases = _inline_aliases(structure)
            if not aliases and any(asset["url"] for asset in asset_views) and any(
                asset["status"] == "referenced_only" for asset in asset_views
            ):
                for other in reversed(versions):
                    if other is version or other["stream_state"] != "settled":
                        continue
                    blocks = self._version_payload(other, root, payload_cache).get("structure")
                    if isinstance(blocks, list):
                        evidence = _inline_aliases(blocks)
                        if evidence:
                            aliases = evidence
                            break
            if source == "provider":
                structure = ImagePresentation(
                    lambda item: self._version_payload(item, root, payload_cache)
                ).resolve(structure, versions, asset_views)
                aliases.update(_inline_aliases(structure))
            tool_kind = None
            if source == "provider" and node["role"] == "assistant":
                if "history_api_tool_output" in warnings:
                    tool_kind = "output"
                elif "history_api_tool_code" in warnings:
                    tool_kind = "code"
            messages.append(
                {
                    "id": node["id"],
                    "tool_kind": tool_kind,
                    "role": node["role"],
                    # ``at`` is the message's real send time when the history API
                    # reported it; DOM-only captures fall back to the capture time
                    # and the UI marks them as approximations.
                    "at": provider_at or observed_at,
                    "at_is_provider": provider_at is not None,
                    "finished_at": provider_finished,
                    "observed_at": observed_at,
                    "text": text,
                    "content_kind": version["content_kind"] if version is not None else "text",
                    "structure": structure,
                    "capture_limited": any(code in warnings for code in (
                        "structure_capture_limited", "svg_capture_limited", "history_api_text_truncated",
                    )),
                    "unfinished": bool(
                        version is not None and version["stream_state"] != "settled"
                    ),
                    "versions": len(versions),
                    "source": source,
                    "assets": _visible_assets(asset_views, aliases, structure),
                }
            )
        # Earlier captures marked only outputs. Match a contiguous sequence
        # of interpreter-only blocks immediately preceding a marked result.
        for index in range(len(messages) - 2, -1, -1):
            message = messages[index]
            if (messages[index + 1]["tool_kind"] and not message["tool_kind"]
                    and message["source"] == "provider" and message["role"] == "assistant"
                    and re.fullmatch(r"```(?:unknown|python3)\n(?:(?!^```).)*\n```", message["text"], re.S | re.M)):
                message["tool_kind"] = "code"
        unlinked = [
            self._asset_view(asset, account_id, root)
            for asset in assets
            if asset["id"] not in shown_assets
        ]
        has_dom_only_message = any(message["source"] != "provider" for message in messages)
        provenance_snapshot = (
            latest_provider_snapshot
            if latest_provider_snapshot is not None and not has_dom_only_message
            else latest_snapshot
        )
        provenance = self._provenance(
            provenance_snapshot, unverified_assets=any(
                asset["status"] != "verified_blob"
                for asset in [*unlinked, *(asset for message in messages for asset in message["assets"])]
            )
        )
        return {
            "account": account_id,
            "conversation": {
                "id": conversation_id,
                "title": self._clean_title(conversation["title"]),
                "source_key": conversation["source_key"],
                "first_seen_at": conversation["first_seen_at"],
                "last_seen_at": conversation["last_seen_at"],
                "last_activity_at": conversation["last_activity_at"],
                "message_count": len(messages),
                "skipped_nodes": skipped_nodes,
            },
            "provenance": provenance,
            "messages": messages,
            "unlinked_assets": unlinked,
        }

    # --- attachment bytes ---------------------------------------------------
    def asset_file(self, account_id: str, asset_ref_id: str) -> dict[str, Any]:
        if not isinstance(asset_ref_id, str) or not _ASSET_RE.match(asset_ref_id):
            raise ViewerError("unknown_asset", 404, "unknown asset")
        root = self._root_for(account_id)
        connection = self._connect(root)
        try:
            asset = connection.execute(
                "SELECT asset_refs.*, blobs.mime_hint AS blob_mime FROM asset_refs"
                " LEFT JOIN blobs ON blobs.sha256 = asset_refs.blob_sha256"
                " WHERE asset_refs.id = ?", (asset_ref_id,)
            ).fetchone()
        finally:
            connection.close()
        if asset is None:
            raise ViewerError("unknown_asset", 404, "unknown asset")
        if asset["status"] != "verified_blob" or not asset["blob_sha256"]:
            raise ViewerError(
                "asset_not_backed_up", 404, "attachment bytes are not archived"
            )
        sha = str(asset["blob_sha256"])
        path = root / "blobs" / "sha256" / sha[:2] / sha
        try:
            resolved = path.resolve()
        except OSError:
            raise ViewerError("asset_missing", 404, "attachment file is missing")
        if resolved != path or not resolved.is_file():
            raise ViewerError("asset_missing", 404, "attachment file is missing")
        filename = self._asset_filename(asset)
        mime = (asset["mime_hint"] or asset["blob_mime"] or "").strip()
        if not mime:
            mime = mimetypes.guess_type(filename)[0] or ""
        media_type = mime.partition(";")[0].strip().lower()
        return {
            "path": resolved,
            "filename": filename,
            "mime": _INLINE_TYPES.get(media_type, "application/octet-stream"),
            "size": resolved.stat().st_size,
        }

    # --- helpers ------------------------------------------------------------
    def _db_path(self, root: Path) -> Path:
        return root / "index" / "archive.sqlite3"

    def _connect(self, root: Path) -> sqlite3.Connection:
        db_path = self._db_path(root)
        if not db_path.is_file():
            raise ViewerError("unknown_account", 404, "unknown account")
        connection = sqlite3.connect(
            f"{db_path.resolve().as_uri()}?mode=ro", uri=True, timeout=10.0
        )
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA query_only = ON")
        return connection

    def _choose_version(
        self, versions: list[sqlite3.Row], root: Path,
        cache: dict[str, dict[str, Any]], provider_floor: str = "",
    ) -> tuple[sqlite3.Row | None, bool, str]:
        return MessagePresentation(
            lambda version: self._version_payload(version, root, cache)
        ).choose_version(versions, provider_floor)

    def _structure(
        self, version: sqlite3.Row | None, root: Path,
        cache: dict[str, dict[str, Any]],
    ) -> list[dict[str, Any]]:
        return MessagePresentation(
            lambda item: self._version_payload(item, root, cache)
        ).structure(version)

    def _version_payload(
        self,
        version: sqlite3.Row,
        root: Path,
        cache: dict[str, dict[str, Any]],
    ) -> dict[str, Any]:
        raw_path = version["raw_path"]
        if not raw_path:
            return {}
        event = self._load_raw(raw_path, root, cache)
        payload = event.get("payload") if isinstance(event, dict) else None
        return payload if isinstance(payload, dict) else {}

    def _load_raw(
        self, raw_path: str, root: Path, cache: dict[str, dict[str, Any]]
    ) -> dict[str, Any]:
        cached = cache.get(raw_path)
        if cached is not None:
            return cached
        data: dict[str, Any] = {}
        try:
            candidate = (root / raw_path).resolve()
            if root.resolve() in candidate.parents or candidate.parent == root.resolve():
                with open(candidate, "r", encoding="utf-8") as handle:
                    loaded = json.load(handle)
                if isinstance(loaded, dict):
                    data = loaded
        except (OSError, ValueError):
            data = {}
        cache[raw_path] = data
        return data

    def _provenance(
        self, snapshot: sqlite3.Row | None, *, unverified_assets: bool = True
    ) -> dict[str, Any]:
        if snapshot is None:
            return {
                "snapshot_at": None,
                "evidence": "unknown",
                "warnings": [],
                "notes": [],
            }
        try:
            warnings = json.loads(snapshot["warnings_json"] or "[]")
        except (TypeError, ValueError):
            warnings = []
        if not isinstance(warnings, list):
            warnings = []
        codes = [str(warning) for warning in warnings if isinstance(warning, str)]
        notes = []
        for code in codes:
            if code == "asset_references_not_materialized" and not unverified_assets:
                # Every attachment of this conversation is archived, so the
                # snapshot-level historical warning would only confuse readers.
                continue
            if code in _WARNING_NOTES:
                notes.append(_WARNING_NOTES[code])
        if not notes and snapshot["completeness"] == "visible_dom_only":
            notes = [_WARNING_NOTES["visible_dom_only"]]
        return {
            "snapshot_at": snapshot["observed_at"],
            "evidence": snapshot["completeness"] or "unknown",
            "warnings": codes,
            "notes": notes,
        }

    def _asset_view(
        self, asset: sqlite3.Row, account_id: str, root: Path
    ) -> dict[str, Any]:
        status = str(asset["status"] or "unknown")
        url = None
        size = asset["byte_size_hint"]
        if status == "verified_blob" and asset["blob_sha256"]:
            sha = str(asset["blob_sha256"])
            path = root / "blobs" / "sha256" / sha[:2] / sha
            if path.is_file():
                url = f"/viewer/api/accounts/{account_id}/assets/{asset['id']}"
                size = path.stat().st_size
        return {
            "id": asset["id"],
            "name": (asset["display_name"] or "").strip() or f"附件 {asset['id'][:8]}",
            "key": asset["asset_key"],
            "mime": (asset["mime_hint"] or asset["blob_mime"] or "").strip(),
            "size": int(size) if isinstance(size, int) else None,
            "status": status,
            "status_note": _ASSET_STATUS_NOTES.get(status, status),
            "url": url,
        }

    def _asset_filename(self, asset: sqlite3.Row) -> str:
        raw = (asset["display_name"] or "").strip()
        mime = (asset["mime_hint"] or "").strip()
        if not raw:
            suffix = mimetypes.guess_extension(mime.partition(";")[0].strip().lower()) or ".bin"
            raw = f"asset-{asset['id'][:8]}{suffix}"
        safe = re.sub(r'[\x00-\x1f/\\:*?"<>|]', "_", raw).strip(" .")
        if not safe:
            safe = f"asset-{asset['id'][:8]}.bin"
        return safe[:180]

    def _clean_title(self, title: Any) -> str:
        text = title if isinstance(title, str) else ""
        cleaned = re.sub(r"\s+", " ", text).strip()
        return cleaned or "（无标题会话）"
