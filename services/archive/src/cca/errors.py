"""Stable error codes and the exception type used across the archive service.

Every failure surfaced to a client (HTTP or CLI) carries one of the codes
below.  Messages are intentionally generic: they must never contain chat text,
titles, filenames, tokens or URLs (docs/08 §4).
"""

from __future__ import annotations


class ArchiveError(Exception):
    """Base error with a stable machine-readable code.

    ``http_status`` is used by the HTTP layer; ``exit_code`` by the CLI.
    ``detail`` is a small dict of *structural* metadata (ids, paths, counts)
    and is never rendered into client-visible messages.
    """

    def __init__(
        self,
        code: str,
        message: str = "",
        *,
        http_status: int = 500,
        exit_code: int = 1,
        detail: dict | None = None,
    ) -> None:
        self.code = code
        self.message = message or DEFAULT_MESSAGES.get(code, "request failed")
        self.http_status = http_status
        self.exit_code = exit_code
        self.detail = detail or {}
        self.headers: dict[str, str] = {}
        super().__init__(f"{code}: {self.message}")

    def to_http_payload(self) -> dict:
        return {"error": {"code": self.code, "message": self.message}}


DEFAULT_MESSAGES: dict[str, str] = {
    # request / envelope validation
    "invalid_request": "the request is malformed",
    "invalid_json": "the request body is not valid JSON",
    "invalid_batch": "the event batch is malformed",
    "invalid_event_id": "event_id is missing or invalid",
    "invalid_schema_version": "unsupported schema_version",
    "invalid_observed_at": "observed_at is not a timestamp with timezone",
    "invalid_source": "event source is invalid",
    "invalid_event_type": "event_type is invalid",
    "invalid_account_scope": "account_scope is invalid",
    "invalid_conversation_ref": "conversation_ref is invalid",
    "invalid_message_ref": "message_ref is invalid",
    "invalid_payload": "event payload does not match its event_type",
    "invalid_provenance": "provenance must be an object when present",
    "conversation_key_mismatch": "payload.conversation_key must equal conversation_ref",
    "message_key_mismatch": "payload.message_key must equal message_ref",
    "asset_status_not_allowed": "asset_referenced may only declare referenced_only",
    "scope_mismatch": "event account_scope does not match the paired scope",
    "event_id_conflict": "event_id already exists with different content",
    # security
    "host_rejected": "request host is not allowed",
    "origin_rejected": "request origin is not allowed",
    "unauthorized": "authentication is required",
    # pairing
    "invalid_pairing_code": "pairing code is invalid",
    "pairing_code_used": "pairing code was already used",
    "pairing_code_active": "a pairing code is already pending",
    "pairing_code_missing": "no pairing code has been issued",
    "too_many_attempts": "too many failed pairing attempts",
    # storage / assets
    "storage_busy": "storage is busy, retry later",
    "storage_error": "storage operation failed",
    "raw_write_failed": "could not persist the raw event",
    "injected_fault": "injected test fault",
    "unknown_asset_ref": "asset reference is not known",
    "size_mismatch": "uploaded size does not match the declared size",
    "sha256_mismatch": "uploaded content hash does not match the expected hash",
    "empty_body": "upload body is empty",
    "payload_too_large": "request body is too large",
    # chunked upload sessions
    "unknown_upload_session": "upload session is not known",
    "chunk_out_of_order": "chunk index is not the next expected index",
    "upload_incomplete": "upload session is not complete yet",
    # routing
    "not_found": "resource not found",
    "method_not_allowed": "method not allowed",
    "internal_error": "internal error",
    # verification / rebuild
    "archive_not_initialized": "archive root is not initialized",
    "archive_format_unsupported": "archive format version is not supported",
    "db_integrity_failed": "sqlite integrity check failed",
    "db_unavailable": "sqlite index is unavailable; database checks skipped",
    "raw_hash_mismatch": "raw event hash does not match the index",
    "raw_missing": "indexed raw event file is missing",
    "raw_unreadable": "raw event file could not be read or parsed",
    "event_id_conflict_detected": "two raw files claim the same event_id",
    "snapshot_manifest_mismatch": "snapshot manifest hash does not match the index",
    "snapshot_manifest_missing": "indexed snapshot manifest is missing",
    "blob_missing": "indexed blob file is missing",
    "blob_corrupt": "blob content does not match its sha256",
    "blob_size_mismatch": "blob size does not match the index",
    "blob_unindexed": "blob file is not present in the index",
    "blob_repaired": "corrupt blob file was replaced with verified content",
    "asset_ref_inconsistent": "asset reference state is inconsistent",
    "raw_not_indexed": "raw event file is not present in the index",
    "orphan_snapshot": "snapshot manifest is not present in the index",
    "incoming_temp_present": "temporary upload files remain in incoming/",
    "raw_path_mismatch": "raw event path does not match its observed_at month",
    "raw_unexpected_file": "unexpected file inside the raw events tree",
    "blob_path_mismatch": "blob index path does not match its content address",
    "unknown_event_types_present": "raw events with unknown event_type exist",
    "references_not_backed_up": "asset references without verified bytes exist",
    "duplicate_raw_file": "multiple raw files claim the same event_id",
    "output_exists": "output path already exists",
    "unknown_conversation": "conversation not found",
    "file_not_found": "input file not found",
    "invalid_file": "input file is invalid",
    "nothing_to_rebuild": "no raw events found to rebuild from",
}


# --- error code constants (stable identifiers) ---------------------------------
INVALID_REQUEST = "invalid_request"
INVALID_JSON = "invalid_json"
INVALID_BATCH = "invalid_batch"
INVALID_EVENT_ID = "invalid_event_id"
INVALID_SCHEMA_VERSION = "invalid_schema_version"
INVALID_OBSERVED_AT = "invalid_observed_at"
INVALID_SOURCE = "invalid_source"
INVALID_EVENT_TYPE = "invalid_event_type"
INVALID_ACCOUNT_SCOPE = "invalid_account_scope"
INVALID_CONVERSATION_REF = "invalid_conversation_ref"
INVALID_MESSAGE_REF = "invalid_message_ref"
INVALID_PAYLOAD = "invalid_payload"
INVALID_PROVENANCE = "invalid_provenance"
CONVERSATION_KEY_MISMATCH = "conversation_key_mismatch"
MESSAGE_KEY_MISMATCH = "message_key_mismatch"
ASSET_STATUS_NOT_ALLOWED = "asset_status_not_allowed"
SCOPE_MISMATCH = "scope_mismatch"
EVENT_ID_CONFLICT = "event_id_conflict"

HOST_REJECTED = "host_rejected"
ORIGIN_REJECTED = "origin_rejected"
UNAUTHORIZED = "unauthorized"

INVALID_PAIRING_CODE = "invalid_pairing_code"
PAIRING_CODE_USED = "pairing_code_used"
PAIRING_CODE_ACTIVE = "pairing_code_active"
PAIRING_CODE_MISSING = "pairing_code_missing"
TOO_MANY_ATTEMPTS = "too_many_attempts"

STORAGE_BUSY = "storage_busy"
STORAGE_ERROR = "storage_error"
RAW_WRITE_FAILED = "raw_write_failed"
INJECTED_FAULT = "injected_fault"
UNKNOWN_ASSET_REF = "unknown_asset_ref"
SIZE_MISMATCH = "size_mismatch"
SHA256_MISMATCH = "sha256_mismatch"
EMPTY_BODY = "empty_body"
PAYLOAD_TOO_LARGE = "payload_too_large"
UNKNOWN_UPLOAD_SESSION = "unknown_upload_session"
CHUNK_OUT_OF_ORDER = "chunk_out_of_order"
UPLOAD_INCOMPLETE = "upload_incomplete"

NOT_FOUND = "not_found"
METHOD_NOT_ALLOWED = "method_not_allowed"
INTERNAL_ERROR = "internal_error"

ARCHIVE_NOT_INITIALIZED = "archive_not_initialized"
ARCHIVE_FORMAT_UNSUPPORTED = "archive_format_unsupported"
DB_INTEGRITY_FAILED = "db_integrity_failed"
DB_UNAVAILABLE = "db_unavailable"
RAW_HASH_MISMATCH = "raw_hash_mismatch"
RAW_MISSING = "raw_missing"
RAW_UNREADABLE = "raw_unreadable"
EVENT_ID_CONFLICT_DETECTED = "event_id_conflict_detected"
SNAPSHOT_MANIFEST_MISMATCH = "snapshot_manifest_mismatch"
SNAPSHOT_MANIFEST_MISSING = "snapshot_manifest_missing"
BLOB_MISSING = "blob_missing"
BLOB_CORRUPT = "blob_corrupt"
BLOB_SIZE_MISMATCH = "blob_size_mismatch"
BLOB_UNINDEXED = "blob_unindexed"
ASSET_REF_INCONSISTENT = "asset_ref_inconsistent"
RAW_NOT_INDEXED = "raw_not_indexed"
ORPHAN_SNAPSHOT = "orphan_snapshot"
INCOMING_TEMP_PRESENT = "incoming_temp_present"
RAW_PATH_MISMATCH = "raw_path_mismatch"
RAW_UNEXPECTED_FILE = "raw_unexpected_file"
BLOB_PATH_MISMATCH = "blob_path_mismatch"
UNKNOWN_EVENT_TYPES_PRESENT = "unknown_event_types_present"
REFERENCES_NOT_BACKED_UP = "references_not_backed_up"
DUPLICATE_RAW_FILE = "duplicate_raw_file"
OUTPUT_EXISTS = "output_exists"
UNKNOWN_CONVERSATION = "unknown_conversation"
FILE_NOT_FOUND = "file_not_found"
INVALID_FILE = "invalid_file"
NOTHING_TO_REBUILD = "nothing_to_rebuild"


def is_valid_error_code(code: object) -> bool:
    return isinstance(code, str) and code in DEFAULT_MESSAGES
