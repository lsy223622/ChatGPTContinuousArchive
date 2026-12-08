"""Event ingest engine: validate -> raw fsync -> index transaction -> ACK.

The order is deliberate and is the core durability guarantee of M1:

1. validate the envelope; invalid events are *not* persisted (the extension
   quarantines them, the raw layer stays clean);
2. write the canonical raw event atomically (``incoming/*.tmp`` -> fsync ->
   ``os.replace``);
3. only then run the index projection and insert the ``events`` row in one
   SQLite transaction; ``durable_accepted`` is returned only after commit.

Crash recovery:

* raw exists + index missing (crash between 2 and 3): the client retries the
  same ``event_id``; we detect the matching raw hash, project it and ACK
  without duplicating anything;
* index exists + raw missing (manual tampering / partial cleanup): the retry
  rewrites the raw event from the canonical bytes, because the indexed hash is
  known, and ACKs as duplicate.

A same-``event_id`` payload with different bytes is always rejected with
``event_id_conflict``; neither the raw file nor the index row is overwritten.
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field

from .. import errors
from ..config import ArchiveRoot
from ..fault import FAULT_AFTER_RAW_BEFORE_DB, FAULT_ERROR_CODE, InjectedFault, maybe_inject
from ..ids import sha256_hex
from ..models.envelope import (
    WARN_UNKNOWN_ENVELOPE_FIELDS,
    WARN_UNKNOWN_PAYLOAD_FIELDS,
    WARN_UNKNOWN_SOURCE,
    ParsedEvent,
    validate_event,
)
from ..paths import read_file_bytes
from ..storage.db import Database
from ..storage.raw import RawEventStore, canonical_event_bytes
from .context import IngestContext, record_compatibility_gap, record_recent_error
from .order import repair_touched
from .projectors import (
    apply_asset_referenced,
    apply_conversation_observed,
    apply_message_observed,
    ensure_scope,
)

DURABLE_ACCEPTED = "durable_accepted"
DUPLICATE = "duplicate"
INVALID = "invalid"
RETRYABLE_ERROR = "retryable_error"

DEFAULT_MAX_BATCH_EVENTS = 100


@dataclass
class EventResult:
    event_id: str | None
    status: str
    warnings: list[str] = field(default_factory=list)
    error_code: str | None = None

    def to_dict(self) -> dict:
        payload: dict = {"event_id": self.event_id, "status": self.status}
        if self.warnings:
            payload["warnings"] = list(self.warnings)
        else:
            payload["warnings"] = []
        if self.error_code is not None:
            payload["error_code"] = self.error_code
        return payload

    @classmethod
    def accepted(cls, event_id: str, warnings: list[str]) -> "EventResult":
        return cls(event_id=event_id, status=DURABLE_ACCEPTED, warnings=list(warnings))

    @classmethod
    def duplicate(cls, event_id: str) -> "EventResult":
        return cls(event_id=event_id, status=DUPLICATE)

    @classmethod
    def invalid_(cls, event_id: str | None, code: str) -> "EventResult":
        return cls(event_id=event_id, status=INVALID, error_code=code)

    @classmethod
    def retryable(cls, event_id: str | None, code: str) -> "EventResult":
        return cls(event_id=event_id, status=RETRYABLE_ERROR, error_code=code)


def echo_event_id(value: object) -> str | None:
    """Echo a client event_id in results without trusting it structurally."""
    if isinstance(value, str):
        return value[:128]
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)[:128]
    return None


class IngestEngine:
    def __init__(self, root: ArchiveRoot, raw: RawEventStore, database: Database) -> None:
        self.root = root
        self.raw = raw
        self.db = database
        self.ctx = IngestContext(root=root, raw=raw)

    # --- public API -------------------------------------------------------------
    def ingest_batch(
        self, events: list[object], *, expected_scope: str | None = None
    ) -> list[EventResult]:
        if len(events) > DEFAULT_MAX_BATCH_EVENTS:
            raise errors.ArchiveError(errors.INVALID_BATCH, http_status=400)
        dirty_orders: set[str] = set()
        results: list[EventResult] = []
        for event in events:
            try:
                results.append(
                    self.ingest_event(
                        event, expected_scope=expected_scope, dirty_orders=dirty_orders
                    )
                )
            except errors.ArchiveError as exc:
                raw_event_id = echo_event_id(
                    event.get("event_id") if isinstance(event, dict) else None
                )
                if exc.code in (errors.STORAGE_BUSY, errors.STORAGE_ERROR):
                    results.append(EventResult.retryable(raw_event_id, exc.code))
                else:
                    results.append(EventResult.invalid_(raw_event_id, exc.code))
            except sqlite3.Error:
                raw_event_id = echo_event_id(
                    event.get("event_id") if isinstance(event, dict) else None
                )
                results.append(EventResult.retryable(raw_event_id, errors.STORAGE_ERROR))
        self._flush_orders(dirty_orders)
        return results

    def ingest_event(
        self,
        value: object,
        *,
        expected_scope: str | None = None,
        dirty_orders: set[str] | None = None,
    ) -> EventResult:
        validation = validate_event(value)
        if not validation.ok or validation.event is None:
            code = validation.errors[0] if validation.errors else errors.INVALID_PAYLOAD
            return EventResult.invalid_(echo_event_id(
                value.get("event_id") if isinstance(value, dict) else None
            ), code)
        event = validation.event
        if expected_scope is not None and event.account_scope != expected_scope:
            return EventResult.invalid_(event.event_id, errors.SCOPE_MISMATCH)

        try:
            raw_bytes = canonical_event_bytes(event.envelope)
        except errors.ArchiveError as exc:
            return EventResult.invalid_(event.event_id, exc.code)

        raw_sha = sha256_hex(raw_bytes)
        raw_relative = event.raw_relative_hint
        absolute = self.root.resolve_relative(raw_relative)

        # --- one serialized check + first write + projection + index commit -----
        # The raw write used to happen before BEGIN IMMEDIATE.  Two concurrent
        # requests for the same event_id could then both observe "raw missing"
        # and os.replace each other's bytes.  Holding the database write lock
        # across the existence check, the first raw write and the index commit
        # serializes this critical section across threads *and* processes
        # (SQLite file locking), so an accepted raw object is never overwritten.
        repaired = False
        try:
            with self.db.writer() as conn:
                indexed = conn.execute(
                    "SELECT raw_sha256 FROM events WHERE event_id = ?",
                    (event.event_id,),
                ).fetchone()
                if indexed is not None:
                    if indexed["raw_sha256"] != raw_sha:
                        return EventResult.invalid_(
                            event.event_id, errors.EVENT_ID_CONFLICT
                        )
                    if not absolute.is_file():
                        self.raw.write_event_bytes(
                            event.event_id,
                            year=event.observed_at.year,
                            month=event.observed_at.month,
                            data=raw_bytes,
                        )
                        repaired = True
                    else:
                        existing = read_file_bytes(absolute)
                        if sha256_hex(existing) != raw_sha:
                            # The index is authoritative and this request's
                            # canonical bytes match it; restore bit-rot/tamper
                            # instead of returning a misleading duplicate.
                            self.raw.repair_event_bytes(
                                event.event_id,
                                year=event.observed_at.year,
                                month=event.observed_at.month,
                                data=raw_bytes,
                            )
                            repaired = True
                    if repaired:
                        result = EventResult.accepted(
                            event.event_id, ["raw_repaired"]
                        )
                    else:
                        result = EventResult.duplicate(event.event_id)
                else:
                    if absolute.is_file():
                        existing = read_file_bytes(absolute)
                        if sha256_hex(existing) != raw_sha:
                            return EventResult.invalid_(
                                event.event_id, errors.EVENT_ID_CONFLICT
                            )
                    else:
                        self.raw.write_event_bytes(
                            event.event_id,
                            year=event.observed_at.year,
                            month=event.observed_at.month,
                            data=raw_bytes,
                        )

                    # Simulated crash window: raw is durable, index is not.  The
                    # transaction rolls back; the raw file stays for recovery.
                    maybe_inject(FAULT_AFTER_RAW_BEFORE_DB)

                    projection = self._project(
                        conn, event, raw_relative, raw_sha, dirty_orders=dirty_orders
                    )
                    warnings = sorted(
                        set(event.warnings + tuple(projection.get("warnings", [])))
                    )
                    self._insert_event_row(
                        conn,
                        event,
                        raw_relative=raw_relative,
                        raw_sha=raw_sha,
                        size_bytes=len(raw_bytes),
                        conversation_id=projection.get("conversation_id"),
                        warnings=warnings,
                    )
                    self._record_compat_gaps(conn, event)
                    result = EventResult.accepted(event.event_id, warnings)
        except InjectedFault:
            self._record_error(
                FAULT_ERROR_CODE, {"phase": FAULT_AFTER_RAW_BEFORE_DB}
            )
            return EventResult.retryable(event.event_id, FAULT_ERROR_CODE)
        except errors.ArchiveError as exc:
            self._record_error(exc.code, {"phase": "index"})
            if exc.code in (errors.STORAGE_BUSY, errors.STORAGE_ERROR):
                return EventResult.retryable(event.event_id, exc.code)
            if exc.code == errors.EVENT_ID_CONFLICT:
                return EventResult.invalid_(event.event_id, exc.code)
            return EventResult.invalid_(event.event_id, exc.code)
        except OSError:
            self._record_error(errors.STORAGE_ERROR, {"phase": "raw_write"})
            return EventResult.retryable(event.event_id, errors.STORAGE_ERROR)
        except sqlite3.Error:
            self._record_error(errors.STORAGE_ERROR, {"phase": "index"})
            return EventResult.retryable(event.event_id, errors.STORAGE_ERROR)

        if repaired:
            self._record_error(errors.RAW_HASH_MISMATCH, {"phase": "raw_repaired"})
        return result

    def _flush_orders(self, dirty_orders: set[str]) -> None:
        """Re-derive conversation order after snapshot evidence changed.

        Ordering is derived metadata: a failure here must never fail the ingest
        ACK, so the error is only recorded for the operator.
        """
        if not dirty_orders:
            return
        try:
            with self.db.writer() as conn:
                repair_touched(conn, self.root, dirty_orders)
        except (sqlite3.Error, errors.ArchiveError):
            self._record_error(errors.STORAGE_ERROR, {"phase": "reorder"})

    # --- rebuild helper ---------------------------------------------------------
    def replay_event(
        self,
        conn: sqlite3.Connection,
        event: ParsedEvent,
        *,
        raw_relative_path: str,
        raw_sha256: str,
        raw_size: int,
    ) -> dict:
        """Project an already-persisted raw event (used by ``rebuild``)."""
        projection = self._project(conn, event, raw_relative_path, raw_sha256)
        warnings = sorted(set(event.warnings + tuple(projection.get("warnings", []))))
        self._insert_event_row(
            conn,
            event,
            raw_relative=raw_relative_path,
            raw_sha=raw_sha256,
            size_bytes=raw_size,
            conversation_id=projection.get("conversation_id"),
            warnings=warnings,
        )
        self._record_compat_gaps(conn, event)
        return {"warnings": warnings, "conversation_id": projection.get("conversation_id")}

    # --- internals --------------------------------------------------------------
    def _project(
        self,
        conn: sqlite3.Connection,
        event: ParsedEvent,
        raw_relative: str,
        raw_sha: str,
        *,
        dirty_orders: set[str] | None = None,
    ) -> dict:
        if not event.known_event_type:
            ensure_scope(conn, event.account_scope, event.observed_at_iso)
            record_compatibility_gap(
                conn,
                source=event.source,
                gap_code="unknown_event_type",
                at=event.observed_at_iso,
            )
            return {"conversation_id": None, "warnings": []}
        if event.event_type == "conversation_observed":
            result = apply_conversation_observed(
                conn,
                self.ctx,
                event,
                raw_relative_path=raw_relative,
                raw_sha256=raw_sha,
            )
            conversation_id = result.get("conversation_id")
            if isinstance(conversation_id, str) and conversation_id and dirty_orders is not None:
                dirty_orders.add(conversation_id)
            return result
        if event.event_type == "message_observed":
            return apply_message_observed(
                conn, self.ctx, event, raw_relative_path=raw_relative
            )
        return apply_asset_referenced(
            conn, self.ctx, event, raw_relative_path=raw_relative
        )

    def _insert_event_row(
        self,
        conn: sqlite3.Connection,
        event: ParsedEvent,
        *,
        raw_relative: str,
        raw_sha: str,
        size_bytes: int,
        conversation_id: str | None,
        warnings: list[str],
    ) -> None:
        import json

        scope = ensure_scope(conn, event.account_scope, event.observed_at_iso)
        from ..models.envelope import utc_now_iso

        conn.execute(
            "INSERT INTO events "
            "(event_id, scope_id, conversation_id, event_type, observed_at, "
            "conversation_ref, message_ref, source, raw_path, raw_sha256, "
            "size_bytes, schema_version, status, warnings_json, ingested_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                event.event_id,
                scope["id"],
                conversation_id,
                event.event_type,
                event.observed_at_iso,
                event.conversation_ref,
                event.message_ref,
                event.source,
                raw_relative,
                raw_sha,
                size_bytes,
                event.schema_version,
                DURABLE_ACCEPTED,
                json.dumps(warnings, ensure_ascii=False),
                utc_now_iso(),
            ),
        )

    def _record_compat_gaps(self, conn: sqlite3.Connection, event: ParsedEvent) -> None:
        if WARN_UNKNOWN_ENVELOPE_FIELDS in event.warnings:
            record_compatibility_gap(
                conn, source=event.source, gap_code="unknown_envelope_fields",
                at=event.observed_at_iso,
            )
        if WARN_UNKNOWN_PAYLOAD_FIELDS in event.warnings:
            record_compatibility_gap(
                conn, source=event.source, gap_code="unknown_payload_fields",
                at=event.observed_at_iso,
            )
        if WARN_UNKNOWN_SOURCE in event.warnings:
            record_compatibility_gap(
                conn, source=event.source, gap_code="unknown_source",
                at=event.observed_at_iso,
            )

    def _record_error(self, code: str, detail: dict | None = None) -> None:
        try:
            with self.db.writer() as conn:
                record_recent_error(conn, component="ingest", error_code=code, detail=detail)
        except Exception:  # noqa: BLE001 - diagnostics must never mask ingest results
            pass
