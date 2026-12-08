"""Snapshot manifests under ``sources/snapshots/...`` (contract §3, docs/03 §7).

A snapshot manifest summarizes one ``conversation_observed`` event: which raw
event it came from, the raw SHA-256, completeness label, visibility warnings
and asset materialization counts at that observation time.  Manifests are
deterministic JSON (their bytes depend only on the stored fields), so
``rebuild`` reproduces them exactly and ``verify`` can re-hash them.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

from .. import ARCHIVE_FORMAT_VERSION
from ..config import ArchiveRoot
from ..jsonio import canonical_json_bytes
from ..paths import atomic_write_bytes, read_file_bytes, remove_file_quietly
from ..ids import sha256_hex


@dataclass(frozen=True)
class WrittenManifest:
    relative_path: str
    sha256: str
    size_bytes: int


def manifest_relative_path(
    source: str, scope_id: str, conversation_id: str, snapshot_id: str
) -> str:
    return (
        f"sources/snapshots/{source}/{scope_id}/{conversation_id}/{snapshot_id}.json"
    )


def build_manifest_payload(
    *,
    snapshot_id: str,
    source: str,
    scope_id: str,
    conversation_id: str,
    event_id: str,
    captured_at: str,
    raw_sha256: str,
    raw_path: str,
    completeness: str,
    warnings: list[str],
    assets: dict,
) -> dict:
    payload = {
        "archive_format_version": ARCHIVE_FORMAT_VERSION,
        "snapshot_id": snapshot_id,
        "source_type": source,
        "scope_id": scope_id,
        "conversation_local_id": conversation_id,
        "event_id": event_id,
        "captured_at": captured_at,
        "raw_sha256": raw_sha256,
        "raw_path": raw_path,
        "completeness": completeness,
        "assets": {
            "verified": int(assets.get("verified", 0)),
            "pending": int(assets.get("pending", 0)),
            "unavailable": int(assets.get("unavailable", 0)),
            "failed": int(assets.get("failed", 0)),
        },
        "warnings": list(warnings),
        "evidence": "fixture_only",
        "note": (
            "visible_dom_only data is not a complete conversation tree; "
            "pending/unavailable assets are references without verified bytes."
        ),
    }
    return payload


def write_manifest(
    root: ArchiveRoot, relative_path: str, payload: dict
) -> WrittenManifest:
    data = canonical_json_bytes(payload)
    absolute = root.resolve_relative(relative_path)
    atomic_write_bytes(absolute, data, tmp_dir=root.incoming_dir)
    return WrittenManifest(
        relative_path=relative_path, sha256=sha256_hex(data), size_bytes=len(data)
    )


def manifest_from_row(row) -> dict:
    """Rebuild the manifest payload from an indexed snapshot row."""
    warnings = json.loads(row["warnings_json"] or "[]")
    assets = json.loads(row["assets_json"] or "{}")
    return build_manifest_payload(
        snapshot_id=row["id"],
        source=row["source"],
        scope_id=row["scope_id"],
        conversation_id=row["conversation_id"],
        event_id=row["event_id"],
        captured_at=row["observed_at"],
        raw_sha256=row["sha256"],
        raw_path=row["raw_path"],
        completeness=row["completeness"],
        warnings=warnings,
        assets=assets,
    )


def rewrite_manifest(
    root: ArchiveRoot,
    row,
    *,
    new_snapshot_id: str | None = None,
    new_conversation_id: str | None = None,
) -> WrittenManifest:
    """Write a manifest for an existing row under a possibly new identity.

    Used when a provisional conversation is merged into its stable identity:
    snapshot IDs and manifest paths contain local conversation IDs, so both
    are recomputed deterministically and the old manifest file is removed
    (derived artifact only; the source event raw is untouched).
    """
    snapshot_id = new_snapshot_id or row["id"]
    conversation_id = new_conversation_id or row["conversation_id"]
    relative = manifest_relative_path(
        row["source"], row["scope_id"], conversation_id, snapshot_id
    )
    payload = build_manifest_payload(
        snapshot_id=snapshot_id,
        source=row["source"],
        scope_id=row["scope_id"],
        conversation_id=conversation_id,
        event_id=row["event_id"],
        captured_at=row["observed_at"],
        raw_sha256=row["sha256"],
        raw_path=row["raw_path"],
        completeness=row["completeness"],
        warnings=json.loads(row["warnings_json"] or "[]"),
        assets=json.loads(row["assets_json"] or "{}"),
    )
    written = write_manifest(root, relative, payload)
    old_relative = row["manifest_path"]
    if old_relative and old_relative != relative:
        try:
            remove_file_quietly(root.resolve_relative(old_relative))
        except Exception:  # noqa: BLE001 - stale derived manifest is reported by verify
            pass
    return written


def read_manifest(root: ArchiveRoot, relative_path: str) -> tuple[dict, bytes]:
    data = read_file_bytes(root.resolve_relative(relative_path))
    return json.loads(data), data
