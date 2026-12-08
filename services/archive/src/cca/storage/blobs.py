"""Content-addressed blob store: ``blobs/sha256/<ab>/<sha256>``.

Only fully verified bytes ever land in the blob tree:

* uploads stream into ``incoming/*.part`` while hashing;
* size / expected-hash checks happen *before* ``os.replace`` into the blob path;
* an existing blob file is re-verified (size + hash) instead of trusted by
  path existence alone (docs/03 §6);
* a corrupted existing blob is repaired from the newly verified upload rather
  than silently accepted (the mismatch is reported by ``verify``).
"""

from __future__ import annotations

import hashlib
import os
import uuid
from dataclasses import dataclass
from pathlib import Path

from .. import errors
from ..config import ArchiveRoot
from ..ids import SHA256_RE
from ..paths import (
    ensure_parent,
    fsync_dir,
    long_path,
    read_file_bytes,
    remove_file_quietly,
)

DEFAULT_MAX_BLOB_BYTES = 8 * 1024 * 1024
_VERIFY_CHUNK = 1024 * 1024


@dataclass(frozen=True)
class BlobUpload:
    part_path: Path
    sha256: str
    size_bytes: int


@dataclass(frozen=True)
class BlobFinalizeResult:
    relative_path: str
    absolute_path: Path
    sha256: str
    size_bytes: int
    duplicate: bool
    repaired: bool


@dataclass(frozen=True)
class BlobVerification:
    sha256: str
    ok: bool
    size_bytes: int
    actual_sha256: str | None


class BlobStore:
    def __init__(self, root: ArchiveRoot) -> None:
        self.root = root

    # --- paths ------------------------------------------------------------------
    def relative_for(self, digest: str) -> str:
        if not isinstance(digest, str) or not SHA256_RE.match(digest):
            raise errors.ArchiveError(errors.INVALID_REQUEST, "invalid sha256", http_status=400)
        return f"blobs/sha256/{digest[:2]}/{digest}"

    def path_for(self, digest: str) -> Path:
        return self.root.resolve_relative(self.relative_for(digest))

    def blob_file_exists(self, digest: str) -> bool:
        try:
            return self.path_for(digest).is_file()
        except errors.ArchiveError:
            return False

    # --- upload -----------------------------------------------------------------
    def write_upload(self, chunks, *, max_bytes: int = DEFAULT_MAX_BLOB_BYTES) -> BlobUpload:
        """Stream ``chunks`` into a temporary ``.part`` file while hashing."""
        self.root.incoming_dir.mkdir(parents=True, exist_ok=True)
        part = self.root.incoming_dir / f"asset-{uuid.uuid4().hex}.part"
        hasher = hashlib.sha256()
        size = 0
        try:
            with open(long_path(part), "wb") as handle:
                for chunk in chunks:
                    if not chunk:
                        continue
                    size += len(chunk)
                    if size > max_bytes:
                        raise errors.ArchiveError(
                            errors.PAYLOAD_TOO_LARGE,
                            "upload exceeds the maximum blob size",
                            http_status=413,
                        )
                    hasher.update(chunk)
                    handle.write(chunk)
                handle.flush()
                os.fsync(handle.fileno())
        except BaseException:
            remove_file_quietly(part)
            raise
        return BlobUpload(part_path=part, sha256=hasher.hexdigest(), size_bytes=size)

    def discard_upload(self, upload: BlobUpload) -> None:
        remove_file_quietly(upload.part_path)

    def finalize(self, upload: BlobUpload) -> BlobFinalizeResult:
        """Move a verified ``.part`` file into the content-addressed tree."""
        target = self.path_for(upload.sha256)
        duplicate = False
        repaired = False
        if target.is_file():
            verification = self.verify(upload.sha256)
            if verification.ok and verification.size_bytes == upload.size_bytes:
                self.discard_upload(upload)
                duplicate = True
                return BlobFinalizeResult(
                    relative_path=self.relative_for(upload.sha256),
                    absolute_path=target,
                    sha256=upload.sha256,
                    size_bytes=upload.size_bytes,
                    duplicate=True,
                    repaired=False,
                )
            # Existing file does not match its content address: replace it with
            # the freshly verified bytes instead of trusting the path.
            repaired = True
        ensure_parent(target)
        try:
            os.replace(long_path(upload.part_path), long_path(target))
        except OSError as exc:
            self.discard_upload(upload)
            raise errors.ArchiveError(
                errors.STORAGE_ERROR,
                "could not finalize blob",
                http_status=500,
                detail={"cause": type(exc).__name__},
            ) from exc
        fsync_dir(target.parent)
        return BlobFinalizeResult(
            relative_path=self.relative_for(upload.sha256),
            absolute_path=target,
            sha256=upload.sha256,
            size_bytes=upload.size_bytes,
            duplicate=duplicate,
            repaired=repaired,
        )

    # --- verification -----------------------------------------------------------
    def verify(self, digest: str) -> BlobVerification:
        """Re-hash an existing blob file in bounded chunks (never loads it whole)."""
        path = self.path_for(digest)
        if not path.is_file():
            return BlobVerification(digest, False, 0, None)
        hasher = hashlib.sha256()
        size = 0
        try:
            with open(long_path(path), "rb") as handle:
                while True:
                    block = handle.read(_VERIFY_CHUNK)
                    if not block:
                        break
                    size += len(block)
                    hasher.update(block)
        except OSError:
            return BlobVerification(digest, False, 0, None)
        actual = hasher.hexdigest()
        return BlobVerification(
            sha256=digest,
            ok=(actual == digest),
            size_bytes=size,
            actual_sha256=actual,
        )

    def read_blob(self, digest: str) -> bytes:
        path = self.path_for(digest)
        if not path.is_file():
            raise errors.ArchiveError(errors.BLOB_MISSING, "blob file is missing")
        return read_file_bytes(path)

    # --- enumeration ------------------------------------------------------------
    def iter_blob_files(self):
        """Yield ``(relative_path, absolute_path)`` for every blob file."""
        root = self.root.blobs_dir
        if not root.is_dir():
            return
        for prefix_dir in sorted(root.iterdir(), key=lambda entry: entry.name):
            if not prefix_dir.is_dir():
                continue
            for file in sorted(prefix_dir.iterdir(), key=lambda entry: entry.name):
                if not file.is_file():
                    continue
                yield self.root.relative_to_root(file), file

    def iter_blob_entries(self):
        """Yield ``(sha256, relative_path, absolute_path)`` for valid-named blobs."""
        for relative, absolute in self.iter_blob_files():
            name = absolute.name
            if SHA256_RE.match(name) and name[:2] == absolute.parent.name:
                yield name, relative, absolute

    def iter_incoming_temp_files(self) -> list[Path]:
        incoming = self.root.incoming_dir
        if not incoming.is_dir():
            return []
        return [
            entry
            for entry in sorted(incoming.iterdir(), key=lambda item: item.name)
            if entry.is_file() and entry.name.endswith((".tmp", ".part"))
        ]
