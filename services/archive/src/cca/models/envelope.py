"""Event envelope parsing and validation (M1 contract §1).

The validation here is deliberately split into two classes of problems:

* **hard errors** -> the event is ``invalid`` and is *not* persisted (the
  extension moves it to its quarantine/rejected queue).  Examples: wrong JSON
  types, missing required fields, bad ``event_id``, unparseable timestamp,
  ``conversation_key``/``message_key`` mismatch, a non-``referenced_only``
  asset status.
* **warnings** -> the event is still persisted raw (unknown fields and unknown
  event types must never be dropped) and the warning codes are returned to the
  client.  Examples: ``unknown_event_type``, ``unknown_envelope_fields``,
  unrecognized enum values that are normalized to ``unknown``.

The raw envelope dict is always preserved verbatim (unknown keys included);
only a *derived normalized* payload is used for the canonical index.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timezone

from .. import errors
from ..ids import (
    ACCOUNT_SCOPE_RE,
    EVENT_ID_RE,
    SOURCE_KEY_RE,
    TYPE_NAME_RE,
    KNOWN_EVENT_TYPES,
    KNOWN_SOURCES,
)

SCHEMA_VERSION = 1

MAX_CONVERSATION_REF = 512
MAX_MESSAGE_KEY = 512
MAX_TITLE = 4096
MAX_TEXT = 1_000_000
MAX_DISPLAY_NAME = 512

KNOWN_ENVELOPE_FIELDS = frozenset(
    {
        "schema_version",
        "event_id",
        "source",
        "account_scope",
        "event_type",
        "observed_at",
        "conversation_ref",
        "message_ref",
        "source_revision",
        "payload",
        "provenance",
    }
)

PAYLOAD_FIELDS = {
    "conversation_observed": frozenset(
        {
            "conversation_key",
            "stable",
            "title",
            "aliases",
            "promotion_evidence",
            "completeness",
            "visible_message_refs",
            "disappeared_message_refs",
            "warnings",
        }
    ),
    "message_observed": frozenset(
        {
            "message_key",
            "role",
            "text",
            "content_kind",
            "stream_state",
            "parent_key",
            "sequence",
            "completeness",
            "structure",
            "citation_sources",
            "provider_created_at",
            "provider_updated_at",
            "warnings",
        }
    ),
    "asset_referenced": frozenset(
        {
            "asset_key",
            "provider_file_id",
            "message_key",
            "display_name",
            "suggested_filename",
            "mime_hint",
            "byte_size_hint",
            "status",
            "origin_kind",
            "completeness",
            "warnings",
        }
    ),
}

ROLES = frozenset({"user", "assistant", "system", "unknown"})
CONTENT_KINDS = frozenset({"text", "markdown", "unknown"})
STREAM_STATES = frozenset({"streaming", "settled", "unknown"})

#: Warning codes returned per event in ``POST /v1/events`` results.
WARN_UNKNOWN_EVENT_TYPE = "unknown_event_type"
WARN_UNKNOWN_ENVELOPE_FIELDS = "unknown_envelope_fields"
WARN_UNKNOWN_PAYLOAD_FIELDS = "unknown_payload_fields"
WARN_UNKNOWN_SOURCE = "unknown_source"
WARN_UNRECOGNIZED_ENUM = "unrecognized_enum_value"
WARN_MISSING_COMPLETENESS = "missing_completeness"
WARN_VISIBLE_DOM_ONLY = "visible_dom_only"
WARN_EMPTY_PARENT_NORMALIZED = "empty_parent_key_normalized"


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _has_control_chars(value: str) -> bool:
    return bool(re.search(r"[\x00-\x1f\x7f]", value))


def parse_observed_at(value: object) -> datetime | None:
    """Parse an ISO-8601 timestamp that must carry a timezone."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > 64:
        return None
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    utc = parsed.astimezone(timezone.utc)
    # Normalize to whole milliseconds so raw hashing / ordering is stable.
    return utc.replace(microsecond=(utc.microsecond // 1000) * 1000)


def format_utc_iso(value: datetime) -> str:
    utc = value.astimezone(timezone.utc)
    return utc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{utc.microsecond // 1000:03d}Z"


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def utc_now_iso() -> str:
    return format_utc_iso(datetime.now(timezone.utc).replace(microsecond=0))


def _optional_str(value: object, *, max_len: int, allow_empty: bool = False) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise _Invalid(errors.INVALID_PAYLOAD)
    if len(value) > max_len:
        raise _Invalid(errors.INVALID_PAYLOAD)
    if not allow_empty and not value:
        raise _Invalid(errors.INVALID_PAYLOAD)
    return value


def _string_list(value: object, *, max_len: int, max_items: int = 1000) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > max_items:
        raise _Invalid(errors.INVALID_PAYLOAD)
    result = []
    for item in value:
        if not isinstance(item, str) or not item or len(item) > max_len:
            raise _Invalid(errors.INVALID_PAYLOAD)
        if _has_control_chars(item):
            raise _Invalid(errors.INVALID_PAYLOAD)
        result.append(item)
    return result


@dataclass(frozen=True)
class ParsedEvent:
    envelope: dict
    event_id: str
    schema_version: int
    source: str
    account_scope: str
    event_type: str
    observed_at: datetime
    observed_at_iso: str
    conversation_ref: str
    message_ref: str | None
    source_revision: object
    payload: dict
    provenance: dict
    known_event_type: bool
    warnings: tuple[str, ...] = ()
    normalized: dict = field(default_factory=dict)

    @property
    def raw_relative_hint(self) -> str:
        """Return the contract raw path for this event (relative, posix)."""
        return (
            f"events/{self.observed_at.year:04d}/"
            f"{self.observed_at.month:02d}/{self.event_id}.json"
        )


@dataclass
class ValidationResult:
    event: ParsedEvent | None = None
    errors: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return self.event is not None and not self.errors


class _Invalid(Exception):
    def __init__(self, code: str) -> None:
        self.code = code


def _parse_envelope_common(obj: dict) -> ParsedEvent:
    if not isinstance(obj, dict):
        raise _Invalid(errors.INVALID_PAYLOAD)
    schema_version = obj.get("schema_version")
    if not _is_int(schema_version) or schema_version != SCHEMA_VERSION:
        raise _Invalid(errors.INVALID_SCHEMA_VERSION)

    event_id = obj.get("event_id")
    if not isinstance(event_id, str) or not EVENT_ID_RE.match(event_id):
        raise _Invalid(errors.INVALID_EVENT_ID)

    source = obj.get("source")
    if not isinstance(source, str) or not TYPE_NAME_RE.match(source):
        raise _Invalid(errors.INVALID_SOURCE)
    warnings: list[str] = []
    if source not in KNOWN_SOURCES:
        warnings.append(WARN_UNKNOWN_SOURCE)

    account_scope = obj.get("account_scope")
    if (
        not isinstance(account_scope, str)
        or not ACCOUNT_SCOPE_RE.match(account_scope)
        or _has_control_chars(account_scope)
    ):
        raise _Invalid(errors.INVALID_ACCOUNT_SCOPE)

    event_type = obj.get("event_type")
    if not isinstance(event_type, str) or not TYPE_NAME_RE.match(event_type):
        raise _Invalid(errors.INVALID_EVENT_TYPE)

    observed = parse_observed_at(obj.get("observed_at"))
    if observed is None:
        raise _Invalid(errors.INVALID_OBSERVED_AT)

    conversation_ref = obj.get("conversation_ref")
    if (
        not isinstance(conversation_ref, str)
        or not SOURCE_KEY_RE.match(conversation_ref)
        or _has_control_chars(conversation_ref)
    ):
        raise _Invalid(errors.INVALID_CONVERSATION_REF)

    message_ref = obj.get("message_ref")
    if message_ref is not None:
        if (
            not isinstance(message_ref, str)
            or not message_ref
            or len(message_ref) > MAX_MESSAGE_KEY
            or _has_control_chars(message_ref)
        ):
            raise _Invalid(errors.INVALID_MESSAGE_REF)

    payload = obj.get("payload")
    if not isinstance(payload, dict):
        raise _Invalid(errors.INVALID_PAYLOAD)

    provenance = obj.get("provenance")
    if provenance is None:
        provenance = {}
    elif not isinstance(provenance, dict):
        raise _Invalid(errors.INVALID_PROVENANCE)

    unknown_envelope = sorted(set(obj) - KNOWN_ENVELOPE_FIELDS)
    if unknown_envelope:
        warnings.append(WARN_UNKNOWN_ENVELOPE_FIELDS)

    return ParsedEvent(
        envelope=obj,
        event_id=event_id,
        schema_version=schema_version,
        source=source,
        account_scope=account_scope,
        event_type=event_type,
        observed_at=observed,
        observed_at_iso=format_utc_iso(observed),
        conversation_ref=conversation_ref,
        message_ref=message_ref,
        source_revision=obj.get("source_revision"),
        payload=payload,
        provenance=provenance,
        known_event_type=event_type in KNOWN_EVENT_TYPES,
        warnings=tuple(warnings),
    )


def _common_completeness(payload: dict, warnings: list[str]) -> str:
    completeness = payload.get("completeness")
    if completeness is None:
        warnings.append(WARN_MISSING_COMPLETENESS)
        return "unknown"
    if not isinstance(completeness, str) or not completeness or len(completeness) > 64:
        raise _Invalid(errors.INVALID_PAYLOAD)
    return completeness


def _payload_warnings(payload: dict) -> list[str]:
    value = payload.get("warnings")
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > 100:
        raise _Invalid(errors.INVALID_PAYLOAD)
    result = []
    for item in value:
        if not isinstance(item, str) or len(item) > 200 or _has_control_chars(item):
            raise _Invalid(errors.INVALID_PAYLOAD)
        result.append(item)
    return result


def _known_payload_fields(event_type: str) -> frozenset:
    return PAYLOAD_FIELDS[event_type]


def _parse_conversation_payload(event: ParsedEvent) -> dict:
    payload = event.payload
    warnings = list(event.warnings)
    unknown = sorted(set(payload) - _known_payload_fields("conversation_observed"))
    if unknown:
        warnings.append(WARN_UNKNOWN_PAYLOAD_FIELDS)

    conversation_key = payload.get("conversation_key")
    if not isinstance(conversation_key, str) or not conversation_key:
        raise _Invalid(errors.INVALID_PAYLOAD)
    if conversation_key != event.conversation_ref:
        raise _Invalid(errors.CONVERSATION_KEY_MISMATCH)

    stable = payload.get("stable", False)
    if not isinstance(stable, bool):
        raise _Invalid(errors.INVALID_PAYLOAD)

    title = _optional_str(payload.get("title"), max_len=MAX_TITLE, allow_empty=True)
    aliases = _string_list(payload.get("aliases"), max_len=MAX_CONVERSATION_REF)
    promotion_evidence = payload.get("promotion_evidence")
    if promotion_evidence is not None and (
        not isinstance(promotion_evidence, str) or len(promotion_evidence) > 80
    ):
        raise _Invalid(errors.INVALID_PAYLOAD)
    visible_refs = _string_list(
        payload.get("visible_message_refs"), max_len=MAX_MESSAGE_KEY
    )
    disappeared_refs = _string_list(
        payload.get("disappeared_message_refs"), max_len=MAX_MESSAGE_KEY
    )
    completeness = _common_completeness(payload, warnings)
    payload_warnings = _payload_warnings(payload)

    if completeness == "visible_dom_only" and WARN_VISIBLE_DOM_ONLY not in warnings:
        # Not a problem -- we record the evidence label explicitly so renderers
        # and reports can never silently present DOM data as a full tree.
        pass

    return ParsedEvent(
        envelope=event.envelope,
        event_id=event.event_id,
        schema_version=event.schema_version,
        source=event.source,
        account_scope=event.account_scope,
        event_type=event.event_type,
        observed_at=event.observed_at,
        observed_at_iso=event.observed_at_iso,
        conversation_ref=event.conversation_ref,
        message_ref=event.message_ref,
        source_revision=event.source_revision,
        payload=event.payload,
        provenance=event.provenance,
        known_event_type=True,
        warnings=tuple(warnings),
        normalized={
            "conversation_key": conversation_key,
            "stable": stable,
            "title": title,
            "aliases": aliases,
            "promotion_evidence": promotion_evidence,
            "completeness": completeness,
            "visible_message_refs": visible_refs,
            "disappeared_message_refs": disappeared_refs,
            "payload_warnings": payload_warnings,
        },
    )


def _parse_message_payload(event: ParsedEvent) -> dict:
    payload = event.payload
    warnings = list(event.warnings)
    unknown = sorted(set(payload) - _known_payload_fields("message_observed"))
    if unknown:
        warnings.append(WARN_UNKNOWN_PAYLOAD_FIELDS)

    message_key = payload.get("message_key")
    if not isinstance(message_key, str) or not message_key:
        raise _Invalid(errors.INVALID_PAYLOAD)
    if event.message_ref != message_key:
        raise _Invalid(errors.MESSAGE_KEY_MISMATCH)

    text = payload.get("text")
    if not isinstance(text, str):
        raise _Invalid(errors.INVALID_PAYLOAD)
    if len(text) > MAX_TEXT:
        raise _Invalid(errors.INVALID_PAYLOAD)

    role = payload.get("role", "unknown")
    if not isinstance(role, str) or len(role) > 32:
        raise _Invalid(errors.INVALID_PAYLOAD)
    if role not in ROLES:
        role = "unknown"
        warnings.append(WARN_UNRECOGNIZED_ENUM)

    content_kind = payload.get("content_kind", "unknown")
    if not isinstance(content_kind, str) or len(content_kind) > 32:
        raise _Invalid(errors.INVALID_PAYLOAD)
    if content_kind not in CONTENT_KINDS:
        content_kind = "unknown"
        warnings.append(WARN_UNRECOGNIZED_ENUM)

    stream_state = payload.get("stream_state", "unknown")
    if not isinstance(stream_state, str) or len(stream_state) > 32:
        raise _Invalid(errors.INVALID_PAYLOAD)
    if stream_state not in STREAM_STATES:
        stream_state = "unknown"
        warnings.append(WARN_UNRECOGNIZED_ENUM)

    parent_key = payload.get("parent_key")
    if parent_key == "":
        parent_key = None
        warnings.append(WARN_EMPTY_PARENT_NORMALIZED)
    elif parent_key is not None:
        if not isinstance(parent_key, str) or len(parent_key) > MAX_MESSAGE_KEY:
            raise _Invalid(errors.INVALID_PAYLOAD)
        if _has_control_chars(parent_key):
            raise _Invalid(errors.INVALID_PAYLOAD)

    sequence = payload.get("sequence")
    if sequence is not None and (not _is_int(sequence) or sequence < 0):
        raise _Invalid(errors.INVALID_PAYLOAD)

    completeness = _common_completeness(payload, warnings)
    payload_warnings = _payload_warnings(payload)

    provider_times: dict[str, str | None] = {}
    for field in ("provider_created_at", "provider_updated_at"):
        value = payload.get(field)
        if value is None:
            provider_times[field] = None
            continue
        if not isinstance(value, str) or not value or len(value) > 40:
            raise _Invalid(errors.INVALID_PAYLOAD)
        if _has_control_chars(value):
            raise _Invalid(errors.INVALID_PAYLOAD)
        provider_times[field] = value

    return ParsedEvent(
        envelope=event.envelope,
        event_id=event.event_id,
        schema_version=event.schema_version,
        source=event.source,
        account_scope=event.account_scope,
        event_type=event.event_type,
        observed_at=event.observed_at,
        observed_at_iso=event.observed_at_iso,
        conversation_ref=event.conversation_ref,
        message_ref=event.message_ref,
        source_revision=event.source_revision,
        payload=event.payload,
        provenance=event.provenance,
        known_event_type=True,
        warnings=tuple(warnings),
        normalized={
            "message_key": message_key,
            "role": role,
            "text": text,
            "content_kind": content_kind,
            "stream_state": stream_state,
            "parent_key": parent_key,
            "sequence": sequence,
            "completeness": completeness,
            "provider_created_at": provider_times["provider_created_at"],
            "provider_updated_at": provider_times["provider_updated_at"],
            "payload_warnings": payload_warnings,
        },
    )


def _parse_asset_payload(event: ParsedEvent) -> dict:
    payload = event.payload
    warnings = list(event.warnings)
    unknown = sorted(set(payload) - _known_payload_fields("asset_referenced"))
    if unknown:
        warnings.append(WARN_UNKNOWN_PAYLOAD_FIELDS)

    _optional_str(payload.get("provider_file_id"), max_len=MAX_MESSAGE_KEY, allow_empty=False)
    asset_key = payload.get("asset_key")
    if not isinstance(asset_key, str) or not asset_key or len(asset_key) > MAX_MESSAGE_KEY:
        raise _Invalid(errors.INVALID_PAYLOAD)

    message_key = payload.get("message_key")
    if not isinstance(message_key, str) or not message_key:
        raise _Invalid(errors.INVALID_PAYLOAD)
    if event.message_ref != message_key:
        raise _Invalid(errors.MESSAGE_KEY_MISMATCH)

    status = payload.get("status")
    if status != "referenced_only":
        # A reference event can never assert bytes were archived.
        raise _Invalid(errors.ASSET_STATUS_NOT_ALLOWED)

    display_name = _optional_str(
        payload.get("display_name"), max_len=MAX_DISPLAY_NAME, allow_empty=True
    )
    suggested_filename = _optional_str(
        payload.get("suggested_filename"), max_len=180, allow_empty=False
    )
    mime_hint = _optional_str(payload.get("mime_hint"), max_len=200, allow_empty=True)
    byte_size_hint = payload.get("byte_size_hint")
    if byte_size_hint is not None and (not _is_int(byte_size_hint) or byte_size_hint < 0):
        raise _Invalid(errors.INVALID_PAYLOAD)
    origin_kind = payload.get("origin_kind", "unknown")
    if not isinstance(origin_kind, str) or len(origin_kind) > 64:
        raise _Invalid(errors.INVALID_PAYLOAD)
    completeness = _common_completeness(payload, warnings)
    payload_warnings = _payload_warnings(payload)

    return ParsedEvent(
        envelope=event.envelope,
        event_id=event.event_id,
        schema_version=event.schema_version,
        source=event.source,
        account_scope=event.account_scope,
        event_type=event.event_type,
        observed_at=event.observed_at,
        observed_at_iso=event.observed_at_iso,
        conversation_ref=event.conversation_ref,
        message_ref=event.message_ref,
        source_revision=event.source_revision,
        payload=event.payload,
        provenance=event.provenance,
        known_event_type=True,
        warnings=tuple(warnings),
        normalized={
            "asset_key": asset_key,
            "message_key": message_key,
            "display_name": display_name,
            "suggested_filename": suggested_filename,
            "mime_hint": mime_hint,
            "byte_size_hint": byte_size_hint,
            "origin_kind": origin_kind,
            "completeness": completeness,
            "payload_warnings": payload_warnings,
        },
    )


def validate_event(value: object) -> ValidationResult:
    """Validate one event envelope; returns normalized event or error codes."""
    if not isinstance(value, dict):
        return ValidationResult(errors=[errors.INVALID_PAYLOAD])
    try:
        base = _parse_envelope_common(value)
        if not base.known_event_type:
            # Unknown event types are persisted raw with a warning and are not
            # projected into the canonical index (contract §1).
            warnings = list(base.warnings)
            if WARN_UNKNOWN_EVENT_TYPE not in warnings:
                warnings.append(WARN_UNKNOWN_EVENT_TYPE)
            result = ParsedEvent(
                envelope=base.envelope,
                event_id=base.event_id,
                schema_version=base.schema_version,
                source=base.source,
                account_scope=base.account_scope,
                event_type=base.event_type,
                observed_at=base.observed_at,
                observed_at_iso=base.observed_at_iso,
                conversation_ref=base.conversation_ref,
                message_ref=base.message_ref,
                source_revision=base.source_revision,
                payload=base.payload,
                provenance=base.provenance,
                known_event_type=False,
                warnings=tuple(warnings),
                normalized={},
            )
            return ValidationResult(event=result)
        if base.event_type == "conversation_observed":
            parsed = _parse_conversation_payload(base)
        elif base.event_type == "message_observed":
            parsed = _parse_message_payload(base)
        else:
            parsed = _parse_asset_payload(base)
        return ValidationResult(event=parsed)
    except _Invalid as exc:
        return ValidationResult(errors=[exc.code])


def validate_batch(value: object) -> tuple[list[object], list[str]]:
    """Validate the top-level POST /v1/events body.

    Returns ``(events, error_codes)``.  A non-empty ``error_codes`` list means
    the whole batch is rejected with HTTP 400 and no per-event results are
    produced.
    """
    if not isinstance(value, dict):
        return [], [errors.INVALID_BATCH]
    schema_version = value.get("schema_version")
    if not _is_int(schema_version) or schema_version != SCHEMA_VERSION:
        return [], [errors.INVALID_SCHEMA_VERSION]
    extension_version = value.get("extension_version")
    if extension_version is not None and not isinstance(extension_version, str):
        return [], [errors.INVALID_BATCH]
    events = value.get("events")
    if not isinstance(events, list) or not events:
        return [], [errors.INVALID_BATCH]
    if len(events) > 100:
        return [], [errors.INVALID_BATCH]
    return events, []
