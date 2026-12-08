"""Archive lifecycle: ``cca init`` and shared startup helpers."""

from __future__ import annotations

import time
from pathlib import Path

from . import (
    ARCHIVE_FORMAT_VERSION,
    SCHEMA_VERSION,
    SERVICE_VERSION,
    errors,
)
from .config import ArchiveRoot
from .models.envelope import utc_now_iso
from .pairing import PairingService
from .storage.db import initialize_database


def init_archive(root: str | Path, *, force: bool = False) -> dict:
    """Create the archive layout/database or report an existing one.

    Idempotent: re-running on an existing archive never destroys data.  A new
    pairing code is issued when there is no pending code (the raw code is only
    known at issue time, so an existing pending code is left untouched and
    reported as ``pairing_code_pending``).  ``force=True`` replaces a pending
    code with a fresh one and returns it (useful for resetting a scripted
    environment without deleting the archive).
    """
    archive = ArchiveRoot(root)
    created = not archive.is_initialized()
    archive.ensure_layout()
    if created:
        archive.write_format(created_at=utc_now_iso())
    else:
        archive.read_format()  # validates archive_format_version

    database = initialize_database(archive.database_path)
    try:
        pairing = PairingService(archive, database)
        pairing.ensure_state_file()
        state = pairing.read_state()
        active = state.get("active") or {}
        pending = bool(active and not active.get("used_at"))
        issued = None
        rotated = False
        if force and pending:
            issued = pairing.issue_code(rotate=True)
            rotated = True
        elif not pending:
            issued = pairing.issue_code(rotate=False)
        return {
            "root": str(archive.root),
            "created": created,
            "archive_format_version": ARCHIVE_FORMAT_VERSION,
            "schema_version": SCHEMA_VERSION,
            "service_version": SERVICE_VERSION,
            "pairing_code": issued["pairing_code"] if issued else None,
            "pairing_code_pending": pending and not rotated,
            "pairing_code_used": bool(active and active.get("used_at")) if not issued else False,
            "pairing_code_rotated": rotated,
            "archive_root": archive.describe(),
        }
    finally:
        database.close_all()


def clean_stale_incoming(archive: ArchiveRoot, *, max_age_seconds: int = 24 * 3600) -> int:
    """Best-effort removal of stale ``incoming/*.tmp|*.part`` and abandoned upload sessions.

    Only temporary upload/import artifacts are touched; archive data is never
    deleted.  Stale means older than ``max_age_seconds``.
    """
    import shutil

    removed = 0
    incoming = archive.incoming_dir
    if not incoming.is_dir():
        return 0
    cutoff = time.time() - max_age_seconds
    for entry in incoming.iterdir():
        if not entry.is_file():
            continue
        if not entry.name.endswith((".tmp", ".part")):
            continue
        try:
            if entry.stat().st_mtime < cutoff:
                entry.unlink()
                removed += 1
        except OSError:
            continue
    sessions_dir = incoming / "asset-sessions"
    if sessions_dir.is_dir():
        for entry in sessions_dir.iterdir():
            if not entry.is_dir():
                continue
            meta = entry / "meta.json"
            try:
                mtime = meta.stat().st_mtime if meta.is_file() else entry.stat().st_mtime
                if mtime < cutoff:
                    shutil.rmtree(entry, ignore_errors=True)
                    removed += 1
            except OSError:
                continue
    return removed


def require_archive(root: str | Path) -> ArchiveRoot:
    archive = ArchiveRoot(root)
    if not archive.is_initialized():
        raise errors.ArchiveError(
            errors.ARCHIVE_NOT_INITIALIZED,
            f"no archive at {archive.root}; run `cca init --root` first",
            exit_code=1,
        )
    return archive
