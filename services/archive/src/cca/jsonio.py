"""Strict JSON helpers.

Raw archive objects (events, snapshot manifests, reports) are serialized as
canonical UTF-8 JSON: sorted keys, compact separators, no NaN/Infinity.  That
makes the SHA-256 of a raw object reproducible by ``rebuild`` and by retries of
the same event, and makes "same event_id, different bytes" detectable.

Parsing uses :func:`json.loads` but rejects the non-standard ``NaN`` /
``Infinity`` constants, which Python accepts by default.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

from . import errors
from .paths import read_file_bytes


class JsonError(ValueError):
    """Raised when JSON is malformed or contains non-finite numbers."""


def canonical_json_bytes(value: object) -> bytes:
    """Serialize a JSON-compatible object deterministically to UTF-8 bytes."""
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def pretty_json_bytes(value: object) -> bytes:
    """Human-readable deterministic JSON used for derived reports/views."""
    return (
        json.dumps(
            value,
            ensure_ascii=False,
            sort_keys=True,
            indent=2,
            allow_nan=False,
        )
        + "\n"
    ).encode("utf-8")


def _reject_constant(value: str) -> None:
    raise JsonError(f"non-finite number {value!r} is not allowed")


def loads_strict(data: bytes | str) -> object:
    """Parse JSON, rejecting NaN/Infinity and duplicate handling surprises."""
    try:
        return json.loads(data, parse_constant=_reject_constant)
    except JsonError:
        raise
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as exc:
        raise JsonError(str(exc)) from exc


def read_json_file(path: Path) -> object:
    try:
        raw = read_file_bytes(path)
    except OSError as exc:
        raise JsonError(str(exc)) from exc
    return loads_strict(raw)


def is_finite_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and (
        not isinstance(value, float) or math.isfinite(value)
    )


def require_json_object(data: bytes | str, *, code: str = errors.INVALID_JSON) -> dict:
    try:
        parsed = loads_strict(data)
    except JsonError:
        raise errors.ArchiveError(code, http_status=400)
    if not isinstance(parsed, dict):
        raise errors.ArchiveError(code, http_status=400)
    return parsed
