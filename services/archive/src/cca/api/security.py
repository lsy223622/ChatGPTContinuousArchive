"""HTTP request security helpers (M1 contract §2.0).

* ``Host`` must be exactly ``127.0.0.1:<bound port>`` (DNS-rebinding guard);
* an ``Origin`` header, when present, must be ``chrome-extension://<id>``;
  requests without ``Origin`` (local CLI, tests) are allowed;
* bearer tokens are required on everything except ``/v1/health`` and
  ``/v1/pair``;
* body limits: 2 MiB for JSON batches; the single-shot ``POST /v1/assets``
  small-file path stays at 64 MiB; chunked upload sessions accept one chunk
  body of at most 32 MiB and a total asset size of at most 1 GiB.

No wildcard CORS and no trust in custom headers.
"""

from __future__ import annotations

import re

from .. import errors

ORIGIN_RE = re.compile(r"^chrome-extension://[a-p]{32}$")

EVENTS_BODY_LIMIT = 2 * 1024 * 1024
JSON_BODY_LIMIT = 2 * 1024 * 1024
#: Single-shot ``POST /v1/assets`` bound: the small-file convenience path.
ASSET_BODY_LIMIT = 64 * 1024 * 1024
#: Largest asset the archive will accept, across all chunks.
ASSET_MAX_BYTES = 1024 * 1024 * 1024
#: Largest single chunk body accepted by an upload session.
UPLOAD_CHUNK_BYTES = 32 * 1024 * 1024


def validate_host(host_header: object, port: int) -> None:
    expected = f"127.0.0.1:{port}"
    if not isinstance(host_header, str) or host_header.strip() != expected:
        raise errors.ArchiveError(errors.HOST_REJECTED, http_status=403)


def validate_origin(origin: object) -> str | None:
    """Return the validated extension origin, or None when absent."""
    if origin is None:
        return None
    if not isinstance(origin, str) or not ORIGIN_RE.match(origin.strip()):
        raise errors.ArchiveError(errors.ORIGIN_REJECTED, http_status=403)
    return origin.strip()


def extract_bearer(authorization: object) -> str | None:
    if not isinstance(authorization, str):
        return None
    parts = authorization.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


def cors_headers(origin: str | None) -> dict[str, str]:
    if not origin:
        return {}
    return {
        "Access-Control-Allow-Origin": origin,
        "Vary": "Origin",
    }


def preflight_headers(origin: str) -> dict[str, str]:
    headers = {
        "Access-Control-Allow-Origin": origin,
        "Vary": "Origin",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": (
            "Authorization, Content-Type, X-CCA-Expected-SHA256"
        ),
        "Access-Control-Max-Age": "600",
    }
    return headers
