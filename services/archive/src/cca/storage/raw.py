"""Immutable raw event objects (M1 contract §1/§3).

Raw event JSON is canonical UTF-8 (sorted keys, compact separators) so the
same client event always hashes identically and ``rebuild`` can reproduce it.
Writes go ``incoming/*.tmp`` -> flush -> fsync -> ``os.replace`` into
``events/YYYY/MM/<event_id>.json``.  Raw files are never rewritten once the
event is indexed: a conflicting payload with the same ``event_id`` is rejected
with ``event_id_conflict`` instead.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .. import errors
from ..config import ArchiveRoot
from ..ids import sha256_hex
from ..jsonio import canonical_json_bytes
from ..paths import (
    PathValidationError,
    atomic_write_bytes,
    ensure_parent,
    read_file_bytes,
    validate_segment,
)


def canonical_event_bytes(envelope: dict) -> bytes:
    """Serialize an event envelope to its canonical raw byte form."""
    try:
        return canonical_json_bytes(envelope)
    except (TypeError, ValueError) as exc:
        # e.g. lone surrogates, NaN, unserializable values
        raise errors.ArchiveError(
            errors.INVALID_PAYLOAD,
            "event envelope cannot be serialized as JSON",
            http_status=400,
            detail={"cause": type(exc).__name__},
        ) from exc


def event_relative_path(observed_at_year: int, observed_at_month: int, event_id: str) -> str:
    return f"events/{observed_at_year:04d}/{observed_at_month:02d}/{event_id}.json"


@dataclass(frozen=True)
class RawEventHandle:
    event_id: str
    relative_path: str
    absolute_path: Path
    sha256: str
    size_bytes: int
    existed: bool


class RawEventStore:
    """Read/write access to the immutable raw event layer."""

    def __init__(self, root: ArchiveRoot) -> None:
        self.root = root

    def path_for(self, event_id: str, *, year: int, month: int) -> Path:
        relative = event_relative_path(year, month, event_id)
        return self.root.resolve_relative(relative)

    def relative_for(self, event_id: str, *, year: int, month: int) -> str:
        return event_relative_path(year, month, event_id)

    def write_event_bytes(
        self, event_id: str, *, year: int, month: int, data: bytes
    ) -> RawEventHandle:
        """Atomically persist raw event bytes; existing files are not overwritten."""
        relative = self.relative_for(event_id, year=year, month=month)
        absolute = self.root.resolve_relative(relative)
        digest = sha256_hex(data)
        existed = absolute.is_file()
        if not existed:
            atomic_write_bytes(absolute, data, tmp_dir=self.root.incoming_dir)
        else:
            existing = read_file_bytes(absolute)
            if sha256_hex(existing) != digest:
                raise errors.ArchiveError(
                    errors.EVENT_ID_CONFLICT,
                    "event_id exists with different raw bytes",
                    http_status=409,
                    exit_code=1,
                )
        return RawEventHandle(
            event_id=event_id,
            relative_path=relative,
            absolute_path=absolute,
            sha256=digest,
            size_bytes=len(data),
            existed=existed,
        )

    def repair_event_bytes(
        self, event_id: str, *, year: int, month: int, data: bytes
    ) -> RawEventHandle:
        """Restore a raw file whose on-disk bytes disagree with the index.

        This is deliberately separate from :meth:`write_event_bytes` because
        ordinary ingestion must never overwrite a raw object.  Callers may use
        this only while holding the archive database write lock *and* after
        proving that ``data`` matches the already-indexed ``raw_sha256`` for the
        same ``event_id`` (see :class:`cca.ingest.engine.IngestEngine`).  That
        turns a detected bit-rot/tamper into a verified repair instead of a
        second conflicting write.
        """
        relative = self.relative_for(event_id, year=year, month=month)
        absolute = self.root.resolve_relative(relative)
        atomic_write_bytes(absolute, data, tmp_dir=self.root.incoming_dir)
        return RawEventHandle(
            event_id=event_id,
            relative_path=relative,
            absolute_path=absolute,
            sha256=sha256_hex(data),
            size_bytes=len(data),
            existed=True,
        )

    def read_event_bytes(self, relative_path: str) -> bytes:
        try:
            return read_file_bytes(self.root.resolve_relative(relative_path))
        except OSError as exc:
            raise errors.ArchiveError(
                errors.RAW_MISSING,
                "raw event file is missing",
                detail={"cause": type(exc).__name__},
            ) from exc

    def event_file_exists(self, relative_path: str) -> bool:
        try:
            return self.root.resolve_relative(relative_path).is_file()
        except errors.ArchiveError:
            return False

    def iter_event_files(self):
        """Yield ``(relative_path, absolute_path)`` for every raw event file."""
        root = self.root.events_dir
        if not root.is_dir():
            return
        for year_dir in sorted(root.iterdir(), key=lambda entry: entry.name):
            if not year_dir.is_dir():
                continue
            for month_dir in sorted(year_dir.iterdir(), key=lambda entry: entry.name):
                if not month_dir.is_dir():
                    continue
                for file in sorted(month_dir.iterdir(), key=lambda entry: entry.name):
                    if not file.is_file() or not file.name.endswith(".json"):
                        continue
                    relative = self.root.relative_to_root(file)
                    yield relative, file

    def ensure_event_id_safe(self, event_id: str) -> str:
        try:
            return validate_segment(event_id, max_length=128)
        except PathValidationError as exc:
            raise errors.ArchiveError(
                errors.INVALID_EVENT_ID,
                "event_id is not a safe path component",
                http_status=400,
                detail={"reason": exc.reason},
            ) from exc


def ensure_directory(path: Path) -> Path:
    ensure_parent(path / "placeholder")
    return path
