"""Readable per-conversation Markdown views.

This is a derived view, not a new archive model. It uses the existing
``message_nodes`` / ``message_versions`` / latest snapshot ``visible_message_refs``
and the raw ``structure`` payload.

Selection policy:

* every archived ``message_nodes`` row of the conversation is rendered, not only
  the nodes visible in the newest DOM snapshot (provider history responses fill
  in messages the page never rendered);
* order is deterministic: node ``sequence`` when known, then ``first_seen_at``,
  then the provider message key; nodes without a sequence come last;
* one message node is one logical message; nodes are never merged;
* per node, prefer the most recently observed settled version with a body,
  otherwise the most recent non-empty streaming version (marked unfinished);
* nodes without any body or asset are skipped: provider history responses also
  contain hidden system/tool/reasoning entries that the web UI never renders;
* a message whose displayed version can only be reconstructed from the rendered
  DOM gets the ``⚠️ DOM 捕获`` heading marker (a DOM capture that only echoes the
  newest provider text is served from that provider version instead);
* the selected version is not claimed to be the browser's selected branch.

Formatting uses the archived ``structure`` blocks where present and a safe
plain-text fallback otherwise. Raw HTML/Markdown injection is escaped.
"""

from __future__ import annotations

from collections import OrderedDict
import json
import mimetypes
import re
import shutil
import sqlite3
from pathlib import Path
from typing import Any

from .. import errors
from ..config import ArchiveRoot
from ..paths import atomic_write_bytes, long_path
from ..storage.db import Database
from .escape import escape_block_text, escape_inline
from .presentation import MessagePresentation
from .images import ImagePresentation


_SAFE_LANGUAGE = re.compile(r"^[A-Za-z0-9_+#.-]{1,40}$")
_MAX_PAYLOAD_CACHE = 512


class ReadableMarkdownRenderer:
    def __init__(self, root: ArchiveRoot, database: Database) -> None:
        self.root = root
        self.db = database
        self._payload_cache: OrderedDict[str, dict[str, Any]] = OrderedDict()

    def render(self, conversation_id: str | None = None) -> list[dict]:
        rendered = []
        for conversation in self._select_conversations(conversation_id):
            markdown, meta = self._render_conversation(conversation)
            scope_id = conversation["scope_id"]
            relative = f"views/markdown/{scope_id}/{conversation['id']}.md"
            absolute = self.root.resolve_relative(relative)
            data = markdown.encode("utf-8")
            atomic_write_bytes(absolute, data)
            rendered.append(
                {
                    "conversation_id": conversation["id"],
                    "scope_id": scope_id,
                    "path": relative,
                    "mode": "readable",
                    "bytes": len(data),
                    **meta,
                }
            )
        return rendered

    def _select_conversations(self, conversation_id: str | None) -> list[sqlite3.Row]:
        if conversation_id is not None:
            row = self.db.query_one(
                "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
            )
            if row is None:
                row = self.db.query_one(
                    "SELECT * FROM conversations WHERE source_key = ?",
                    (conversation_id,),
                )
            if row is None:
                alias = self.db.query_one(
                    "SELECT conversation_id FROM conversation_aliases WHERE alias = ?",
                    (conversation_id,),
                )
                if alias is not None:
                    row = self.db.query_one(
                        "SELECT * FROM conversations WHERE id = ?",
                        (alias["conversation_id"],),
                    )
            if row is None:
                raise errors.ArchiveError(
                    errors.UNKNOWN_CONVERSATION,
                    "no conversation matches the requested id",
                    exit_code=1,
                )
            return [row]
        return self.db.query_all(
            "SELECT * FROM conversations ORDER BY scope_id, first_seen_at, id"
        )

    def _render_conversation(self, conversation: sqlite3.Row) -> tuple[str, dict]:
        conversation_id = conversation["id"]
        # Render the whole archived conversation: newest-snapshot visibility is
        # not used to select nodes, only for provenance/evidence below.
        nodes = self.db.query_all(
            "SELECT * FROM message_nodes WHERE conversation_id = ? "
            "ORDER BY (sequence IS NULL), sequence, first_seen_at, "
            "provider_message_key",
            (conversation_id,),
        )
        versions_by_node: dict[str, list[sqlite3.Row]] = {}
        for version in self.db.query_all(
            "SELECT * FROM message_versions WHERE node_id IN "
            "(SELECT id FROM message_nodes WHERE conversation_id = ?) "
            "ORDER BY observed_at, id",
            (conversation_id,),
        ):
            versions_by_node.setdefault(version["node_id"], []).append(version)

        assets = self.db.query_all(
            "SELECT a.*, b.mime_hint AS blob_mime FROM asset_refs a LEFT JOIN blobs b ON a.blob_sha256 = b.sha256 "
            "WHERE a.conversation_id = ? ORDER BY a.created_at, a.id",
            (conversation_id,),
        )
        assets_by_node: dict[str, list[sqlite3.Row]] = {}
        for asset in assets:
            if asset["message_node_id"]:
                assets_by_node.setdefault(asset["message_node_id"], []).append(asset)

        latest_snapshot = self.db.query_one(
            "SELECT * FROM snapshots WHERE conversation_id = ? "
            "ORDER BY observed_at DESC, id DESC LIMIT 1",
            (conversation_id,),
        )
        latest_provider_snapshot = self.db.query_one(
            "SELECT * FROM snapshots WHERE conversation_id = ? "
            "AND completeness = 'provider_history_api' "
            "ORDER BY observed_at DESC, id DESC LIMIT 1",
            (conversation_id,),
        )
        provider_floor_row = self.db.query_one(
            "SELECT MAX(observed_at) AS value FROM snapshots "
            "WHERE conversation_id = ? AND source = 'history_api'",
            (conversation_id,),
        )
        provider_floor = (provider_floor_row["value"] or "") if provider_floor_row else ""

        # Choose the displayed version per node first, so the header can report
        # how many archived nodes actually have renderable content.
        shown_asset_ids: set[str] = set()
        prepared: list[
            tuple[
                sqlite3.Row,
                sqlite3.Row | None,
                bool,
                list[dict[str, Any]],
                list[sqlite3.Row],
                str,
            ]
        ] = []
        for node in nodes:
            versions = versions_by_node.get(node["id"], [])
            version, finished, source = self._choose_version(versions, provider_floor)
            structure = self._structure(version)
            has_body = version is not None and (
                bool((version["text"] or "").strip()) or bool(structure)
            )
            assets_for_node = assets_by_node.get(node["id"], [])
            presentation = ImagePresentation(self._version_payload)
            image_assets = [
                {"key": asset["asset_key"], "name": (asset["display_name"] or "").strip(),
                 "mime": asset["mime_hint"] or asset["blob_mime"] or "", "status": asset["status"],
                 "url": asset["blob_sha256"] if asset["status"] == "verified_blob" else None}
                for asset in assets_for_node
            ]
            if source == "provider":
                structure = presentation.resolve(structure, versions, image_assets)
            visible = presentation.visible_assets(image_assets, versions, structure)
            if len(visible) != len(image_assets):
                keys = {a["key"] for a in visible}
                shown_asset_ids.update(a["id"] for a in assets_for_node if a["asset_key"] not in keys)
                assets_for_node = [a for a in assets_for_node if a["asset_key"] in keys]
            # Provider history responses also contain hidden system/tool/reasoning
            # entries with no rendered body. The web UI does not render those, so
            # they must not become "_无可显示正文_" archive entries either.
            if not has_body and not assets_for_node:
                continue
            prepared.append(
                (node, version, finished, structure, assets_for_node, source)
            )

        has_dom_only_message = any(source != "provider" for _, _, _, _, _, source in prepared)
        provenance_snapshot = (
            latest_provider_snapshot
            if latest_provider_snapshot is not None and not has_dom_only_message
            else latest_snapshot
        )
        snapshot_at = provenance_snapshot["observed_at"] if provenance_snapshot else None

        version_total = sum(len(items) for items in versions_by_node.values())
        multiline_versions = sum(
            1 for items in versions_by_node.values() if len(items) > 1
        )
        skipped_nodes = len(nodes) - len(prepared)

        lines: list[str] = []
        title = conversation["title"] or "未命名会话"
        lines.append(f"# {escape_inline(title)}")
        lines.append("")
        lines.append(
            f"> 阅读版：完整对话（按本地归档渲染），共 {len(nodes)} 条逻辑消息；"
            "每条显示最近完成版本。最近快照不能证明网页当前选中分支。"
        )
        if skipped_nodes:
            lines.append(
                f"> 其中 {skipped_nodes} 条没有可显示的正文或附件"
                "（多为历史接口的系统/工具/推理条目），已略过。"
            )
        if multiline_versions:
            lines.append(
                f"> {multiline_versions} 个节点有多个版本；"
                "本视图每条只显示最近完成版本，完整版本树请用 `--mode history`。"
            )
        lines.append("")
        if provenance_snapshot is not None:
            lines.append(
                f"_最近快照：{escape_inline(snapshot_at or 'unknown')} · "
                f"证据：{escape_inline(provenance_snapshot['completeness'])}_"
            )
            try:
                snapshot_warnings = json.loads(provenance_snapshot["warnings_json"] or "[]")
            except (TypeError, ValueError):
                snapshot_warnings = []
            incomplete_dom = any(
                warning in ("assistant_without_user_bubble", "turn_without_assistant")
                for warning in snapshot_warnings
            )
            if incomplete_dom:
                lines.append(
                    "> ⚠️ 部分消息来自历史接口快照；仅靠网页可见 DOM 仍可能遗漏消息，"
                    "本视图只覆盖本地归档中已记录的事件。"
                )
            lines.append("")

        for node, version, finished, structure, assets_for_node, source in prepared:
            role = node["role"] or "unknown"
            if role == "user":
                label = "用户"
            elif role == "assistant":
                label = "ChatGPT"
            elif role == "system":
                label = "系统"
            else:
                label = "消息"
            heading = f"## {label}"
            if source == "dom":
                heading += " · ⚠️ DOM 捕获"
            lines.append(heading)
            provider_at = (
                version["provider_created_at"]
                if version is not None and "provider_created_at" in version.keys()
                else None
            )
            observed_at = (
                version["observed_at"] if version is not None else node["last_seen_at"]
            )
            if provider_at:
                finished_at = (
                    version["provider_updated_at"]
                    if "provider_updated_at" in version.keys()
                    else None
                )
                stamp = f"_发送时间：{escape_inline(provider_at)}"
                if finished_at:
                    stamp += f" · 完成时间：{escape_inline(finished_at)}"
                lines.append(stamp + "_")
            else:
                lines.append(
                    f"_抓取时间：{escape_inline(observed_at)}"
                    "（该条只来自网页捕获，发送时间未知）_"
                )
            lines.append("")
            if version is None:
                self._append_asset_lines(lines, assets_for_node, shown_asset_ids)
                lines.append("")
                continue
            if not finished:
                lines.append("> ⚠️ 未完成：只有 streaming 版本可用。")
                lines.append("")
            self._append_body(lines, structure, version["text"])
            self._append_asset_lines(lines, assets_for_node, shown_asset_ids)
            lines.append("")

        # Assets that are not linked to any rendered node (e.g. attachment
        # metadata without a message) must remain visible as references, but
        # must never be presented as backed-up bytes.
        unlinked = [asset for asset in assets if asset["id"] not in shown_asset_ids]
        if unlinked:
            lines.append("## 其他附件引用")
            lines.append("")
            self._append_asset_lines(lines, unlinked, shown_asset_ids)
            lines.append("")

        return "\n".join(lines).rstrip() + "\n", {
            "message_nodes": len(nodes),
            "message_versions": version_total,
            "displayed_messages": len(prepared),
            "skipped_nodes": skipped_nodes,
            "multiline_nodes": multiline_versions,
            "asset_refs": len(assets),
            "evidence": provenance_snapshot["completeness"] if provenance_snapshot else "unknown",
            "selection_basis": "all_archived_nodes",
        }

    def _choose_version(
        self, versions: list[sqlite3.Row], provider_floor: str = "",
    ) -> tuple[sqlite3.Row | None, bool, str]:
        return MessagePresentation(self._version_payload).choose_version(versions, provider_floor)

    def _structure(self, version: sqlite3.Row | None) -> list[dict[str, Any]]:
        return MessagePresentation(self._version_payload).structure(version)

    def _version_payload(self, version: sqlite3.Row) -> dict[str, Any]:
        raw_path = version["raw_path"]
        if not raw_path:
            return {}
        event = self._load_raw(raw_path)
        payload = event.get("payload") if isinstance(event, dict) else None
        return payload if isinstance(payload, dict) else {}

    def _load_raw(self, raw_path: str) -> dict[str, Any]:
        cached = self._payload_cache.get(raw_path)
        if cached is not None:
            self._payload_cache.move_to_end(raw_path)
            return cached
        try:
            absolute = self.root.resolve_relative(raw_path)
            with open(long_path(absolute), "r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError, errors.ArchiveError):
            data = {}
        entry = data if isinstance(data, dict) else {}
        self._payload_cache[raw_path] = entry
        if len(self._payload_cache) > _MAX_PAYLOAD_CACHE:
            self._payload_cache.popitem(last=False)
        return entry

    def _append_body(
        self, lines: list[str], structure: list[dict[str, Any]], text: str
    ) -> None:
        if structure:
            for block in structure:
                self._append_block(lines, block)
            return
        body = (text or "").strip()
        if not body:
            return
        for paragraph in re.split(r"\n{2,}", body):
            if paragraph.strip():
                lines.append(escape_block_text(paragraph.strip()))
                lines.append("")

    def _append_block(self, lines: list[str], block: dict[str, Any]) -> None:
        kind = block.get("kind")
        if kind == "layout" and block.get("component") == "list":
            options = block.get("options") or {}
            for index, item in enumerate(block.get("children", []), start=1):
                if item.get("component") != "list-item":
                    self._append_block(lines, item)
                    continue
                body: list[str] = []
                self._append_block(body, item)
                if not body or not any(body):
                    continue
                marker = f"{index}. " if options.get("marker") == "number" else "- "
                content = "\n".join(body).strip("\n").split("\n")
                lines.append(marker + content[0])
                lines.extend(" " * len(marker) + line if line else "" for line in content[1:])
                lines.append("")
        elif kind == "layout" and block.get("component") in {"radio-group", "checkbox"}:
            options = block.get("options") or {}
            if block["component"] == "checkbox":
                controls = [(block, options.get("checked") is True)]
            else:
                controls = [
                    (option, (option.get("options") or {}).get("value") == options.get("selected"))
                    for option in block.get("children", []) if option.get("component") == "radio"
                ]
            for control, selected in controls:
                body: list[str] = []
                for child in control.get("children", []):
                    self._append_block(body, child)
                if any(body):
                    text = " ".join(line.strip() for line in body if line.strip())
                    lines.append(f"- [{'x' if selected else ' '}] {text}")
            lines.append("")
        elif kind in {"layout", "writing"}:
            if kind == "writing":
                lines.extend(("---", ""))
            if block.get("component") in {"asyncimage", "asyncimagegroup"} and not block.get("children"):
                lines.extend(("[图片未归档]", ""))
            for child in block.get("children", []):
                self._append_block(lines, child)
            if kind == "writing":
                lines.extend(("---", ""))
        elif kind == "paragraph":
            text = str(block.get("text") or "")
            if text.strip():
                lines.append(block.get("inline_markdown") or escape_block_text(text))
                lines.append("")
        elif kind == "heading":
            level = block.get("level")
            try:
                level = int(level)
            except (TypeError, ValueError):
                level = 3
            level = min(6, max(3, level + 1))
            heading = block.get("inline_markdown") or escape_inline(block.get("text"))
            lines.append(f"{'#' * level} {heading}")
            lines.append("")
        elif kind == "code":
            text = str(block.get("text") or "")
            language = str(block.get("language") or "").strip()
            if not _SAFE_LANGUAGE.fullmatch(language):
                language = ""
            runs = re.findall(r"`+", text)
            fence = "`" * max(3, max((len(run) for run in runs), default=0) + 1)
            lines.append(f"{fence}{language}")
            lines.append(text.removesuffix("\n"))
            lines.append(fence)
            lines.append("")
        elif kind == "quote":
            text = str(block.get("text") or "")
            for line in text.splitlines() or [""]:
                lines.append(f"> {escape_inline(line)}")
            lines.append("")
        elif kind == "list" and block.get("markdown"):
            lines.extend((block["markdown"], ""))
        elif kind == "list":
            ordered = bool(block.get("ordered"))
            items = block.get("items")
            if isinstance(items, list):
                for index, item in enumerate(items, start=1):
                    marker = f"{index}." if ordered else "-"
                    lines.append(f"{marker} {escape_inline(item)}")
            lines.append("")
        elif kind == "table":
            rows = block.get("rows")
            if isinstance(rows, list) and rows:
                table = [
                    [escape_inline(cell) for cell in (row if isinstance(row, list) else [row])]
                    for row in rows
                ]
                width = max(len(row) for row in table)
                table = [row + [""] * (width - len(row)) for row in table]
                lines.append("| " + " | ".join(table[0]) + " |")
                lines.append("| " + " | ".join("---" for _ in range(width)) + " |")
                for row in table[1:]:
                    lines.append("| " + " | ".join(row) + " |")
                lines.append("")
            else:
                lines.append("_表格内容不可用。_")
                lines.append("")
        elif kind == "math":
            text = str(block.get("tex") or block.get("text") or "")
            if text.strip():
                if "$" in text:
                    lines.append("```math")
                    lines.append(text)
                    lines.append("```")
                else:
                    lines.append("$$")
                    lines.append(text)
                    lines.append("$$")
                lines.append("")
        elif kind == "link":
            label = escape_inline(block.get("text")) or "链接"
            host = escape_inline(block.get("target_host"))
            lines.append(f"{label}（链接域名：{host}）" if host else label)
            lines.append("")
        elif kind == "image":
            if block.get("source_unavailable") is True:
                lines.extend(("[原网页图片不可用]", ""))
                return
            alt = escape_inline(block.get("alt"))
            lines.append(f"[图片{': ' + alt if alt else ''}]")
            lines.append("")
        elif kind == "markdown":
            text = str(block.get("text") or "").strip()
            if text:
                lines.append(text)
                lines.append("")
        elif kind == "svg":
            markup = str(block.get("markup") or "").strip()
            if markup:
                # Keep the authored diagram verbatim: Markdown allows inline
                # HTML, so the export stays lossless.
                lines.append("<!-- cca:svg -->")
                lines.append(markup)
                lines.append("")
        elif kind == "widget":
            self._append_widget(lines, block)
        elif kind == "choices":
            # DOM-captured option group: same rendering path as derived widgets.
            self._append_widget(
                lines,
                {
                    "controls": [
                        {
                            "type": "choice",
                            "question": block.get("question"),
                            "default": block.get("default"),
                            "options": block.get("options") or [],
                        }
                    ],
                    "submit": block.get("submit"),
                },
            )
        else:
            component = escape_inline(block.get("component") or kind or "unknown")
            lines.append(f"> [未支持富组件：{component}]")
            lines.append("")

    def _append_widget(self, lines: list[str], block: dict[str, Any]) -> None:
        """Render a GenUI widget (choices, checkbox, text, select) as Markdown."""
        controls = block.get("controls")
        payload_controls: list[dict[str, Any]] = []
        for control in controls if isinstance(controls, list) else []:
            if not isinstance(control, dict):
                continue
            kind = str(control.get("type") or "unknown")
            if control.get("unresolved") is True:
                lines.append("> 该交互控件由动态脚本生成，无法离线静态还原；原始标记如下：")
                lines.append("")
                lines.append("```cca-raw")
                lines.append(str(control.get("raw") or ""))
                lines.append("```")
                lines.append("")
            elif kind == "choice":
                self._append_choice_control(lines, control)
            elif kind == "checkbox-group":
                self._append_checkbox_control(lines, control)
            elif kind == "text":
                label = escape_inline(control.get("label")) or "输入框"
                placeholder = escape_inline(control.get("placeholder"))
                current = escape_inline(control.get("default"))
                details = []
                if placeholder:
                    details.append(f"提示：{placeholder}")
                if current:
                    details.append(f"当前：{current}")
                suffix = f"（{'；'.join(details)}）" if details else ""
                lines.append(f"> 输入框：{label}{suffix}")
                lines.append("")
            elif kind == "select":
                label = escape_inline(control.get("label")) or "下拉选择"
                lines.append(f"> 下拉选择：{label}")
                options = control.get("options")
                default = str(control.get("default") or "")
                for option in options if isinstance(options, list) else []:
                    if not isinstance(option, dict):
                        continue
                    value = str(option.get("value") or "")
                    marker = "（默认）" if value and value == default else ""
                    lines.append(
                        f"- {escape_inline(option.get('label')) or escape_inline(value)}{marker}"
                    )
                lines.append("")
            elif kind == "slider":
                label = escape_inline(control.get("label")) or "滑块"
                minimum = escape_inline(control.get("min"))
                maximum = escape_inline(control.get("max"))
                step = escape_inline(control.get("step"))
                current = escape_inline(control.get("default"))
                lines.append(
                    f"> 滑块：{label}（{minimum}–{maximum}，步长 {step}"
                    + (f"，当前：{current}" if current else "")
                    + "）"
                )
                lines.append("")
            else:
                tag = escape_inline(control.get("tag") or kind)
                lines.append(f"> [未支持控件：{tag}]")
                lines.append("")
            payload_controls.append(control)
        submit = escape_inline(block.get("submit"))
        if submit:
            lines.append(f"> 按钮：{submit}")
            lines.append("")
        payload = {"controls": payload_controls, "submit": block.get("submit") or ""}
        lines.append("```cca-widget")
        lines.append(json.dumps(payload, ensure_ascii=False))
        lines.append("```")
        lines.append("")

    def _append_choice_control(self, lines: list[str], control: dict[str, Any]) -> None:
        question = escape_inline(control.get("question"))
        if question:
            lines.append(f"**{question}**")
            lines.append("")
        default = str(control.get("default") or "").strip()
        options = control.get("options")
        for option in options if isinstance(options, list) else []:
            if not isinstance(option, dict):
                continue
            value = str(option.get("value") or "")
            label = escape_inline(option.get("label")) or escape_inline(value)
            marker = "（默认）" if value and value == default else ""
            lines.append(f"- **{label}**{marker}")
            prompt = escape_inline(option.get("prompt"))
            if prompt:
                lines.append(f"  - 完整提示：{prompt}")
            lines.append("")

    def _append_checkbox_control(self, lines: list[str], control: dict[str, Any]) -> None:
        question = escape_inline(control.get("question"))
        if question:
            lines.append(f"**{question}**")
            lines.append("")
        defaults = control.get("defaults")
        checked = {str(item) for item in defaults} if isinstance(defaults, list) else set()
        options = control.get("options")
        for option in options if isinstance(options, list) else []:
            if not isinstance(option, dict):
                continue
            label = escape_inline(option.get("label"))
            box = "x" if label in checked else " "
            lines.append(f"- [{box}] {label}")
            prompt = escape_inline(option.get("prompt"))
            if prompt:
                lines.append(f"  - 完整提示：{prompt}")
        lines.append("")

    def _asset_filename(self, asset: sqlite3.Row) -> str:
        mime = (asset["mime_hint"] or "").strip()
        raw = (asset["display_name"] or "").strip()
        ext = Path(raw).suffix.lower() if raw else ""
        if not ext:
            by_mime = {
                "image/jpeg": ".jpg",
                "image/png": ".png",
                "image/webp": ".webp",
                "image/gif": ".gif",
                "application/pdf": ".pdf",
                "application/zip": ".zip",
                "application/x-zip-compressed": ".zip",
                "text/plain": ".txt",
                "text/markdown": ".md",
                "application/json": ".json",
            }.get(mime)
            if by_mime is None:
                by_mime = mimetypes.guess_extension(mime or "") or ".bin"
            if by_mime == ".jpe":
                by_mime = ".jpg"
            base = Path(raw).stem if raw else f"asset-{asset['id'][:8]}"
            raw = f"{base}{by_mime}"
        safe = re.sub(r'[\x00-\x1f/\\:*?"<>|]', "_", raw).strip(" .")
        if not safe:
            safe = f"asset-{asset['id'][:8]}.bin"
        return safe[:180]

    def _sniff_extension(self, path: Path) -> str:
        try:
            head = path.read_bytes()[:16]
        except OSError:
            return ""
        if head.startswith(b"\x89PNG\r\n\x1a\n"):
            return ".png"
        if head.startswith(b"\xff\xd8\xff"):
            return ".jpg"
        if head.startswith(b"GIF87a") or head.startswith(b"GIF89a"):
            return ".gif"
        if head.startswith(b"%PDF-"):
            return ".pdf"
        if head.startswith(b"PK\x03\x04"):
            return ".zip"
        if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
            return ".webp"
        return ""

    def _append_asset_lines(
        self,
        lines: list[str],
        assets: list[sqlite3.Row],
        shown_asset_ids: set[str],
    ) -> None:
        if not assets:
            return
        lines.append("")
        # A provider file can be represented by both an inline multimodal
        # pointer (often without a name) and attachment metadata (with the real
        # filename). Prefer the named reference so SHA dedup keeps the useful
        # filename instead of the synthetic pointer name.
        ordered_assets = sorted(
            assets,
            key=lambda asset: (
                0 if asset["display_name"] else 1,
                asset["display_name"] or "",
                asset["id"],
            ),
        )
        for asset in ordered_assets:
            # Old DOM extraction sometimes recorded UI icons/toolbar images as
            # attachments. They have no name, MIME or byte hint and are not real
            # user-visible files; do not render them as attachments.
            if (
                asset["origin_kind"] == "dom_reference"
                and asset["status"] == "referenced_only"
                and not asset["display_name"]
                and not asset["mime_hint"]
                and not asset["blob_sha256"]
            ):
                continue
            digest = asset["blob_sha256"]
            if digest and f"sha:{digest}" in shown_asset_ids:
                # The same provider file can appear once as an attachment
                # metadata entry and once as an inline multimodal pointer.
                # Render it only once and do not list it as an unlinked asset.
                shown_asset_ids.add(asset["id"])
                continue
            if digest:
                shown_asset_ids.add(f"sha:{digest}")
            shown_asset_ids.add(asset["id"])
            filename = self._asset_filename(asset)
            name = escape_inline(filename)
            mime = escape_inline(asset["mime_hint"] or "未知类型")
            status = asset["status"]
            if status == "verified_blob" and asset["blob_sha256"]:
                digest = asset["blob_sha256"]
                blob_path = f"blobs/sha256/{digest[:2]}/{digest}"
                absolute = self.root.resolve_relative(blob_path)
                if absolute.is_file():
                    if filename.endswith(".bin"):
                        sniffed = self._sniff_extension(absolute)
                        if sniffed:
                            filename = f"{filename[:-4]}{sniffed}"
                            name = escape_inline(filename)
                    # Derived, openable copy with the provider name/extension.
                    export_dir = self.root.resolve_relative(
                        f"views/attachments/{asset['id']}"
                    )
                    export_dir.mkdir(parents=True, exist_ok=True)
                    target = export_dir / filename
                    if not target.is_file():
                        shutil.copy2(long_path(absolute), long_path(target))
                    # views/markdown/<scope>/<conversation>.md -> views/attachments
                    relative = f"../../attachments/{asset['id']}/{filename}"
                    lines.append(
                        f"- 附件： [{name}](<{relative}>)（已验证备份，{mime}）"
                    )
                    continue
                lines.append(f"- 附件： {name}（已验证记录，但本地文件缺失，{mime}）")
            elif status == "failed":
                lines.append(f"- 附件： {name}（备份失败，{mime}）")
            else:
                lines.append(f"- 附件： {name}（仅引用，未备份，{mime}）")
