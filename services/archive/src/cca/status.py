"""Status summary (contract §2.5).

The status payload deliberately contains only counts, timestamps and error
codes: no conversation text, titles, filenames, tokens or URLs (docs/04 §7,
docs/08 §4).
"""

from __future__ import annotations

from . import SCHEMA_VERSION, SERVICE_VERSION
from .models.envelope import utc_now_iso

ASSET_STATUSES = (
    "verified_blob",
    "referenced_only",
    "failed",
    "unavailable",
    "pending",
    "queued",
    "fetching",
    "downloaded_unverified",
    "permission_denied",
    "expired",
    "unknown",
)


def build_status(service, scope_id: str | None = None) -> dict:
    """Build a status payload.

    ``scope_id=None`` is the local operator view (CLI) over the whole archive.
    The HTTP ``/v1/status`` endpoint always passes the authenticated token's
    scope so one paired client cannot see counts for another local scope.
    Recent error codes have no scope column in M1; the scoped view therefore
    omits them rather than leaking cross-scope activity metadata.
    """
    database = service.db
    scoped = scope_id is not None
    params: tuple = (scope_id,) if scoped else ()

    def count(sql: str, extra_params: tuple = ()) -> int:
        return int(database.scalar(sql, params + extra_params, default=0))

    scope_row = None
    scope_missing = False
    if scoped:
        scope_row = database.query_one(
            "SELECT id, label FROM scopes WHERE id = ?", (scope_id,)
        )
        if scope_row is None:
            # Fail closed: an authenticated scope id that no longer exists must
            # never fall back to the global operator view.  Keep scoped filters,
            # which naturally yield zeros, and mark the anomaly explicitly.
            scope_missing = True

    conversations_sql = "SELECT COUNT(*) FROM conversations"
    nodes_sql = (
        "SELECT COUNT(*) FROM message_nodes n "
        "JOIN conversations c ON c.id = n.conversation_id"
    )
    versions_sql = (
        "SELECT COUNT(*) FROM message_versions v "
        "JOIN message_nodes n ON n.id = v.node_id "
        "JOIN conversations c ON c.id = n.conversation_id"
    )
    if scoped:
        conversations_sql += " WHERE scope_id = ?"
        nodes_sql += " WHERE c.scope_id = ?"
        versions_sql += " WHERE c.scope_id = ?"

    counts = {
        "scopes": 1 if scoped and scope_row is not None else (0 if scoped else count("SELECT COUNT(*) FROM scopes")),
        "conversations": count(conversations_sql),
        "message_nodes": count(nodes_sql),
        "message_versions": count(versions_sql),
        "events": count("SELECT COUNT(*) FROM events" + (" WHERE scope_id = ?" if scoped else "")),
        "snapshots": count("SELECT COUNT(*) FROM snapshots" + (" WHERE scope_id = ?" if scoped else "")),
        "blobs": count(
            "SELECT COUNT(DISTINCT blob_sha256) FROM asset_refs "
            "WHERE scope_id = ? AND blob_sha256 IS NOT NULL"
            if scoped
            else "SELECT COUNT(*) FROM blobs"
        ),
        "conversation_aliases": count(
            "SELECT COUNT(*) FROM conversation_aliases"
            + (" WHERE scope_id = ?" if scoped else "")
        ),
    }
    asset_sql = "SELECT status, COUNT(*) AS n FROM asset_refs"
    if scoped:
        asset_sql += " WHERE scope_id = ?"
    asset_sql += " GROUP BY status"
    asset_rows = database.query_all(asset_sql, params)
    asset_counts = {status: 0 for status in ASSET_STATUSES}
    total_assets = 0
    for row in asset_rows:
        status = row["status"]
        asset_counts[status] = int(row["n"])
        total_assets += int(row["n"])
    asset_counts["total"] = total_assets

    last_event_sql = (
        "SELECT observed_at FROM events "
        + ("WHERE scope_id = ? " if scoped else "")
        + "ORDER BY observed_at DESC LIMIT 1"
    )
    last_event = database.query_one(last_event_sql, params)
    if scoped:
        recent_errors: list[dict] = []
    else:
        recent_errors = [
            {
                "at": row["at"],
                "component": row["component"],
                "error_code": row["error_code"],
            }
            for row in database.query_all(
                "SELECT at, component, error_code FROM recent_errors "
                "ORDER BY id DESC LIMIT 10"
            )
        ]
    paired_sql = "SELECT COUNT(*) FROM pairings WHERE revoked_at IS NULL"
    if scoped:
        paired_sql += " AND scope_id = ?"
    payload = {
        "service_version": SERVICE_VERSION,
        "schema_version": SCHEMA_VERSION,
        "archive_format_version": service.root.read_format()["archive_format_version"],
        "scopes": counts["scopes"],
        "conversations": counts["conversations"],
        "message_nodes": counts["message_nodes"],
        "message_versions": counts["message_versions"],
        "events": counts["events"],
        "snapshots": counts["snapshots"],
        "blobs": counts["blobs"],
        "conversation_aliases": counts["conversation_aliases"],
        "asset_refs": asset_counts,
        "last_event_at": last_event["observed_at"] if last_event else None,
        "recent_errors": recent_errors,
        "paired_clients": count(paired_sql),
        "server_time": utc_now_iso(),
    }
    if scoped:
        payload["scope"] = (
            {"id": scope_row["id"], "label": scope_row["label"]}
            if scope_row is not None
            else None
        )
        payload["scope_missing"] = scope_missing
    return payload


def summarize_for_cli(status: dict) -> list[str]:
    """Human-readable status lines (no content, no filenames)."""
    asset_refs = status["asset_refs"]
    not_backed_up = (
        asset_refs.get("referenced_only", 0)
        + asset_refs.get("failed", 0)
        + asset_refs.get("unavailable", 0)
    )
    lines = [
        f"Archive status  (service {status['service_version']}, "
        f"format v{status['archive_format_version']})",
        f"  scopes:            {status['scopes']}",
        f"  conversations:     {status['conversations']}",
        f"  message nodes:     {status['message_nodes']}",
        f"  message versions:  {status['message_versions']}",
        f"  events:            {status['events']}",
        f"  snapshots:         {status['snapshots']}",
        f"  blobs:             {status['blobs']}",
        f"  asset references:  {asset_refs.get('total', 0)} "
        f"(verified: {asset_refs.get('verified_blob', 0)}, "
        f"referenced only: {asset_refs.get('referenced_only', 0)}, "
        f"failed: {asset_refs.get('failed', 0)})",
        f"  paired clients:    {status['paired_clients']}",
        f"  last event at:     {status['last_event_at']}",
    ]
    if status["recent_errors"]:
        lines.append("  recent errors:")
        for entry in status["recent_errors"]:
            lines.append(
                f"    {entry['at']}  {entry['component']}: {entry['error_code']}"
            )
    if not_backed_up:
        lines.append(
            f"  NOTE: {not_backed_up} asset reference(s) are NOT backed up "
            "(referenced only / failed). Referenced only != backed up."
        )
    return lines
