"""ChatGPT Continuous Archive (CCA) local archive service, M1.

Stdlib-only implementation of the CCA local archive service.
The package intentionally has no third-party runtime dependencies so it can
run in the offline sandbox (no FastAPI/Pydantic/uv available).  The HTTP
surface is implemented directly on ``http.server`` and mirrors the contract.

Evidence level: everything this package verifies is ``fixture_passed`` only.
No real ChatGPT DOM, network API or account is required or claimed.
"""

SERVICE_VERSION = "0.1.0"
SCHEMA_VERSION = 1
ARCHIVE_FORMAT_VERSION = 1

#: Name of the archive format marker file at the archive root.
ARCHIVE_FORMAT_FILE = "archive_format.json"

__all__ = [
    "SERVICE_VERSION",
    "SCHEMA_VERSION",
    "ARCHIVE_FORMAT_VERSION",
    "ARCHIVE_FORMAT_FILE",
]
