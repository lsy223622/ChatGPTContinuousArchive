"""Merge a provisional conversation into its stable identity.

A chat page may expose a temporary conversation key first and a stable one
later (contract §1.3, docs/03 §5).  The archive keeps the provisional data and
*moves* it onto the deterministic local ID derived from the stable key instead
of duplicating or fuzzy-merging by text.  Only provisional (``stable = 0``)
conversations are ever merged automatically; a conflict between two stable
conversations is recorded as a compatibility gap and left for a human.

Rebuild replays the same events in observation order and executes the same
merge, which is why both paths converge on identical IDs and counts.  Raw
events -- including the provisional ones -- are never deleted.
"""

from __future__ import annotations

import sqlite3

from ..ids import message_node_id, message_version_id, snapshot_id
from ..models.envelope import utc_now_iso
from .context import IngestContext, record_compatibility_gap
from .snapshots import rewrite_manifest


def _get_conversation(conn: sqlite3.Connection, conversation_id: str):
    return conn.execute(
        "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
    ).fetchone()


def merge_conversation(
    conn: sqlite3.Connection,
    ctx: IngestContext,
    *,
    target_id: str,
    source_id: str,
) -> dict:
    """Move ``source_id`` data onto ``target_id`` in the current transaction."""
    if target_id == source_id:
        return {"merged": False}
    source = _get_conversation(conn, source_id)
    target = _get_conversation(conn, target_id)
    if source is None or target is None:
        return {"merged": False}

    # We temporarily move child rows whose parent key changes; checks are
    # deferred to COMMIT, at which point the final state is consistent.
    conn.execute("PRAGMA defer_foreign_keys = ON")
    scope_id = target["scope_id"]
    now = utc_now_iso()

    # 1. message node mapping (old local id -> canonical local id)
    source_nodes = conn.execute(
        "SELECT * FROM message_nodes WHERE conversation_id = ?", (source_id,)
    ).fetchall()
    mapping: dict[str, str] = {}
    merged_nodes = 0
    for node in source_nodes:
        new_id = message_node_id(target_id, node["provider_message_key"])
        mapping[node["id"]] = new_id
        existing = conn.execute(
            "SELECT * FROM message_nodes WHERE conversation_id = ? "
            "AND provider_message_key = ?",
            (target_id, node["provider_message_key"]),
        ).fetchone()
        if existing is not None:
            # Same source message already exists in the target conversation:
            # merge versions by content hash and drop the duplicate node row.
            for version in conn.execute(
                "SELECT * FROM message_versions WHERE node_id = ?", (node["id"],)
            ).fetchall():
                conn.execute(
                    """
                    INSERT OR IGNORE INTO message_versions
                        (id, node_id, content_hash, text, content_kind,
                         stream_state, sequence, completeness, observed_at,
                         event_id, raw_path, created_at,
                         provider_created_at, provider_updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        message_version_id(existing["id"], version["content_hash"]),
                        existing["id"],
                        version["content_hash"],
                        version["text"],
                        version["content_kind"],
                        version["stream_state"],
                        version["sequence"],
                        version["completeness"],
                        version["observed_at"],
                        version["event_id"],
                        version["raw_path"],
                        version["created_at"],
                        version["provider_created_at"],
                        version["provider_updated_at"],
                    ),
                )
            conn.execute("DELETE FROM message_versions WHERE node_id = ?", (node["id"],))
            role = existing["role"] or node["role"]
            newer = (node["last_seen_at"] or "") > (existing["last_seen_at"] or "")
            conn.execute(
                "UPDATE message_nodes SET role = ?, status = ?, sequence = ?, "
                "first_seen_at = MIN(first_seen_at, ?), "
                "last_seen_at = MAX(last_seen_at, ?) WHERE id = ?",
                (
                    role,
                    node["status"] if newer else existing["status"],
                    node["sequence"] if newer else existing["sequence"],
                    node["first_seen_at"],
                    node["last_seen_at"],
                    existing["id"],
                ),
            )
            conn.execute("DELETE FROM message_nodes WHERE id = ?", (node["id"],))
            merged_nodes += 1
        else:
            # Rewrite the node ID first; FK checks are deferred.
            conn.execute(
                "UPDATE message_nodes SET id = ?, conversation_id = ? WHERE id = ?",
                (new_id, target_id, node["id"]),
            )
            for version in conn.execute(
                "SELECT * FROM message_versions WHERE node_id = ?", (node["id"],)
            ).fetchall():
                conn.execute(
                    """
                    INSERT OR IGNORE INTO message_versions
                        (id, node_id, content_hash, text, content_kind,
                         stream_state, sequence, completeness, observed_at,
                         event_id, raw_path, created_at,
                         provider_created_at, provider_updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        message_version_id(new_id, version["content_hash"]),
                        new_id,
                        version["content_hash"],
                        version["text"],
                        version["content_kind"],
                        version["stream_state"],
                        version["sequence"],
                        version["completeness"],
                        version["observed_at"],
                        version["event_id"],
                        version["raw_path"],
                        version["created_at"],
                        version["provider_created_at"],
                        version["provider_updated_at"],
                    ),
                )
            conn.execute("DELETE FROM message_versions WHERE node_id = ?", (node["id"],))

    def mapped(node_id: str | None) -> str | None:
        if node_id is None:
            return None
        return mapping.get(node_id, node_id)

    # 2. edges
    for edge in conn.execute(
        "SELECT * FROM message_edges WHERE conversation_id = ?", (source_id,)
    ).fetchall():
        conn.execute(
            "INSERT OR IGNORE INTO message_edges "
            "(conversation_id, parent_node_id, child_node_id, first_observed_at) "
            "VALUES (?, ?, ?, ?)",
            (
                target_id,
                mapped(edge["parent_node_id"]),
                mapped(edge["child_node_id"]),
                edge["first_observed_at"],
            ),
        )
    conn.execute("DELETE FROM message_edges WHERE conversation_id = ?", (source_id,))

    # 3. pending (unresolved parent) edges
    for pending in conn.execute(
        "SELECT * FROM pending_message_edges WHERE conversation_id = ?", (source_id,)
    ).fetchall():
        conn.execute(
            "INSERT OR IGNORE INTO pending_message_edges "
            "(conversation_id, parent_message_key, child_node_id, first_observed_at) "
            "VALUES (?, ?, ?, ?)",
            (
                target_id,
                pending["parent_message_key"],
                mapped(pending["child_node_id"]),
                pending["first_observed_at"],
            ),
        )
    conn.execute(
        "DELETE FROM pending_message_edges WHERE conversation_id = ?", (source_id,)
    )

    # 4. asset references
    for asset in conn.execute(
        "SELECT * FROM asset_refs WHERE conversation_id = ?", (source_id,)
    ).fetchall():
        conn.execute(
            "UPDATE asset_refs SET conversation_id = ?, message_node_id = ?, "
            "updated_at = ? WHERE id = ?",
            (target_id, mapped(asset["message_node_id"]), now, asset["id"]),
        )

    # 5. snapshots (local IDs include the conversation ID, so recompute)
    moved_snapshots = 0
    for row in conn.execute(
        "SELECT * FROM snapshots WHERE conversation_id = ?", (source_id,)
    ).fetchall():
        new_snapshot_id = snapshot_id(
            row["source"], scope_id, target_id, row["event_id"]
        )
        written = rewrite_manifest(
            ctx.root,
            row,
            new_snapshot_id=new_snapshot_id,
            new_conversation_id=target_id,
        )
        conn.execute(
            "UPDATE snapshots SET id = ?, conversation_id = ?, manifest_path = ?, "
            "manifest_sha256 = ? WHERE id = ?",
            (
                new_snapshot_id,
                target_id,
                written.relative_path,
                written.sha256,
                row["id"],
            ),
        )
        moved_snapshots += 1

    # 6. events / aliases / visibility / titles
    conn.execute(
        "UPDATE events SET conversation_id = ? WHERE conversation_id = ?",
        (target_id, source_id),
    )
    conn.execute(
        "UPDATE conversation_aliases SET conversation_id = ? WHERE conversation_id = ?",
        (target_id, source_id),
    )

    for row in conn.execute(
        "SELECT * FROM message_visibility WHERE conversation_id = ?", (source_id,)
    ).fetchall():
        existing = conn.execute(
            "SELECT * FROM message_visibility WHERE conversation_id = ? "
            "AND message_key = ?",
            (target_id, row["message_key"]),
        ).fetchone()
        if existing is None:
            conn.execute(
                "INSERT INTO message_visibility "
                "(conversation_id, message_key, status, first_marked_at, last_marked_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    target_id,
                    row["message_key"],
                    row["status"],
                    row["first_marked_at"],
                    row["last_marked_at"],
                ),
            )
        elif (row["last_marked_at"] or "") > (existing["last_marked_at"] or ""):
            conn.execute(
                "UPDATE message_visibility SET status = ?, last_marked_at = ? "
                "WHERE conversation_id = ? AND message_key = ?",
                (
                    row["status"],
                    row["last_marked_at"],
                    target_id,
                    row["message_key"],
                ),
            )
    conn.execute(
        "DELETE FROM message_visibility WHERE conversation_id = ?", (source_id,)
    )

    for row in conn.execute(
        "SELECT * FROM conversation_titles WHERE conversation_id = ?", (source_id,)
    ).fetchall():
        conn.execute(
            "INSERT OR IGNORE INTO conversation_titles "
            "(conversation_id, title, observed_at, event_id) VALUES (?, ?, ?, ?)",
            (target_id, row["title"], row["observed_at"], row["event_id"]),
        )
    conn.execute(
        "DELETE FROM conversation_titles WHERE conversation_id = ?", (source_id,)
    )

    # 7. remember the provisional key as an alias of the stable conversation
    provisional_key = source["source_key"]
    if provisional_key != target["source_key"]:
        conn.execute(
            "INSERT OR REPLACE INTO conversation_aliases "
            "(scope_id, alias, conversation_id, created_at) VALUES (?, ?, ?, ?)",
            (scope_id, provisional_key, target_id, now),
        )

    # 8. remove the now-empty provisional conversation row
    conn.execute("DELETE FROM conversations WHERE id = ?", (source_id,))

    # 9. update target conversation summary fields
    conn.execute(
        "UPDATE conversations SET first_seen_at = MIN(first_seen_at, ?), "
        "last_seen_at = MAX(last_seen_at, ?) WHERE id = ?",
        (source["first_seen_at"], source["last_seen_at"], target_id),
    )

    # 10. resolve pending parent edges now that nodes live in the target
    _resolve_all_pending_edges(conn, target_id)

    return {
        "merged": True,
        "nodes_moved": len(mapping) - merged_nodes,
        "nodes_merged": merged_nodes,
        "snapshots_moved": moved_snapshots,
    }


def _resolve_all_pending_edges(conn: sqlite3.Connection, conversation_id: str) -> int:
    resolved = 0
    keys = conn.execute(
        "SELECT DISTINCT parent_message_key FROM pending_message_edges "
        "WHERE conversation_id = ?",
        (conversation_id,),
    ).fetchall()
    for key_row in keys:
        parent_key = key_row["parent_message_key"]
        parent = conn.execute(
            "SELECT id FROM message_nodes WHERE conversation_id = ? "
            "AND provider_message_key = ?",
            (conversation_id, parent_key),
        ).fetchone()
        if parent is None:
            continue
        pending = conn.execute(
            "SELECT * FROM pending_message_edges WHERE conversation_id = ? "
            "AND parent_message_key = ?",
            (conversation_id, parent_key),
        ).fetchall()
        for row in pending:
            conn.execute(
                "INSERT OR IGNORE INTO message_edges "
                "(conversation_id, parent_node_id, child_node_id, first_observed_at) "
                "VALUES (?, ?, ?, ?)",
                (
                    conversation_id,
                    parent["id"],
                    row["child_node_id"],
                    row["first_observed_at"],
                ),
            )
            resolved += 1
        conn.execute(
            "DELETE FROM pending_message_edges WHERE conversation_id = ? "
            "AND parent_message_key = ?",
            (conversation_id, parent_key),
        )
    return resolved
