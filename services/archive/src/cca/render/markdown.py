"""Deterministic per-conversation history Markdown views.

Output path: ``views/markdown-history/<scope_id>/<conversation_id>.md``.
The default readable view is produced by :mod:`cca.render.readable`; this module
keeps the full audit/debug history (all versions, edges, visibility and assets).

Every conversation view preserves:

* evidence label (``visible_dom_only``) and explicit missingness warnings;
* role, observed_at, sequence, stream_state and content_kind per node;
* *every* message version (append-only history; streaming drafts included);
* parent/branch edges, including unresolved (pending) parents;
* disappeared-message visibility marks (never presented as deletion);
* asset refs with their state machine status and an explicit
  "referenced only != backed up" statement when applicable.

All untrusted prose is escaped (see :mod:`cca.render.escape`); code-like
values use :func:`code_span` so IDs stay readable without escape noise.
"""

from __future__ import annotations

import sqlite3

from .. import SERVICE_VERSION, errors
from ..config import ArchiveRoot
from ..paths import atomic_write_bytes
from ..storage.db import Database
from .escape import code_span, escape_block_text, escape_inline

KNOWN_EVENT_TYPES = ("conversation_observed", "message_observed", "asset_referenced")


class MarkdownRenderer:
    def __init__(self, root: ArchiveRoot, database: Database) -> None:
        self.root = root
        self.db = database

    # --- public API -------------------------------------------------------------
    def render(self, conversation_id: str | None = None) -> list[dict]:
        conversations = self._select_conversations(conversation_id)
        rendered = []
        for conversation in conversations:
            markdown, meta = self._render_conversation(conversation)
            scope_id = conversation["scope_id"]
            relative = f"views/markdown-history/{scope_id}/{conversation['id']}.md"
            absolute = self.root.resolve_relative(relative)
            data = markdown.encode("utf-8")
            atomic_write_bytes(absolute, data)
            rendered.append(
                {
                    "conversation_id": conversation["id"],
                    "scope_id": scope_id,
                    "path": relative,
                    "bytes": len(data),
                    **meta,
                }
            )
        return rendered

    # --- data -------------------------------------------------------------------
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
        scope = self.db.query_one(
            "SELECT * FROM scopes WHERE id = ?", (conversation["scope_id"],)
        )
        scope_label = scope["label"] if scope is not None else ""
        nodes = self.db.query_all(
            "SELECT * FROM message_nodes WHERE conversation_id = ? "
            "ORDER BY first_seen_at, id",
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
        edges = self.db.query_all(
            "SELECT * FROM message_edges WHERE conversation_id = ? "
            "ORDER BY parent_node_id, child_node_id",
            (conversation_id,),
        )
        pending_edges = self.db.query_all(
            "SELECT * FROM pending_message_edges WHERE conversation_id = ? "
            "ORDER BY parent_message_key, child_node_id",
            (conversation_id,),
        )
        node_by_id = {node["id"]: node for node in nodes}
        children: dict[str, list[str]] = {}
        parent_of: dict[str, list[str]] = {}
        for edge in edges:
            parent_node = node_by_id.get(edge["parent_node_id"])
            child_node = node_by_id.get(edge["child_node_id"])
            if parent_node is None or child_node is None:
                continue
            children.setdefault(parent_node["id"], []).append(child_node["id"])
            parent_of.setdefault(child_node["id"], []).append(parent_node["id"])
        for pending in pending_edges:
            child_node = node_by_id.get(pending["child_node_id"])
            if child_node is not None:
                parent_of.setdefault(child_node["id"], []).append(
                    f"unresolved:{pending['parent_message_key']}"
                )
        visibility = {
            row["message_key"]: row["status"]
            for row in self.db.query_all(
                "SELECT * FROM message_visibility WHERE conversation_id = ?",
                (conversation_id,),
            )
        }
        assets = self.db.query_all(
            "SELECT * FROM asset_refs WHERE conversation_id = ? ORDER BY id",
            (conversation_id,),
        )
        titles = self.db.query_all(
            "SELECT * FROM conversation_titles WHERE conversation_id = ? "
            "ORDER BY observed_at, id",
            (conversation_id,),
        )
        snapshots = self.db.query_all(
            "SELECT * FROM snapshots WHERE conversation_id = ? "
            "ORDER BY observed_at, id",
            (conversation_id,),
        )
        unknown_events = self.db.query_all(
            "SELECT event_type, COUNT(*) AS n FROM events WHERE "
            "event_type NOT IN (?, ?, ?) AND ("
            "conversation_id = ? OR conversation_ref = ? OR conversation_ref IN "
            "(SELECT alias FROM conversation_aliases WHERE conversation_id = ?)"
            ") GROUP BY event_type ORDER BY event_type",
            (
                *KNOWN_EVENT_TYPES,
                conversation_id,
                conversation["source_key"],
                conversation_id,
            ),
        )
        version_total = sum(len(items) for items in versions_by_node.values())
        asset_counts: dict[str, int] = {}
        for asset in assets:
            asset_counts[asset["status"]] = asset_counts.get(asset["status"], 0) + 1
        latest_completeness = None
        for snapshot in snapshots:
            latest_completeness = snapshot["completeness"]
        not_visible = [
            key for key, status in visibility.items() if status != "visible"
        ]
        observed_keys = {node["provider_message_key"] for node in nodes}
        missing_refs = sorted(key for key in visibility if key not in observed_keys)
        pending_count = sum(
            1
            for node in nodes
            if any(p.startswith("unresolved:") for p in parent_of.get(node["id"], []))
        )
        referenced_only = asset_counts.get("referenced_only", 0)
        failed_assets = asset_counts.get("failed", 0)
        verified_assets = asset_counts.get("verified_blob", 0)

        lines: list[str] = []
        title = conversation["title"]
        heading = (
            escape_inline(title)
            if title
            else f"(untitled conversation {escape_inline(conversation_id[:8])})"
        )
        lines.append(f"# {heading}")
        lines.append("")
        lines.append(f"- conversation_id: {code_span(conversation_id)}")
        lines.append(f"- scope_id: {code_span(conversation['scope_id'])}")
        lines.append(f"- scope_label: {escape_inline(scope_label)}")
        lines.append(
            f"- conversation_ref: {code_span(conversation['source_key'])}"
        )
        evidence = latest_completeness or "unknown"
        lines.append(f"- evidence: {code_span(evidence)}")
        lines.append(f"- first_seen_at: {escape_inline(conversation['first_seen_at'])}")
        lines.append(f"- last_seen_at: {escape_inline(conversation['last_seen_at'])}")
        lines.append(f"- snapshot_observations: {len(snapshots)}")
        lines.append(
            f"- message_nodes: {len(nodes)} (versions: {version_total})"
        )
        lines.append(f"- asset_references: {len(assets)}")
        lines.append("")
        if evidence == "visible_dom_only":
            lines.append(
                "> **Evidence: `visible_dom_only`.** Only content visible in the page DOM "
                "was observed. This is not a complete conversation tree; hidden "
                "branches, unloaded history and unobserved metadata are unknown."
            )
            lines.append("")
        elif evidence == "unknown":
            lines.append(
                "> **Evidence: unknown.** No completeness label was recorded for "
                "this conversation; treat omissions as unknown, not as deleted data."
            )
            lines.append("")

        # --- coverage / warnings ------------------------------------------------
        lines.append("## Coverage and warnings")
        lines.append("")
        warning_lines: list[str] = []
        if not_visible:
            warning_lines.append(
                f"- {len(not_visible)} message(s) were marked disappeared by a later "
                "DOM observation. Nothing was deleted locally; the raw events and all "
                "versions are retained (DOM disappearance is not remote deletion)."
            )
        if missing_refs:
            warning_lines.append(
                f"- {len(missing_refs)} visible message reference(s) have no observed "
                "content yet (no `message_observed` event): "
                + ", ".join(code_span(key) for key in missing_refs[:20])
            )
        if pending_count:
            warning_lines.append(
                f"- {pending_count} message node(s) have an unresolved parent edge "
                "(the parent has not been observed yet)."
            )
        if unknown_events:
            warning_lines.append(
                "- unknown event type(s) were persisted raw and not projected: "
                + ", ".join(
                    f"{code_span(row['event_type'])} ({int(row['n'])})"
                    for row in unknown_events
                )
            )
        if referenced_only or failed_assets:
            warning_lines.append(
                "- **referenced only != backed up**: "
                f"{referenced_only} reference(s) have no verified bytes and "
                f"{failed_assets} upload(s) failed. Do not treat these assets as archived."
            )
        if not warning_lines:
            warning_lines.append("- No missingness warnings recorded for this view.")
        lines.extend(warning_lines)
        lines.append("")

        # --- title history ------------------------------------------------------
        lines.append("## Title history")
        lines.append("")
        if titles:
            for entry in titles:
                lines.append(
                    f"- {escape_inline(entry['observed_at'])} — "
                    f"{escape_inline(entry['title'])}"
                )
        elif title:
            lines.append(f"- (initial) — {escape_inline(title)}")
        else:
            lines.append("- no title observed")
        lines.append("")

        # --- messages -----------------------------------------------------------
        lines.append("## Messages (`visible_dom_only`)")
        lines.append("")
        if not nodes:
            lines.append("_No message content was observed._")
            lines.append("")
        for index, node in enumerate(nodes, start=1):
            node_versions = versions_by_node.get(node["id"], [])
            role = node["role"] if node["role"] is not None else "unknown"
            lines.append(
                f"### {index}. role={escape_inline(role)} "
                f"key={code_span(node['provider_message_key'])}"
            )
            lines.append("")
            lines.append(f"- node_id: {code_span(node['id'])}")
            lines.append(
                f"- first_seen_at: {escape_inline(node['first_seen_at'])}"
            )
            lines.append(f"- last_seen_at: {escape_inline(node['last_seen_at'])}")
            lines.append(
                f"- stream_state: {code_span(node['status'] or 'unknown')}"
            )
            if node["sequence"] is not None:
                lines.append(f"- sequence: {int(node['sequence'])}")
            lines.append(
                f"- visibility: "
                f"{code_span(visibility.get(node['provider_message_key'], 'unknown'))}"
            )
            parents = parent_of.get(node["id"], [])
            if parents:
                rendered_parents = []
                for parent_id in parents:
                    if parent_id.startswith("unresolved:"):
                        rendered_parents.append(
                            "unresolved parent "
                            + code_span(parent_id.split(":", 1)[1])
                        )
                    else:
                        parent_node = node_by_id.get(parent_id)
                        key = (
                            parent_node["provider_message_key"]
                            if parent_node is not None
                            else parent_id
                        )
                        rendered_parents.append(code_span(key))
                lines.append(f"- parent: {', '.join(rendered_parents)}")
            else:
                lines.append("- parent: (root / not observed)")
            child_keys = [
                code_span(node_by_id[child_id]["provider_message_key"])
                for child_id in children.get(node["id"], [])
                if child_id in node_by_id
            ]
            if child_keys:
                lines.append(f"- children (branches): {', '.join(child_keys)}")
            lines.append(f"- versions: {len(node_versions)}")
            lines.append("")
            for version_index, version in enumerate(node_versions, start=1):
                lines.append(
                    f"#### version {version_index} — "
                    f"{escape_inline(version['observed_at'])} — "
                    f"stream_state={code_span(version['stream_state'] or 'unknown')} "
                    f"content_kind={code_span(version['content_kind'] or 'unknown')} "
                    f"completeness={code_span(version['completeness'] or 'unknown')}"
                )
                lines.append("")
                lines.append(escape_block_text(version["text"]))
                lines.append("")
            if not node_versions:
                lines.append("_No text version was recorded for this node._")
                lines.append("")

        # --- assets -------------------------------------------------------------
        lines.append("## Assets")
        lines.append("")
        if not assets:
            lines.append("_No asset references were observed._")
            lines.append("")
        else:
            lines.append(
                f"Asset states: verified_blob={verified_assets}, "
                f"referenced_only={referenced_only}, failed={failed_assets}, "
                f"total={len(assets)}."
            )
            lines.append("")
            for asset in assets:
                display = escape_inline(asset["display_name"] or "(unnamed)")
                lines.append(f"### {display}")
                lines.append("")
                lines.append(f"- asset_ref_id: {code_span(asset['id'])}")
                status = asset["status"]
                lines.append(f"- status: {code_span(status)}")
                if status == "verified_blob":
                    lines.append(
                        f"- blob_sha256: {code_span(asset['blob_sha256'])} "
                        "(verified local bytes)"
                    )
                elif status == "referenced_only":
                    lines.append(
                        "- bytes: not present — referenced only, NOT backed up"
                    )
                elif status == "failed":
                    lines.append(
                        f"- last_error_code: "
                        f"{code_span(asset['last_error_code'] or 'unknown')}"
                    )
                if asset["mime_hint"]:
                    lines.append(
                        f"- mime_hint: {escape_inline(asset['mime_hint'])}"
                    )
                if asset["byte_size_hint"] is not None:
                    lines.append(f"- byte_size_hint: {int(asset['byte_size_hint'])}")
                if asset["origin_kind"]:
                    lines.append(
                        f"- origin_kind: {escape_inline(asset['origin_kind'])}"
                    )
                lines.append(
                    f"- first_seen_at: {escape_inline(asset['created_at'])}"
                )
                lines.append("")

        # --- snapshots ----------------------------------------------------------
        lines.append("## Snapshot observations")
        lines.append("")
        if snapshots:
            for snapshot in snapshots:
                lines.append(
                    f"- {escape_inline(snapshot['observed_at'])} — snapshot "
                    f"{code_span(snapshot['id'])} — completeness="
                    f"{code_span(snapshot['completeness'])} — raw "
                    f"{code_span(snapshot['raw_path'])}"
                )
        else:
            lines.append("- no conversation snapshot observed")
        lines.append("")
        lines.append("---")
        lines.append(
            f"Rendered by cca {SERVICE_VERSION} from local raw events and the canonical "
            "index. Views are derived and can be rebuilt; raw data is never modified."
        )
        markdown = "\n".join(lines) + "\n"
        meta = {
            "message_nodes": len(nodes),
            "message_versions": version_total,
            "asset_refs": len(assets),
            "snapshots": len(snapshots),
            "evidence": evidence,
        }
        return markdown, meta
