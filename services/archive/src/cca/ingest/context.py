"""Projection context and small index bookkeeping helpers."""

from __future__ import annotations

from dataclasses import dataclass

from ..config import ArchiveRoot
from ..jsonio import canonical_json_bytes
from ..models.envelope import utc_now_iso
from ..storage.raw import RawEventStore


@dataclass(frozen=True)
class IngestContext:
    root: ArchiveRoot
    raw: RawEventStore


def record_recent_error(conn, *, component: str, error_code: str, detail: dict | None = None) -> None:
    """Append a sanitized error entry (codes only, never content)."""
    safe_detail = {"keys": sorted((detail or {}).keys())}
    conn.execute(
        "INSERT INTO recent_errors (at, component, error_code, detail_json) "
        "VALUES (?, ?, ?, ?)",
        (utc_now_iso(), component, error_code, canonical_json_bytes(safe_detail).decode("utf-8")),
    )
    # Keep the operational log bounded; archived raw data is never touched.
    conn.execute(
        "DELETE FROM recent_errors WHERE id <= "
        "(SELECT MAX(id) FROM recent_errors) - 500"
    )


def record_compatibility_gap(conn, *, source: str, gap_code: str, at: str) -> None:
    conn.execute(
        """
        INSERT INTO compatibility_gaps
            (source, gap_code, first_seen_at, last_seen_at, occurrences)
        VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(source, gap_code) DO UPDATE SET
            last_seen_at = excluded.last_seen_at,
            occurrences = compatibility_gaps.occurrences + 1
        """,
        (source, gap_code, at, at),
    )


def count_asset_states(conn, conversation_id: str) -> dict:
    rows = conn.execute(
        "SELECT status, COUNT(*) AS n FROM asset_refs WHERE conversation_id = ? "
        "GROUP BY status",
        (conversation_id,),
    ).fetchall()
    counts = {row["status"]: row["n"] for row in rows}
    verified = int(counts.get("verified_blob", 0))
    pending = (
        int(counts.get("referenced_only", 0))
        + int(counts.get("pending", 0))
        + int(counts.get("queued", 0))
        + int(counts.get("fetching", 0))
    )
    unavailable = (
        int(counts.get("unavailable", 0))
        + int(counts.get("expired", 0))
        + int(counts.get("permission_denied", 0))
    )
    failed = int(counts.get("failed", 0))
    return {
        "verified": verified,
        "pending": pending,
        "unavailable": unavailable,
        "failed": failed,
    }
