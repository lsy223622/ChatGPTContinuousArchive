"""Path-safety helpers.

Everything that is written into an archive root goes through these helpers:

* every user- or client-supplied path component is validated before use;
* the final absolute path is verified to stay inside the archive root
  (defence in depth against traversal, including on case-insensitive
  Windows filesystems);
* long paths are converted to the Windows ``\\\\?\\`` extended form;
* atomic writes use a same-directory temporary file + flush + fsync +
  :func:`os.replace` so a crash never exposes a half-written archive object.
"""

from __future__ import annotations

import errno
import os
import re
import uuid
from pathlib import Path

#: Reserved device names on Windows (case-insensitive, with or without ext).
_WINDOWS_RESERVED = frozenset(
    {
        "con", "prn", "aux", "nul",
        "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
        "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    }
)

_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")
_SEPARATOR_CHARS = re.compile(r"[\\/]")


class PathValidationError(ValueError):
    """Raised when a path component cannot be used safely."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def validate_segment(segment: str, *, max_length: int = 200) -> str:
    """Validate a single path component and return it unchanged.

    Rejects absolute paths, separators, dot-only segments, control characters,
    trailing dots/spaces (Windows normalizes those away) and reserved device
    names.  Our own generated identifiers are lowercase UUIDs or SHA-256 hashes
    so this is defence in depth for values that originate from clients.
    """
    if not isinstance(segment, str) or not segment:
        raise PathValidationError("empty path segment")
    if len(segment) > max_length:
        raise PathValidationError("path segment is too long")
    if segment in (".", ".."):
        raise PathValidationError("dot path segment")
    if _SEPARATOR_CHARS.search(segment):
        raise PathValidationError("path separator in segment")
    if any(ch in ':<>"|?*' for ch in segment):
        raise PathValidationError("illegal filename character in segment")
    if _CONTROL_CHARS.search(segment):
        raise PathValidationError("control character in segment")
    if segment[-1] in (" ", "."):
        raise PathValidationError("trailing dot or space in segment")
    stem = segment.split(".", 1)[0].lower()
    if stem in _WINDOWS_RESERVED:
        raise PathValidationError("reserved windows device name")
    return segment


def is_inside(root: Path, candidate: Path) -> bool:
    """Return True when ``candidate`` resolves to a path inside ``root``."""
    try:
        resolved_root = Path(os.path.realpath(root))
        resolved_candidate = Path(os.path.realpath(candidate))
    except OSError:
        return False
    try:
        return os.path.commonpath([str(resolved_root), str(resolved_candidate)]) == str(
            resolved_root
        )
    except ValueError:  # different drives on Windows
        return False


def long_path(path: Path | str) -> str:
    """Return an OS path string that supports very long Windows paths."""
    text = os.fspath(path)
    if os.name != "nt":
        return text
    absolute = os.path.abspath(text)
    if absolute.startswith("\\\\?\\"):
        return absolute
    if absolute.startswith("\\\\"):
        return "\\\\?\\UNC\\" + absolute[2:]
    return "\\\\?\\" + absolute


def ensure_parent(path: Path) -> None:
    Path(long_path(path.parent)).mkdir(parents=True, exist_ok=True)


def fsync_dir(path: Path) -> None:
    """Best-effort directory fsync (not supported on Windows)."""
    if os.name == "nt":
        return
    try:
        fd = os.open(os.fspath(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _temp_path(final_path: Path, tmp_dir: Path | None) -> Path:
    directory = final_path.parent if tmp_dir is None else tmp_dir
    ensure_parent(final_path)
    Path(long_path(directory)).mkdir(parents=True, exist_ok=True)
    return directory / f".{final_path.name}.{uuid.uuid4().hex}.tmp"


def atomic_write_bytes(
    final_path: Path,
    data: bytes,
    *,
    tmp_dir: Path | None = None,
) -> None:
    """Write ``data`` atomically: temp file, flush, fsync, ``os.replace``.

    ``tmp_dir`` may point to ``incoming/`` (same archive volume) per the M1
    contract for raw events; by default the temporary file lives next to the
    destination.
    """
    tmp_path = _temp_path(final_path, tmp_dir)
    try:
        with open(long_path(tmp_path), "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(long_path(tmp_path), long_path(final_path))
        fsync_dir(final_path.parent)
    except OSError as exc:
        try:
            os.unlink(long_path(tmp_path))
        except OSError:
            pass
        raise exc


def read_file_bytes(path: Path) -> bytes:
    with open(long_path(path), "rb") as handle:
        return handle.read()


def write_text_file(path: Path, text: str) -> None:
    atomic_write_bytes(path, text.encode("utf-8"))


def remove_file_quietly(path: Path) -> None:
    try:
        os.unlink(long_path(path))
    except OSError as exc:
        if exc.errno not in (errno.ENOENT, getattr(errno, "ESRCH", -1)):
            raise
