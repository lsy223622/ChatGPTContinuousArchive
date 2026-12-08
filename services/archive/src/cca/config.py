"""Archive-root layout, format marker and path accessors (M1 contract §3).

Layout::

    archive-root/
    ├── archive_format.json
    ├── incoming/
    ├── events/YYYY/MM/<event_id>.json
    ├── sources/snapshots/<source>/<scope_id>/<conversation_id>/<snapshot_id>.json
    ├── blobs/sha256/<ab>/<sha256>
    ├── index/archive.sqlite3
    ├── views/markdown/<scope_id>/<conversation_id>.md
    ├── reports/verify-<run_id>.json
    └── state/pairing.json, state/client-token.json, state/server.json
"""

from __future__ import annotations

from pathlib import Path

from . import (
    ARCHIVE_FORMAT_FILE,
    ARCHIVE_FORMAT_VERSION,
    SCHEMA_VERSION,
    SERVICE_VERSION,
    errors,
)
from .jsonio import canonical_json_bytes, read_json_file
from .paths import (
    PathValidationError,
    atomic_write_bytes,
    ensure_parent,
    is_inside,
    validate_segment,
)

STATE_PAIRING_FILE = "pairing.json"
STATE_CLIENT_TOKEN_FILE = "client-token.json"
STATE_SERVER_FILE = "server.json"
ASSET_BINDINGS_FILE = "asset-bindings.json"
DATABASE_FILE = "archive.sqlite3"


class ArchiveRoot:
    """Typed access to the archive directory tree with in-root path checks."""

    def __init__(self, root: str | Path) -> None:
        self.root = Path(root).expanduser().resolve()

    # --- layout -----------------------------------------------------------------
    @property
    def format_file(self) -> Path:
        return self.root / ARCHIVE_FORMAT_FILE

    @property
    def incoming_dir(self) -> Path:
        return self.root / "incoming"

    @property
    def events_dir(self) -> Path:
        return self.root / "events"

    @property
    def snapshots_dir(self) -> Path:
        return self.root / "sources" / "snapshots"

    @property
    def official_exports_dir(self) -> Path:
        return self.root / "sources" / "official-exports"

    @property
    def blobs_dir(self) -> Path:
        return self.root / "blobs" / "sha256"

    @property
    def index_dir(self) -> Path:
        return self.root / "index"

    @property
    def views_dir(self) -> Path:
        return self.root / "views" / "markdown"

    @property
    def reports_dir(self) -> Path:
        return self.root / "reports"

    @property
    def state_dir(self) -> Path:
        return self.root / "state"

    @property
    def database_path(self) -> Path:
        return self.index_dir / DATABASE_FILE

    @property
    def pairing_state_path(self) -> Path:
        return self.state_dir / STATE_PAIRING_FILE

    @property
    def client_token_path(self) -> Path:
        return self.state_dir / STATE_CLIENT_TOKEN_FILE

    @property
    def server_state_path(self) -> Path:
        return self.state_dir / STATE_SERVER_FILE

    @property
    def asset_bindings_path(self) -> Path:
        return self.state_dir / ASSET_BINDINGS_FILE

    def layout_dirs(self) -> list[Path]:
        return [
            self.incoming_dir,
            self.events_dir,
            self.snapshots_dir,
            self.official_exports_dir,
            self.blobs_dir,
            self.index_dir,
            self.views_dir,
            self.reports_dir,
            self.state_dir,
        ]

    def ensure_layout(self) -> None:
        for directory in self.layout_dirs():
            directory.mkdir(parents=True, exist_ok=True)

    # --- format marker ----------------------------------------------------------
    def is_initialized(self) -> bool:
        return self.format_file.is_file()

    def read_format(self) -> dict:
        if not self.format_file.is_file():
            raise errors.ArchiveError(
                errors.ARCHIVE_NOT_INITIALIZED,
                f"archive root {self.root} has no {ARCHIVE_FORMAT_FILE}",
                exit_code=1,
            )
        try:
            data = read_json_file(self.format_file)
        except Exception as exc:  # noqa: BLE001 - normalize to stable code
            raise errors.ArchiveError(
                errors.ARCHIVE_FORMAT_UNSUPPORTED,
                "archive_format.json could not be parsed",
                exit_code=1,
                detail={"cause": type(exc).__name__},
            ) from exc
        if not isinstance(data, dict):
            raise errors.ArchiveError(
                errors.ARCHIVE_FORMAT_UNSUPPORTED,
                "archive_format.json is not an object",
                exit_code=1,
            )
        version = data.get("archive_format_version")
        if version != ARCHIVE_FORMAT_VERSION:
            raise errors.ArchiveError(
                errors.ARCHIVE_FORMAT_UNSUPPORTED,
                f"unsupported archive_format_version: {version!r}",
                exit_code=1,
            )
        return data

    def write_format(self, *, created_at: str) -> dict:
        marker = {
            "archive_format_version": ARCHIVE_FORMAT_VERSION,
            "schema_version": SCHEMA_VERSION,
            "service_version": SERVICE_VERSION,
            "created_at": created_at,
            "evidence": "fixture_only",
            "note": (
                "Local archive of ChatGPT-visible content. All captured data is "
                "visible_dom_only unless stated otherwise; referenced-only assets "
                "are not backed up."
            ),
        }
        atomic_write_bytes(self.format_file, canonical_json_bytes(marker))
        return marker

    def require_initialized(self) -> dict:
        fmt = self.read_format()
        if not self.database_path.is_file():
            raise errors.ArchiveError(
                errors.ARCHIVE_NOT_INITIALIZED,
                "archive index database is missing",
                exit_code=1,
            )
        return fmt

    # --- path construction ------------------------------------------------------
    def inside(self, *parts: str, create_parents: bool = False) -> Path:
        """Join validated path components and verify the result stays in-root."""
        try:
            safe = [validate_segment(part) for part in parts]
        except PathValidationError as exc:
            raise errors.ArchiveError(
                errors.INVALID_REQUEST,
                "invalid archive path component",
                http_status=400,
                detail={"reason": exc.reason},
            ) from exc
        candidate = self.root.joinpath(*safe)
        if create_parents:
            ensure_parent(candidate)
        if not is_inside(self.root, candidate):
            raise errors.ArchiveError(
                errors.INVALID_REQUEST,
                "resolved path escapes the archive root",
                http_status=400,
            )
        return candidate

    def resolve_relative(self, relative_path: str) -> Path:
        """Resolve a stored relative archive path (from the index/raw manifest)."""
        if not isinstance(relative_path, str) or not relative_path:
            raise errors.ArchiveError(
                errors.INVALID_REQUEST, "stored relative path is empty", http_status=400
            )
        if "\\" in relative_path:
            relative_path = relative_path.replace("\\", "/")
        parts = relative_path.split("/")
        candidate = self.inside(*parts)
        return candidate

    def relative_to_root(self, path: Path) -> str:
        """Return a POSIX-style path relative to the archive root."""
        try:
            return path.resolve().relative_to(self.root).as_posix()
        except ValueError as exc:
            raise errors.ArchiveError(
                errors.INTERNAL_ERROR, "path is outside the archive root", exit_code=1
            ) from exc

    def describe(self) -> dict:
        return {
            "root": str(self.root),
            "archive_format_file": ARCHIVE_FORMAT_FILE,
            "events": "events/YYYY/MM/<event_id>.json",
            "snapshots": (
                "sources/snapshots/<source>/<scope_id>/<conversation_id>/"
                "<snapshot_id>.json"
            ),
            "blobs": "blobs/sha256/<ab>/<sha256>",
            "index": "index/archive.sqlite3",
            "views": "views/markdown/<scope_id>/<conversation_id>.md",
            "reports": "reports/",
            "state": "state/",
        }
