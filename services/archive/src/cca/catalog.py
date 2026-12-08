"""Conversation catalog / Markdown index.

The archive server does not make extra provider list requests.  The extension
sends the ordered conversations it already fetched during discovery:
``POST /v1/catalog``.  A full discovery (initial/manual) may mark absent
conversations as deleted; incremental first-page checks only update the listed
entries and never infer deletion from an incomplete list.
"""

from __future__ import annotations

import json
from pathlib import Path
import threading

from .models.envelope import utc_now_iso
from .paths import atomic_write_bytes

CATALOG_VERSION = 1
CATALOG_REL = "state/catalog.json"
INDEX_REL = "views/markdown/_catalog.md"


def _escape_title(value: object) -> str:
    if not isinstance(value, str):
        return ""
    text = " ".join(value.replace("\x00", "").split())
    text = text.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
    for char in ("*", "_", "`", "#", "|"):
        text = text.replace(char, "\\" + char)
    return text[:300]


class CatalogService:
    def __init__(self, root, database) -> None:
        self.root = root
        self.db = database
        self.path = root.root / CATALOG_REL
        self.index_path = root.root / INDEX_REL
        self._lock = threading.Lock()

    def _load_unlocked(self) -> dict:
        try:
            text = self.path.read_text("utf-8")
        except FileNotFoundError:
            return {"schema_version": CATALOG_VERSION, "items": [], "deleted": []}
        try:
            data = json.loads(text)
        except ValueError:
            data = {}
        if not isinstance(data, dict) or data.get("schema_version") != CATALOG_VERSION:
            return {"schema_version": CATALOG_VERSION, "items": [], "deleted": []}
        items = data.get("items") if isinstance(data.get("items"), list) else []
        deleted = data.get("deleted") if isinstance(data.get("deleted"), list) else []
        return {
            "schema_version": CATALOG_VERSION,
            "updated_at": data.get("updated_at"),
            "items": [entry for entry in items if isinstance(entry, dict)],
            "deleted": [entry for entry in deleted if isinstance(entry, dict)],
        }

    def load(self) -> dict:
        with self._lock:
            return self._load_unlocked()

    def _save(self, data: dict) -> None:
        data["schema_version"] = CATALOG_VERSION
        data["updated_at"] = utc_now_iso()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_bytes(
            self.path,
            json.dumps(data, ensure_ascii=False, sort_keys=True).encode("utf-8"),
        )

    def _conversation(self, ref: str):
        return self.db.query_one(
            "SELECT id, scope_id, title FROM conversations WHERE source_key = ?",
            (ref,),
        )

    def _entry(
        self,
        raw: object,
        previous: dict | None = None,
        conversations_by_ref: dict[str, object] | None = None,
    ) -> dict | None:
        if not isinstance(raw, dict):
            return None
        ref = raw.get("conversation_ref")
        if not isinstance(ref, str) or not ref.startswith("chatgpt:"):
            return None
        conversation = (
            conversations_by_ref.get(ref)
            if conversations_by_ref is not None
            else self._conversation(ref)
        )
        title = raw.get("title") if isinstance(raw.get("title"), str) else None
        if title is None and conversation is not None:
            title = conversation["title"]
        entry = {
            "conversation_ref": ref,
            "title": title,
            "conversation_id": conversation["id"] if conversation is not None else None,
            "scope_id": conversation["scope_id"] if conversation is not None else None,
        }
        if previous is not None and entry["conversation_id"] is None:
            entry["conversation_id"] = previous.get("conversation_id")
            entry["scope_id"] = previous.get("scope_id")
        return entry

    def update(self, items: list[object], *, complete: bool) -> dict:
        with self._lock:
            old = self._load_unlocked()
            old_by_ref = {
                entry.get("conversation_ref"): entry
                for entry in old["items"] + old["deleted"]
                if isinstance(entry.get("conversation_ref"), str)
            }
            conversations_by_ref = {
                row["source_key"]: row
                for row in self.db.query_all(
                    "SELECT id, scope_id, source_key, title FROM conversations"
                )
            }
            alive: list[dict] = []
            seen: set[str] = set()
            for raw in items:
                entry = self._entry(
                    raw,
                    old_by_ref.get(raw.get("conversation_ref")) if isinstance(raw, dict) else None,
                    conversations_by_ref=conversations_by_ref,
                )
                if entry is None or entry["conversation_ref"] in seen:
                    continue
                seen.add(entry["conversation_ref"])
                alive.append(entry)
            if not complete:
                # Incremental discovery only sees the first page. Preserve all
                # known conversations that were not in that page; never mistake
                # "not in first page" for deletion.
                for entry in old["items"]:
                    ref = entry.get("conversation_ref")
                    if isinstance(ref, str) and ref not in seen:
                        alive.append(entry)
            deleted: list[dict] = []
            if complete:
                for entry in old["items"]:
                    ref = entry.get("conversation_ref")
                    if isinstance(ref, str) and ref not in seen:
                        moved = dict(entry)
                        moved["deleted_at"] = utc_now_iso()
                        deleted.append(moved)
            for entry in old["deleted"]:
                ref = entry.get("conversation_ref")
                if isinstance(ref, str) and ref not in seen:
                    deleted.append(entry)
            data = {"schema_version": CATALOG_VERSION, "items": alive, "deleted": deleted}
            self._save(data)
            self._render_unlocked(data)
            return {
                "ok": True,
                "complete": complete,
                "items": len(alive),
                "deleted": len(deleted),
                "path": INDEX_REL,
            }

    def refresh_from_db(self) -> dict:
        """Rebuild the catalog from the archive database.

        The database is the authority for "what has been archived": every
        ingestion batch that changes stored conversations also refreshes this
        index, so ``_catalog.md`` cannot go stale just because the extension's
        one-shot catalog publish failed.  Provider-side deletions already
        recorded under ``deleted`` are preserved: the local archive keeps the
        snapshots, only the "still listed on the account" flag changes.
        """
        with self._lock:
            data = self._load_unlocked()
            deleted_refs = {
                entry.get("conversation_ref")
                for entry in data["deleted"]
                if isinstance(entry.get("conversation_ref"), str)
            }
            previous_titles = {
                entry.get("conversation_ref"): entry.get("title")
                for entry in data["items"] + data["deleted"]
                if isinstance(entry.get("conversation_ref"), str)
            }
            rows = self.db.query_all(
                "SELECT id, source_key, scope_id, title FROM conversations "
                "ORDER BY last_seen_at DESC, id"
            )
            items: list[dict] = []
            for row in rows:
                ref = row["source_key"]
                if not isinstance(ref, str) or not ref.startswith("chatgpt:"):
                    continue
                if ref in deleted_refs:
                    continue
                title = row["title"]
                if not isinstance(title, str) or not title.strip():
                    title = previous_titles.get(ref)
                items.append(
                    {
                        "conversation_ref": ref,
                        "title": title,
                        "conversation_id": row["id"],
                        "scope_id": row["scope_id"],
                    }
                )
            data["items"] = items
            self._save(data)
            self._render_unlocked(data)
            return {"items": len(items), "deleted": len(data["deleted"])}

    def render(self) -> Path | None:
        with self._lock:
            return self._render_unlocked(self._load_unlocked())

    def _render_unlocked(self, data: dict) -> Path | None:
        items = data["items"]
        deleted = data["deleted"]
        if not self.path.exists() and not items and not deleted:
            # Before the extension has sent its first catalog, show the local
            # archive so the index is useful immediately. This is display-only:
            # it is not persisted as a provider-order catalog.
            rows = self.db.query_all(
                "SELECT id, source_key, scope_id, title FROM conversations "
                "ORDER BY last_seen_at DESC, id LIMIT 500"
            )
            items = [
                {
                    "conversation_ref": row["source_key"],
                    "title": row["title"],
                    "conversation_id": row["id"],
                    "scope_id": row["scope_id"],
                }
                for row in rows
            ]
        lines = ["# 会话目录", ""]
        updated = data.get("updated_at")
        if isinstance(updated, str):
            lines.append(f"_目录更新：{updated}_")
            lines.append("")
        lines.append("## 会话")
        lines.append("")
        if not items:
            lines.append("_暂无会话。_")
        for entry in items:
            lines.append(self._line(entry))
        if deleted:
            lines.append("")
            lines.append("## 已删除会话")
            lines.append("")
            for entry in deleted:
                lines.append(self._line(entry, deleted=True))
        lines.append("")
        self.index_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_bytes(self.index_path, "\n".join(lines).encode("utf-8"))
        return self.index_path

    def _line(self, entry: dict, *, deleted: bool = False) -> str:
        conversation = None
        conversation_id = entry.get("conversation_id")
        scope_id = entry.get("scope_id")
        ref = entry.get("conversation_ref")
        if (
            isinstance(ref, str)
            and (not isinstance(conversation_id, str) or not isinstance(scope_id, str))
        ):
            conversation = self._conversation(ref)
            if conversation is not None:
                conversation_id = conversation["id"]
                scope_id = conversation["scope_id"]
        title = _escape_title(entry.get("title"))
        if not title and conversation is not None:
            title = _escape_title(conversation["title"])
        title = title or "_无标题_"
        target = None
        if isinstance(conversation_id, str) and isinstance(scope_id, str):
            relative = f"{scope_id}/{conversation_id}.md"
            if (self.index_path.parent / relative).is_file():
                target = relative
        if target is not None:
            title = f"[{title}](<{target}>)"
        if deleted:
            return f"- ~~{title}~~（已从账号列表删除；本地存档保留）"
        return f"- {title}"
