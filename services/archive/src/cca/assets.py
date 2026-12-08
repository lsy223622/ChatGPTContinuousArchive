"""AssetRef -> Blob state machine (contract §2.4, docs/04 §6).

States used in M1::

    asset_referenced event -> referenced_only
    POST /v1/assets (or cca asset-ingest) success -> verified_blob
    failed size/hash/empty upload -> failed (+ last_error_code), retryable

A reference is never reported as backed up without a verified blob.  Blobs are
content addressed and shared by hash; uploads stream to ``incoming/*.part``
while hashing and only reach ``blobs/sha256/...`` after all checks pass.
Verified upload bindings are also recorded in ``state/asset-bindings.json``
(derived operational state) so ``rebuild`` can restore them from the local
archive without re-uploading the bytes.

Large assets use resumable chunked upload sessions (``POST
/v1/assets/sessions``): each chunk is persisted under
``incoming/asset-sessions/<session_id>/`` and completion concatenates the
chunks streaming into a single ``.part`` while hashing it, then reuses the
same verified-upload path as a single-shot upload.  Sessions are operational
state only: they are never indexed in SQLite and are removed on completion or
abandonment.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import threading
import uuid
from dataclasses import dataclass

from . import SCHEMA_VERSION, errors
from .config import ArchiveRoot
from .ids import SHA256_RE
from .jsonio import canonical_json_bytes, read_json_file
from .models.envelope import utc_now_iso
from .paths import (
    atomic_write_bytes,
    long_path,
    remove_file_quietly,
)
from .storage.blobs import BlobUpload, BlobStore
from .storage.db import Database

MAX_BLOB_BYTES = 1024 * 1024 * 1024
#: Asset-layer ceiling, kept numerically in sync with
#: ``cca.api.security.ASSET_MAX_BYTES`` (a literal here avoids an import cycle
#: between the storage layer and the HTTP package).  The single-shot HTTP route
#: still passes its own 64 MiB ``ASSET_BODY_LIMIT`` explicitly.
ASSET_BINDINGS_SCHEMA_VERSION = 1

# --- chunked upload sessions ---------------------------------------------------
UPLOAD_SESSION_SCHEMA_VERSION = 1
UPLOAD_SESSIONS_DIR = "asset-sessions"
_SESSION_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_SESSION_READ_CHUNK = 1024 * 1024


@dataclass(frozen=True)
class AssetUploadResult:
    asset_ref_id: str
    status: str
    blob_sha256: str
    size_bytes: int
    duplicate_blob: bool
    verified_at: str

    def to_dict(self) -> dict:
        return {
            "asset_ref_id": self.asset_ref_id,
            "status": self.status,
            "blob_sha256": self.blob_sha256,
            "size_bytes": self.size_bytes,
            "duplicate_blob": self.duplicate_blob,
            "verified_at": self.verified_at,
        }


class AssetService:
    def __init__(self, root: ArchiveRoot, database: Database, blobs: BlobStore) -> None:
        self.root = root
        self.db = database
        self.blobs = blobs
        self._bindings_lock = threading.Lock()
        # Sessions are per-directory state; serialise chunk/complete/abandon for
        # the same session so concurrent extension retries cannot interleave.
        self._session_locks: dict[str, threading.Lock] = {}
        self._session_locks_lock = threading.Lock()

    # --- lookups ----------------------------------------------------------------
    def get_asset_ref(self, asset_ref_id: str, scope_id: str | None = None):
        """Look up an AssetRef, optionally constrained to the token's scope.

        HTTP uploads always pass ``scope_id`` so a paired client cannot write
        (or probe for) another local scope's attachment.  The CLI/rebuild path
        may omit it for the local operator view.
        """
        if scope_id is None:
            return self.db.query_one(
                "SELECT * FROM asset_refs WHERE id = ?", (asset_ref_id,)
            )
        return self.db.query_one(
            "SELECT * FROM asset_refs WHERE id = ? AND scope_id = ?",
            (asset_ref_id, scope_id),
        )

    # --- uploads ----------------------------------------------------------------
    def store_upload(
        self,
        *,
        asset_ref_id: str,
        chunks,
        scope_id: str | None = None,
        expected_sha256: str | None = None,
        content_type: str | None = None,
        max_bytes: int = MAX_BLOB_BYTES,
    ) -> AssetUploadResult:
        """Small-file / CLI path: stream the body, then run the verified commit."""
        reference = self.get_asset_ref(asset_ref_id, scope_id)
        if reference is None:
            # Return the same 404 as a nonexistent id: do not reveal that an id
            # exists in another scope.
            raise errors.ArchiveError(errors.UNKNOWN_ASSET_REF, http_status=404)
        try:
            upload = self.blobs.write_upload(chunks, max_bytes=max_bytes)
        except errors.ArchiveError as exc:
            if exc.code == errors.PAYLOAD_TOO_LARGE:
                self._mark_failed(asset_ref_id, exc.code, scope_id=scope_id)
            raise
        except OSError:
            self._mark_failed(asset_ref_id, errors.STORAGE_ERROR, scope_id=scope_id)
            raise errors.ArchiveError(errors.STORAGE_ERROR, http_status=500)
        return self._commit_upload(
            asset_ref_id=asset_ref_id,
            reference=reference,
            upload=upload,
            scope_id=scope_id,
            expected_sha256=expected_sha256,
            content_type=content_type,
        )

    def _commit_upload(
        self,
        *,
        asset_ref_id: str,
        reference,
        upload: BlobUpload,
        scope_id: str | None,
        expected_sha256: str | None,
        content_type: str | None,
    ) -> AssetUploadResult:
        """Size/hash checks, blob finalize and index update for a fully received upload.

        Shared by the single-shot path and by chunked session completion so both
        produce identical verified-blob state; no partially received upload can
        reach this method.
        """
        try:
            if upload.size_bytes == 0:
                raise errors.ArchiveError(errors.EMPTY_BODY, http_status=415)
            hint = reference["byte_size_hint"]
            if hint is not None and upload.size_bytes != hint:
                raise errors.ArchiveError(
                    errors.SIZE_MISMATCH, http_status=409
                )
            if expected_sha256 is not None:
                if expected_sha256 != upload.sha256:
                    raise errors.ArchiveError(
                        errors.SHA256_MISMATCH, http_status=409
                    )
            final = self.blobs.finalize(upload)
            verified_at = utc_now_iso()
            safe_content_type = None
            if isinstance(content_type, str) and content_type:
                safe_content_type = content_type.strip()[:200]
            with self.db.writer() as conn:
                # Re-check ownership inside the write transaction so a raced
                # deletion/mutation cannot turn this into a cross-scope write.
                if scope_id is not None:
                    owner = conn.execute(
                        "SELECT 1 FROM asset_refs WHERE id = ? AND scope_id = ?",
                        (asset_ref_id, scope_id),
                    ).fetchone()
                    if owner is None:
                        raise errors.ArchiveError(
                            errors.UNKNOWN_ASSET_REF, http_status=404
                        )
                existing = conn.execute(
                    "SELECT sha256 FROM blobs WHERE sha256 = ?", (final.sha256,)
                ).fetchone()
                if existing is None:
                    conn.execute(
                        "INSERT INTO blobs "
                        "(sha256, size_bytes, blob_path, mime_hint, verified_at, "
                        "first_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            final.sha256,
                            final.size_bytes,
                            final.relative_path,
                            safe_content_type,
                            verified_at,
                            verified_at,
                        ),
                    )
                else:
                    conn.execute(
                        "UPDATE blobs SET size_bytes = ?, blob_path = ?, "
                        "verified_at = COALESCE(verified_at, ?) WHERE sha256 = ?",
                        (
                            final.size_bytes,
                            final.relative_path,
                            verified_at,
                            final.sha256,
                        ),
                    )
                conn.execute(
                    "UPDATE asset_refs SET status = 'verified_blob', "
                    "blob_sha256 = ?, last_error_code = NULL, updated_at = ? "
                    "WHERE id = ?" + (" AND scope_id = ?" if scope_id is not None else ""),
                    (final.sha256, verified_at, asset_ref_id)
                    + ((scope_id,) if scope_id is not None else ()),
                )
            self._record_binding(
                asset_ref_id=asset_ref_id,
                blob_sha256=final.sha256,
                size_bytes=final.size_bytes,
                verified_at=verified_at,
            )
            if final.repaired:
                self._record_error(errors.BLOB_CORRUPT, {"phase": "blob_repaired"})
            return AssetUploadResult(
                asset_ref_id=asset_ref_id,
                status="verified_blob",
                blob_sha256=final.sha256,
                size_bytes=final.size_bytes,
                duplicate_blob=final.duplicate,
                verified_at=verified_at,
            )
        except errors.ArchiveError as exc:
            self.blobs.discard_upload(upload)
            if exc.code in (
                errors.EMPTY_BODY,
                errors.SIZE_MISMATCH,
                errors.SHA256_MISMATCH,
                errors.PAYLOAD_TOO_LARGE,
            ):
                self._mark_failed(asset_ref_id, exc.code, scope_id=scope_id)
            raise
        except OSError:
            self.blobs.discard_upload(upload)
            self._mark_failed(asset_ref_id, errors.STORAGE_ERROR, scope_id=scope_id)
            raise errors.ArchiveError(errors.STORAGE_ERROR, http_status=500)

    def store_file(
        self,
        *,
        asset_ref_id: str,
        file_path,
        scope_id: str | None = None,
        max_bytes: int = MAX_BLOB_BYTES,
    ) -> AssetUploadResult:
        def _chunks():
            with open(long_path(file_path), "rb") as handle:
                while True:
                    chunk = handle.read(1024 * 256)
                    if not chunk:
                        return
                    yield chunk

        return self.store_upload(
            asset_ref_id=asset_ref_id,
            scope_id=scope_id,
            chunks=_chunks(),
            max_bytes=max_bytes,
        )

    # --- chunked upload sessions ------------------------------------------------
    def _upload_session_dir(self, session_id: str):
        if not isinstance(session_id, str) or not _SESSION_ID_RE.match(session_id):
            # Treat malformed ids exactly like unknown sessions: no probing.
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
        # Validated 32-hex id, so a plain join cannot escape the archive root.
        return self.root.incoming_dir / UPLOAD_SESSIONS_DIR / session_id

    def _session_lock(self, session_id: str) -> threading.Lock:
        # Reject malformed ids before caching a lock for them.
        self._upload_session_dir(session_id)
        with self._session_locks_lock:
            lock = self._session_locks.get(session_id)
            if lock is None:
                lock = threading.Lock()
                self._session_locks[session_id] = lock
            return lock

    def _forget_session_lock(self, session_id: str) -> None:
        with self._session_locks_lock:
            self._session_locks.pop(session_id, None)

    def _read_session(self, session_id: str) -> tuple:
        session_dir = self._upload_session_dir(session_id)
        meta_path = session_dir / "meta.json"
        if not meta_path.is_file():
            self._forget_session_lock(session_id)
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
        try:
            meta = read_json_file(meta_path)
        except Exception:  # noqa: BLE001 - a corrupt session cannot be resumed
            self._forget_session_lock(session_id)
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
        if (
            not isinstance(meta, dict)
            or meta.get("schema_version") != UPLOAD_SESSION_SCHEMA_VERSION
            or meta.get("session_id") != session_id
        ):
            self._forget_session_lock(session_id)
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
        return session_dir, meta

    @staticmethod
    def _require_session_owner(
        meta: dict, *, scope_id: str | None, account_scope: str | None
    ) -> None:
        # Same 404 as an unknown session: a token must not be able to probe for
        # a session created by another scope (or account).
        if scope_id is not None and meta.get("scope_id") != scope_id:
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
        if account_scope is not None and meta.get("account_scope") != account_scope:
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)

    @staticmethod
    def _write_session_meta(session_dir, meta: dict) -> None:
        atomic_write_bytes(session_dir / "meta.json", canonical_json_bytes(meta))

    def _drop_session(self, session_id: str) -> None:
        session_dir = self._upload_session_dir(session_id)
        shutil.rmtree(long_path(session_dir), ignore_errors=True)
        self._forget_session_lock(session_id)

    def has_upload_session(self, session_id: str) -> bool:
        try:
            session_dir = self._upload_session_dir(session_id)
        except errors.ArchiveError:
            return False
        return (session_dir / "meta.json").is_file()

    def upload_session_meta(self, session_id: str) -> dict | None:
        """Return a session's stored metadata, or ``None`` when it is unknown."""
        try:
            _, meta = self._read_session(session_id)
        except errors.ArchiveError:
            return None
        return meta

    def create_upload_session(
        self,
        *,
        asset_ref_id: str,
        size_bytes: int,
        expected_sha256: str | None = None,
        mime_type: str | None = None,
        scope_id: str | None = None,
        account_scope: str | None = None,
    ) -> dict:
        """Open a resumable upload session for one asset reference."""
        # Limits live in the HTTP security module (single source of truth);
        # imported lazily to keep this storage-layer module import-cycle free.
        from .api.security import ASSET_MAX_BYTES, UPLOAD_CHUNK_BYTES

        if not isinstance(asset_ref_id, str) or not asset_ref_id or len(asset_ref_id) > 128:
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        if (
            not isinstance(size_bytes, int)
            or isinstance(size_bytes, bool)
            or size_bytes <= 0
        ):
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        if size_bytes > ASSET_MAX_BYTES:
            raise errors.ArchiveError(errors.PAYLOAD_TOO_LARGE, http_status=413)
        if expected_sha256 is not None:
            if not isinstance(expected_sha256, str) or not SHA256_RE.match(expected_sha256):
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        if mime_type is not None:
            if not isinstance(mime_type, str) or len(mime_type) > 200:
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
            mime_type = mime_type.strip()[:200] or None
        if self.get_asset_ref(asset_ref_id, scope_id) is None:
            raise errors.ArchiveError(errors.UNKNOWN_ASSET_REF, http_status=404)

        session_id = uuid.uuid4().hex
        now = utc_now_iso()
        meta = {
            "schema_version": UPLOAD_SESSION_SCHEMA_VERSION,
            "session_id": session_id,
            "asset_ref_id": asset_ref_id,
            "scope_id": scope_id,
            "account_scope": account_scope,
            "size_bytes": size_bytes,
            "expected_sha256": expected_sha256,
            "mime_type": mime_type,
            "chunk_size": UPLOAD_CHUNK_BYTES,
            "received_bytes": 0,
            "next_index": 0,
            "created_at": now,
            "updated_at": now,
        }
        with self._session_lock(session_id):
            session_dir = self._upload_session_dir(session_id)
            try:
                (session_dir / "chunks").mkdir(parents=True, exist_ok=True)
                self._write_session_meta(session_dir, meta)
            except OSError:
                shutil.rmtree(long_path(session_dir), ignore_errors=True)
                raise errors.ArchiveError(errors.STORAGE_ERROR, http_status=500)
        return {
            "schema_version": SCHEMA_VERSION,
            "session_id": session_id,
            "chunk_size": UPLOAD_CHUNK_BYTES,
            "max_bytes": ASSET_MAX_BYTES,
            "received_bytes": 0,
        }

    def append_upload_session_chunk(
        self,
        *,
        session_id: str,
        index: int,
        data: bytes,
        scope_id: str | None = None,
        account_scope: str | None = None,
    ) -> dict:
        """Persist one already-bounded chunk body for a session."""
        from .api.security import UPLOAD_CHUNK_BYTES

        if not isinstance(index, int) or isinstance(index, bool) or index < 0:
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        with self._session_lock(session_id):
            session_dir, meta = self._read_session(session_id)
            self._require_session_owner(meta, scope_id=scope_id, account_scope=account_scope)
            expected_index = int(meta.get("next_index") or 0)
            if index != expected_index:
                raise errors.ArchiveError(errors.CHUNK_OUT_OF_ORDER, http_status=409)
            if not data:
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
            if len(data) > UPLOAD_CHUNK_BYTES:
                raise errors.ArchiveError(errors.PAYLOAD_TOO_LARGE, http_status=413)
            size_bytes = int(meta.get("size_bytes") or 0)
            received = int(meta.get("received_bytes") or 0) + len(data)
            if received > size_bytes:
                raise errors.ArchiveError(errors.SIZE_MISMATCH, http_status=409)
            chunk_path = session_dir / "chunks" / f"{index:06d}.part"
            try:
                (session_dir / "chunks").mkdir(parents=True, exist_ok=True)
                with open(long_path(chunk_path), "wb") as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                meta["received_bytes"] = received
                meta["next_index"] = index + 1
                meta["updated_at"] = utc_now_iso()
                self._write_session_meta(session_dir, meta)
            except OSError:
                remove_file_quietly(chunk_path)
                raise errors.ArchiveError(errors.STORAGE_ERROR, http_status=500)
        return {
            "schema_version": SCHEMA_VERSION,
            "session_id": session_id,
            "received_bytes": received,
            "next_index": index + 1,
        }

    @staticmethod
    def _iter_chunk_files(paths):
        for path in paths:
            with open(long_path(path), "rb") as handle:
                while True:
                    block = handle.read(_SESSION_READ_CHUNK)
                    if not block:
                        break
                    yield block

    def complete_upload_session(
        self,
        *,
        session_id: str,
        scope_id: str | None = None,
        account_scope: str | None = None,
    ) -> AssetUploadResult:
        """Concatenate all chunks streaming, verify the blob and index it."""
        with self._session_lock(session_id):
            session_dir, meta = self._read_session(session_id)
            self._require_session_owner(meta, scope_id=scope_id, account_scope=account_scope)
            size_bytes = int(meta.get("size_bytes") or 0)
            received = int(meta.get("received_bytes") or 0)
            if received == 0:
                # No bytes arrived at all: the caller should send chunks first.
                raise errors.ArchiveError(errors.EMPTY_BODY, http_status=415)
            if received != size_bytes:
                raise errors.ArchiveError(errors.UPLOAD_INCOMPLETE, http_status=409)
            asset_ref_id = meta.get("asset_ref_id")
            if not isinstance(asset_ref_id, str) or not asset_ref_id:
                raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
            reference = self.get_asset_ref(asset_ref_id, meta.get("scope_id"))
            if reference is None:
                raise errors.ArchiveError(errors.UNKNOWN_ASSET_REF, http_status=404)
            chunk_paths = []
            for index in range(int(meta.get("next_index") or 0)):
                path = session_dir / "chunks" / f"{index:06d}.part"
                if not path.is_file():
                    raise errors.ArchiveError(errors.STORAGE_ERROR, http_status=500)
                chunk_paths.append(path)
            try:
                upload = self.blobs.write_upload(
                    self._iter_chunk_files(chunk_paths), max_bytes=size_bytes
                )
            except errors.ArchiveError as exc:
                if exc.code == errors.PAYLOAD_TOO_LARGE:
                    # Metadata and chunk bytes disagree: report a size mismatch.
                    raise errors.ArchiveError(errors.SIZE_MISMATCH, http_status=409)
                raise
            except OSError:
                raise errors.ArchiveError(errors.STORAGE_ERROR, http_status=500)
            if upload.size_bytes != size_bytes:
                # Keep the session so the client can retry (or DELETE it).
                self.blobs.discard_upload(upload)
                raise errors.ArchiveError(errors.SIZE_MISMATCH, http_status=409)
            result = self._commit_upload(
                asset_ref_id=asset_ref_id,
                reference=reference,
                upload=upload,
                scope_id=meta.get("scope_id"),
                expected_sha256=meta.get("expected_sha256"),
                content_type=meta.get("mime_type"),
            )
            self._drop_session(session_id)
            return result

    def abandon_upload_session(
        self,
        *,
        session_id: str,
        scope_id: str | None = None,
        account_scope: str | None = None,
    ) -> dict:
        with self._session_lock(session_id):
            _, meta = self._read_session(session_id)
            self._require_session_owner(meta, scope_id=scope_id, account_scope=account_scope)
            self._drop_session(session_id)
        return {"session_id": session_id, "abandoned": True}

    # --- failures ---------------------------------------------------------------
    def _mark_failed(
        self, asset_ref_id: str, error_code: str, *, scope_id: str | None = None
    ) -> None:
        try:
            with self.db.writer() as conn:
                conn.execute(
                    "UPDATE asset_refs SET status = 'failed', last_error_code = ?, "
                    "updated_at = ? WHERE id = ? AND status != 'verified_blob'"
                    + (" AND scope_id = ?" if scope_id is not None else ""),
                    (error_code, utc_now_iso(), asset_ref_id)
                    + ((scope_id,) if scope_id is not None else ()),
                )
                from .ingest.context import record_recent_error

                record_recent_error(
                    conn, component="asset", error_code=error_code
                )
        except errors.ArchiveError:
            pass

    def _record_error(self, code: str, detail: dict | None = None) -> None:
        try:
            with self.db.writer() as conn:
                from .ingest.context import record_recent_error

                record_recent_error(conn, component="asset", error_code=code, detail=detail)
        except Exception:  # noqa: BLE001
            pass

    # --- bindings ledger (derived operational state) ----------------------------
    def read_bindings(self) -> dict:
        path = self.root.asset_bindings_path
        try:
            data = read_json_file(path)
        except FileNotFoundError:
            return {}
        except ValueError:
            return {}
        if not isinstance(data, dict) or data.get("schema_version") != ASSET_BINDINGS_SCHEMA_VERSION:
            return {}
        bindings = data.get("bindings")
        return bindings if isinstance(bindings, dict) else {}

    def _record_binding(
        self, *, asset_ref_id: str, blob_sha256: str, size_bytes: int, verified_at: str
    ) -> None:
        with self._bindings_lock:
            try:
                bindings = self.read_bindings()
                bindings[asset_ref_id] = {
                    "blob_sha256": blob_sha256,
                    "size_bytes": size_bytes,
                    "verified_at": verified_at,
                }
                payload = {
                    "schema_version": ASSET_BINDINGS_SCHEMA_VERSION,
                    "bindings": bindings,
                    "updated_at": utc_now_iso(),
                }
                atomic_write_bytes(
                    self.root.asset_bindings_path, canonical_json_bytes(payload)
                )
            except OSError:
                # The binding ledger is a rebuild convenience; a failed read/write
                # must not fake, wipe, or undo an already committed verified state.
                pass

    def apply_bindings_after_rebuild(self, database: Database) -> int:
        """Restore verified asset states from the local bindings ledger."""
        restored = 0
        bindings = self.read_bindings()
        if not bindings:
            return 0
        with database.writer() as conn:
            for asset_ref_id, binding in sorted(bindings.items()):
                if not isinstance(binding, dict):
                    continue
                digest = binding.get("blob_sha256")
                size = binding.get("size_bytes")
                verified_at = binding.get("verified_at") or utc_now_iso()
                if not isinstance(digest, str) or not isinstance(size, int):
                    continue
                if not self.blobs.blob_file_exists(digest):
                    continue
                ref = conn.execute(
                    "SELECT id FROM asset_refs WHERE id = ?", (asset_ref_id,)
                ).fetchone()
                if ref is None:
                    continue
                existing = conn.execute(
                    "SELECT sha256 FROM blobs WHERE sha256 = ?", (digest,)
                ).fetchone()
                if existing is None:
                    conn.execute(
                        "INSERT INTO blobs (sha256, size_bytes, blob_path, mime_hint, "
                        "verified_at, first_seen_at) VALUES (?, ?, ?, NULL, ?, ?)",
                        (
                            digest,
                            size,
                            self.blobs.relative_for(digest),
                            verified_at,
                            verified_at,
                        ),
                    )
                conn.execute(
                    "UPDATE asset_refs SET status = 'verified_blob', blob_sha256 = ?, "
                    "last_error_code = NULL, updated_at = ? WHERE id = ?",
                    (digest, verified_at, asset_ref_id),
                )
                restored += 1
        return restored


def register_existing_blob_files(
    root: ArchiveRoot, database: Database, blobs: BlobStore
) -> int:
    """Index blob files that exist on disk but not in a rebuilt index."""
    registered = 0
    for digest, relative, absolute in blobs.iter_blob_entries():
        size = absolute.stat().st_size
        with database.writer() as conn:
            row = conn.execute(
                "SELECT sha256 FROM blobs WHERE sha256 = ?", (digest,)
            ).fetchone()
            if row is None:
                conn.execute(
                    "INSERT INTO blobs (sha256, size_bytes, blob_path, mime_hint, "
                    "verified_at, first_seen_at) VALUES (?, ?, ?, NULL, NULL, ?)",
                    (digest, size, relative, utc_now_iso()),
                )
                registered += 1
    return registered
