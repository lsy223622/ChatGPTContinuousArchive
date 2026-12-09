"""Canonical-index projections for the three M1 event types.

Projections run inside the ingest transaction after the raw event has been
fsynced.  They only ever *add* information: message versions are append-only
keyed by node and content hash, disappeared messages get a visibility mark
instead of a delete, and a previously verified asset is never downgraded.
"""

from __future__ import annotations

import json
import sqlite3

from ..ids import (
    asset_ref_id,
    conversation_id as make_conversation_id,
    message_node_id,
    message_version_id,
    sha256_text,
    snapshot_id as make_snapshot_id,
)
from ..models.envelope import ParsedEvent
from .context import IngestContext, count_asset_states, record_compatibility_gap
from .merge import merge_conversation
from .snapshots import (
    build_manifest_payload,
    manifest_relative_path,
    write_manifest,
)

VISIBLE = "visible"
NOT_VISIBLE = "disappeared"
ASSET_REFERENCED_ONLY = "referenced_only"
# Provider history captures are the only source whose message sequence is an
# absolute conversation position (see packages/extension history_api.ts).
PROVIDER_COMPLETENESS = "provider_history_api"


# --- scopes / conversations -----------------------------------------------------
def ensure_scope(conn: sqlite3.Connection, label: str, observed_at: str) -> sqlite3.Row:
    from ..ids import scope_id as make_scope_id

    scope = make_scope_id(label)
    conn.execute(
        "INSERT OR IGNORE INTO scopes (id, label, created_at) VALUES (?, ?, ?)",
        (scope, label, observed_at),
    )
    return conn.execute("SELECT * FROM scopes WHERE id = ?", (scope,)).fetchone()


def _get_conversation(conn: sqlite3.Connection, conv_id: str):
    return conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()


def find_conversation(conn: sqlite3.Connection, scope_id: str, ref: str):
    alias = conn.execute(
        "SELECT conversation_id FROM conversation_aliases WHERE scope_id = ? AND alias = ?",
        (scope_id, ref),
    ).fetchone()
    if alias is not None:
        return _get_conversation(conn, alias["conversation_id"])
    return conn.execute(
        "SELECT * FROM conversations WHERE scope_id = ? AND source_key = ?",
        (scope_id, ref),
    ).fetchone()


def _create_conversation(
    conn: sqlite3.Connection,
    scope_id: str,
    source_key: str,
    observed_at: str,
    *,
    stable: bool,
) -> sqlite3.Row:
    conv_id = make_conversation_id(scope_id, source_key)
    connector = _get_conversation(conn, conv_id)
    if connector is not None:
        return connector
    conn.execute(
        "INSERT OR IGNORE INTO conversations "
        "(id, scope_id, source_key, title, stable, first_seen_at, last_seen_at, created_at) "
        "VALUES (?, ?, ?, NULL, ?, ?, ?, ?)",
        (conv_id, scope_id, source_key, 1 if stable else 0, observed_at, observed_at, observed_at),
    )
    return _get_conversation(conn, conv_id)


def resolve_conversation(
    conn: sqlite3.Connection, scope_id: str, ref: str, observed_at: str
) -> sqlite3.Row:
    existing = find_conversation(conn, scope_id, ref)
    if existing is not None:
        return existing
    return _create_conversation(conn, scope_id, ref, observed_at, stable=False)


# --- titles / visibility --------------------------------------------------------
def _latest_title(conn: sqlite3.Connection, conv_id: str) -> str | None:
    row = conn.execute(
        "SELECT title FROM conversation_titles WHERE conversation_id = ? "
        "ORDER BY observed_at DESC, id DESC LIMIT 1",
        (conv_id,),
    ).fetchone()
    return row["title"] if row is not None else None


def record_title(
    conn: sqlite3.Connection,
    *,
    conversation_id: str,
    title: str,
    observed_at: str,
    event_id: str,
) -> None:
    current = _latest_title(conn, conversation_id)
    if current != title:
        conn.execute(
            "INSERT OR IGNORE INTO conversation_titles "
            "(conversation_id, title, observed_at, event_id) VALUES (?, ?, ?, ?)",
            (conversation_id, title, observed_at, event_id),
        )
    latest = _latest_title(conn, conversation_id)
    conn.execute(
        "UPDATE conversations SET title = ? WHERE id = ?", (latest, conversation_id)
    )


def upsert_visibility(
    conn: sqlite3.Connection, *, conversation_id: str, message_key: str, status: str, observed_at: str
) -> None:
    existing = conn.execute(
        "SELECT * FROM message_visibility WHERE conversation_id = ? AND message_key = ?",
        (conversation_id, message_key),
    ).fetchone()
    if existing is None:
        conn.execute(
            "INSERT INTO message_visibility "
            "(conversation_id, message_key, status, first_marked_at, last_marked_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (conversation_id, message_key, status, observed_at, observed_at),
        )
    elif observed_at >= (existing["last_marked_at"] or ""):
        conn.execute(
            "UPDATE message_visibility SET status = ?, last_marked_at = ? "
            "WHERE conversation_id = ? AND message_key = ?",
            (status, observed_at, conversation_id, message_key),
        )


# --- projectors -----------------------------------------------------------------
def apply_conversation_observed(
    conn: sqlite3.Connection,
    ctx: IngestContext,
    event: ParsedEvent,
    *,
    raw_relative_path: str,
    raw_sha256: str,
) -> dict:
    payload = event.normalized
    observed = event.observed_at_iso
    scope = ensure_scope(conn, event.account_scope, observed)
    scope_id = scope["id"]
    key = payload["conversation_key"]
    stable = payload["stable"]
    canonical_id = make_conversation_id(scope_id, key)
    gaps: list[str] = []

    if stable and payload["aliases"] and event.source == "dom_live":
        if payload.get("promotion_evidence") not in {
            "shared_stable_message_ids",
            "stable_message_id_upgrade",
        }:
            # M2.1 defence in depth: old/new producers that alias without the
            # shared-stable-message-ID evidence remain visible in diagnostics.
            # Raw is preserved; we do not rewrite historical merges here.
            gaps.append("alias_evidence_missing")

    if stable:
        canonical = _create_conversation(conn, scope_id, key, observed, stable=True)
        target_id = canonical_id

        candidates = []
        primary = find_conversation(conn, scope_id, key)
        if primary is not None and primary["id"] != canonical_id:
            candidates.append(primary)
        for alias in payload["aliases"]:
            if alias == key:
                continue
            candidate = find_conversation(conn, scope_id, alias)
            if candidate is None or candidate["id"] == canonical_id:
                continue
            if candidate["stable"]:
                gaps.append("alias_conflict")
                continue
            candidates.append(candidate)

        seen: set[str] = set()
        for candidate in candidates:
            if candidate["id"] in seen:
                continue
            seen.add(candidate["id"])
            if candidate["stable"]:
                gaps.append("alias_conflict")
                continue
            merge_conversation(
                conn, ctx, target_id=canonical_id, source_id=candidate["id"]
            )

        conn.execute(
            "UPDATE conversations SET stable = 1, "
            "last_seen_at = MAX(last_seen_at, ?) WHERE id = ?",
            (observed, target_id),
        )

        for alias in payload["aliases"]:
            if alias == key:
                continue
            existing = conn.execute(
                "SELECT conversation_id FROM conversation_aliases "
                "WHERE scope_id = ? AND alias = ?",
                (scope_id, alias),
            ).fetchone()
            if existing is None:
                conn.execute(
                    "INSERT INTO conversation_aliases "
                    "(scope_id, alias, conversation_id, created_at) VALUES (?, ?, ?, ?)",
                    (scope_id, alias, target_id, observed),
                )
            elif existing["conversation_id"] != target_id:
                gaps.append("alias_conflict")
    else:
        target = resolve_conversation(conn, scope_id, key, observed)
        target_id = target["id"]
        conn.execute(
            "UPDATE conversations SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?",
            (observed, target_id),
        )

    if payload["title"] is not None:
        record_title(
            conn,
            conversation_id=target_id,
            title=payload["title"],
            observed_at=observed,
            event_id=event.event_id,
        )

    for ref in payload["visible_message_refs"]:
        upsert_visibility(
            conn,
            conversation_id=target_id,
            message_key=ref,
            status=VISIBLE,
            observed_at=observed,
        )
    for ref in payload["disappeared_message_refs"]:
        # Never a delete: the raw events, versions and nodes stay in place.
        upsert_visibility(
            conn,
            conversation_id=target_id,
            message_key=ref,
            status=NOT_VISIBLE,
            observed_at=observed,
        )

    for gap in sorted(set(gaps)):
        record_compatibility_gap(
            conn, source=event.source, gap_code=gap, at=observed
        )

    assets = count_asset_states(conn, target_id)
    manifest_warnings = sorted(
        set(
            payload["payload_warnings"]
            + (
                ["asset_references_not_materialized"]
                if assets["pending"] > 0
                else []
            )
            + (["alias_conflict"] if gaps else [])
        )
    )
    snap_id = make_snapshot_id(event.source, scope_id, target_id, event.event_id)
    manifest = build_manifest_payload(
        snapshot_id=snap_id,
        source=event.source,
        scope_id=scope_id,
        conversation_id=target_id,
        event_id=event.event_id,
        captured_at=observed,
        raw_sha256=raw_sha256,
        raw_path=raw_relative_path,
        completeness=payload["completeness"],
        warnings=manifest_warnings,
        assets=assets,
    )
    import json as _json

    manifest_relative = manifest_relative_path(
        event.source, scope_id, target_id, snap_id
    )
    written = write_manifest(ctx.root, manifest_relative, manifest)
    conn.execute(
        "INSERT OR REPLACE INTO snapshots "
        "(id, conversation_id, scope_id, source, observed_at, sha256, raw_path, "
        "manifest_path, manifest_sha256, completeness, warnings_json, assets_json, "
        "event_id, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            snap_id,
            target_id,
            scope_id,
            event.source,
            observed,
            raw_sha256,
            raw_relative_path,
            written.relative_path,
            written.sha256,
            payload["completeness"],
            _json.dumps(manifest_warnings, ensure_ascii=False),
            _json.dumps(assets, ensure_ascii=False, sort_keys=True),
            event.event_id,
            observed,
        ),
    )

    warnings = sorted(set(event.warnings + tuple(gaps)))
    return {"conversation_id": target_id, "snapshot_id": snap_id, "warnings": warnings}


def apply_message_observed(
    conn: sqlite3.Connection,
    ctx: IngestContext,
    event: ParsedEvent,
    *,
    raw_relative_path: str,
) -> dict:
    payload = event.normalized
    observed = event.observed_at_iso
    scope = ensure_scope(conn, event.account_scope, observed)
    conversation = resolve_conversation(
        conn, scope["id"], event.conversation_ref, observed
    )
    conv_id = conversation["id"]
    message_key = payload["message_key"]
    if conversation["stable"]:
        # A stable provider event can retroactively prove that a local pending
        # conversation is the same chat: pending DOM nodes retain stable provider
        # message ids. Merge those pending rows into the stable conversation now,
        # so a replay from Raw reproduces the same reconciliation.
        for pending in conn.execute(
            """
            SELECT DISTINCT c.id
            FROM conversations c
            JOIN message_nodes n ON n.conversation_id = c.id
            WHERE c.scope_id = ? AND c.stable = 0 AND c.id != ?
              AND n.provider_message_key = ?
            """,
            (scope["id"], conv_id, message_key),
        ).fetchall():
            merge_conversation(conn, ctx, target_id=conv_id, source_id=pending["id"])
    node_id = message_node_id(conv_id, message_key)
    node = conn.execute(
        "SELECT * FROM message_nodes WHERE id = ?", (node_id,)
    ).fetchone()
    role = payload["role"]
    stream_state = payload["stream_state"]
    sequence = payload["sequence"]
    # Only provider history captures number messages by conversation position.
    # Live DOM captures reuse ``sequence`` as an observation counter, so their
    # value must never overwrite an already derived order (see ingest/order.py).
    absolute_sequence = payload["completeness"] == PROVIDER_COMPLETENESS
    if node is None:
        conn.execute(
            "INSERT INTO message_nodes "
            "(id, conversation_id, provider_message_key, role, status, sequence, "
            "first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (node_id, conv_id, message_key, role, stream_state, sequence, observed, observed),
        )
    else:
        # Keep the first recognized role; keep the latest stream state.
        effective_role = role
        if node["role"] not in (None, "unknown") and role == "unknown":
            effective_role = node["role"]
        newer = observed >= (node["last_seen_at"] or "")
        if absolute_sequence and newer:
            next_sequence = sequence
        else:
            next_sequence = node["sequence"]
        conn.execute(
            "UPDATE message_nodes SET role = ?, status = ?, sequence = ?, "
            "first_seen_at = MIN(first_seen_at, ?), last_seen_at = MAX(last_seen_at, ?) "
            "WHERE id = ?",
            (
                effective_role,
                stream_state if newer else node["status"],
                next_sequence,
                observed,
                observed,
                node_id,
            ),
        )

    structure = event.payload.get("structure")
    content_hash = sha256_text(payload["text"])
    citation_sources = event.payload.get("citation_sources")
    version_content = [payload["text"], structure if isinstance(structure, list) else []]
    if isinstance(citation_sources, dict) and citation_sources:
        version_content.append(citation_sources)
    if version_content[1] or len(version_content) > 2:
        content_hash = sha256_text(json.dumps(
            version_content, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
        ))
    provider_created_at = payload.get("provider_created_at")
    provider_updated_at = payload.get("provider_updated_at")
    version_exists = conn.execute(
        "SELECT 1 FROM message_versions WHERE node_id = ? AND content_hash = ?",
        (node_id, content_hash),
    ).fetchone()
    if version_exists is None:
        conn.execute(
            "INSERT OR IGNORE INTO message_versions "
            "(id, node_id, content_hash, text, content_kind, stream_state, sequence, "
            "completeness, observed_at, event_id, raw_path, created_at, "
            "provider_created_at, provider_updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                message_version_id(node_id, content_hash),
                node_id,
                content_hash,
                payload["text"],
                payload["content_kind"],
                stream_state,
                sequence,
                payload["completeness"],
                observed,
                event.event_id,
                raw_relative_path,
                observed,
                provider_created_at,
                provider_updated_at,
            ),
        )
    else:
        # Content versions are deduplicated by content hash (one row per distinct
        # content).  The *latest observation state* of that content is still
        # meaningful: streaming -> settled often arrives with identical text.
        # Keep the first observed_at/event/raw evidence, but advance the state so
        # the index and Markdown do not keep claiming "streaming" forever.
        # Raw events retain every intermediate state for full history.
        conn.execute(
            "UPDATE message_versions SET stream_state = ?, sequence = ?, "
            "content_kind = CASE WHEN completeness = ? AND ? != ? THEN content_kind ELSE ? END, "
            "completeness = CASE WHEN completeness = ? THEN completeness ELSE ? END, "
            "provider_created_at = COALESCE(?, provider_created_at), "
            "provider_updated_at = COALESCE(?, provider_updated_at) "
            "WHERE node_id = ? AND content_hash = ? AND observed_at <= ?",
            (
                stream_state,
                sequence,
                PROVIDER_COMPLETENESS,
                payload["completeness"],
                PROVIDER_COMPLETENESS,
                payload["content_kind"],
                PROVIDER_COMPLETENESS,
                payload["completeness"],
                provider_created_at,
                provider_updated_at,
                node_id,
                content_hash,
                observed,
            ),
        )

    parent_key = payload["parent_key"]
    if parent_key is not None:
        parent = conn.execute(
            "SELECT id FROM message_nodes WHERE conversation_id = ? "
            "AND provider_message_key = ?",
            (conv_id, parent_key),
        ).fetchone()
        if parent is not None:
            conn.execute(
                "INSERT OR IGNORE INTO message_edges "
                "(conversation_id, parent_node_id, child_node_id, first_observed_at) "
                "VALUES (?, ?, ?, ?)",
                (conv_id, parent["id"], node_id, observed),
            )
        else:
            # Parent not observed yet: keep a pending edge and resolve it when
            # the parent arrives (out-of-order delivery is normal).
            conn.execute(
                "INSERT OR IGNORE INTO pending_message_edges "
                "(conversation_id, parent_message_key, child_node_id, first_observed_at) "
                "VALUES (?, ?, ?, ?)",
                (conv_id, parent_key, node_id, observed),
            )
    _resolve_pending_edges_for_key(conn, conv_id, message_key, node_id)
    conn.execute(
        "UPDATE asset_refs SET message_node_id = ?, updated_at = ? "
        "WHERE conversation_id = ? AND provider_message_key = ? "
        "AND message_node_id IS NULL",
        (node_id, observed, conv_id, message_key),
    )
    return {"conversation_id": conv_id, "node_id": node_id, "warnings": list(event.warnings)}


def _resolve_pending_edges_for_key(
    conn: sqlite3.Connection, conv_id: str, message_key: str, node_id: str
) -> int:
    pending = conn.execute(
        "SELECT * FROM pending_message_edges WHERE conversation_id = ? "
        "AND parent_message_key = ?",
        (conv_id, message_key),
    ).fetchall()
    for row in pending:
        conn.execute(
            "INSERT OR IGNORE INTO message_edges "
            "(conversation_id, parent_node_id, child_node_id, first_observed_at) "
            "VALUES (?, ?, ?, ?)",
            (conv_id, node_id, row["child_node_id"], row["first_observed_at"]),
        )
    if pending:
        conn.execute(
            "DELETE FROM pending_message_edges WHERE conversation_id = ? "
            "AND parent_message_key = ?",
            (conv_id, message_key),
        )
    return len(pending)


def apply_asset_referenced(
    conn: sqlite3.Connection,
    ctx: IngestContext,
    event: ParsedEvent,
    *,
    raw_relative_path: str,
) -> dict:
    payload = event.normalized
    observed = event.observed_at_iso
    scope = ensure_scope(conn, event.account_scope, observed)
    conversation = resolve_conversation(
        conn, scope["id"], event.conversation_ref, observed
    )
    conv_id = conversation["id"]
    message_key = payload["message_key"]
    if (
        event.source == "dom_live"
        and payload.get("origin_kind") == "dom_reference"
        and not payload.get("display_name")
        and not payload.get("mime_hint")
        and payload.get("byte_size_hint") is None
    ):
        # DOM icon/toolbar images were historically misclassified as assets.
        # Keep the Raw event immutable but do not project a phantom attachment.
        return {
            "conversation_id": conv_id,
            "asset_ref_id": None,
            "warnings": ["phantom_asset_reference_skipped"],
        }
    node = conn.execute(
        "SELECT id FROM message_nodes WHERE conversation_id = ? "
        "AND provider_message_key = ?",
        (conv_id, message_key),
    ).fetchone()
    node_id = node["id"] if node is not None else None
    ref_id = asset_ref_id(scope["id"], payload["asset_key"])
    existing = conn.execute(
        "SELECT * FROM asset_refs WHERE id = ?", (ref_id,)
    ).fetchone()
    if existing is None:
        conn.execute(
            "INSERT INTO asset_refs "
            "(id, scope_id, conversation_id, message_node_id, provider_message_key, "
            "asset_key, display_name, mime_hint, byte_size_hint, origin_kind, status, "
            "blob_sha256, last_error_code, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
            (
                ref_id,
                scope["id"],
                conv_id,
                node_id,
                message_key,
                payload["asset_key"],
                payload["display_name"],
                payload["mime_hint"],
                payload["byte_size_hint"],
                payload["origin_kind"],
                ASSET_REFERENCED_ONLY,
                observed,
                observed,
            ),
        )
    else:
        # Only fill gaps; never overwrite a verified blob or an error state.
        conn.execute(
            "UPDATE asset_refs SET "
            "conversation_id = COALESCE(conversation_id, ?), "
            "message_node_id = COALESCE(message_node_id, ?), "
            "provider_message_key = COALESCE(provider_message_key, ?), "
            "display_name = COALESCE(display_name, ?), "
            "mime_hint = COALESCE(mime_hint, ?), "
            "byte_size_hint = COALESCE(byte_size_hint, ?), "
            "origin_kind = COALESCE(origin_kind, ?), "
            "updated_at = ? WHERE id = ?",
            (
                conv_id,
                node_id,
                message_key,
                payload["display_name"],
                payload["mime_hint"],
                payload["byte_size_hint"],
                payload["origin_kind"],
                observed,
                ref_id,
            ),
        )
    return {"conversation_id": conv_id, "asset_ref_id": ref_id, "warnings": list(event.warnings)}
