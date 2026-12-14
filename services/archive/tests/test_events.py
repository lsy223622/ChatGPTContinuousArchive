"""POST /v1/events semantics: durability, idempotency, validation, recovery."""

from __future__ import annotations

import json
import os

from cca import errors
from cca.fault import FAULT_ENV_VAR

from tests.support import ArchiveTestBase, observed_at, random_event_id


class EventIngestTests(ArchiveTestBase):
    def test_happy_path_persists_raw_and_index(self) -> None:
        conversation = self.factory.conversation_observed()
        message = self.factory.message_observed("conv-synthetic-1", "m1", "hello")
        results = self.post_events_results([conversation, message])
        self.assert_results(
            results,
            [
                ("durable_accepted", conversation["event_id"]),
                ("durable_accepted", message["event_id"]),
            ],
        )
        self.assertEqual(2, len(self.event_files()))
        self.assertEqual(2, self.db_count("events"))
        self.assertEqual(1, self.db_count("conversations"))
        self.assertEqual(1, self.db_count("message_nodes"))
        self.assertEqual(1, self.db_count("message_versions"))
        self.assertEqual(1, self.db_count("snapshots"))
        status = self.get_json("/v1/status")
        self.assertEqual(2, status["events"])
        self.assertEqual(1, status["conversations"])

    def test_m2_non_text_message_with_empty_text_is_projected(self) -> None:
        conversation = self.factory.conversation_observed("conv-media", title="Media")
        message = self.factory.message_observed("conv-media", "img-1", "")
        message["payload"]["content_kind"] = "markdown"
        message["payload"]["structure"] = [
            {"kind": "image", "alt": "chart"},
            {"kind": "unsupported", "component": "canvas"},
        ]
        results = self.post_events_results([conversation, message])
        self.assertEqual(["durable_accepted", "durable_accepted"], [r["status"] for r in results])
        self.assertEqual(1, self.db_count("message_versions"))
        row = self.service.db.query_one("SELECT text FROM message_versions")
        self.assertEqual("", row["text"])
        self.assertTrue(self.service.verify()["ok"])

    def test_m2_asset_suggested_filename_is_known_and_preserved(self) -> None:
        conversation = self.factory.conversation_observed("conv-asset-name", title="Asset")
        message = self.factory.message_observed("conv-asset-name", "m-asset", "attachment")
        asset = self.factory.asset_referenced("conv-asset-name", "m-asset", "asset-name")
        asset["payload"]["provider_file_id"] = "file-report"
        asset["payload"]["suggested_filename"] = "report.pdf"
        results = self.post_events_results([conversation, message, asset])
        self.assertEqual(["durable_accepted", "durable_accepted", "durable_accepted"], [r["status"] for r in results])
        self.assertNotIn("unknown_payload_fields", results[2].get("warnings", []))
        raw = None
        for path in self.event_files():
            data = json.loads(path.read_text("utf-8"))
            if data["event_id"] == asset["event_id"]:
                raw = data
                break
        self.assertIsNotNone(raw)
        self.assertEqual("report.pdf", raw["payload"]["suggested_filename"])

    def test_m2_rich_structure_is_preserved_in_raw(self) -> None:
        conversation = self.factory.conversation_observed("conv-rich", title="Rich")
        message = self.factory.message_observed("conv-rich", "m1", "answer")
        message["payload"]["structure"] = [
            {"kind": "code", "language": "python", "text": "print('x')"},
            {"kind": "table", "rows": [["a", "b"], ["1", "2"]]},
        ]
        results = self.post_events_results([conversation, message])
        self.assertEqual(["durable_accepted", "durable_accepted"], [r["status"] for r in results])
        self.assertNotIn("unknown_payload_fields", results[1].get("warnings", []))
        raw = None
        for path in self.event_files():
            data = json.loads(path.read_text("utf-8"))
            if data["event_id"] == message["event_id"]:
                raw = data
                break
        self.assertIsNotNone(raw)
        self.assertEqual(
            [
                {"kind": "code", "language": "python", "text": "print('x')"},
                {"kind": "table", "rows": [["a", "b"], ["1", "2"]]},
            ],
            raw["payload"]["structure"],
        )
        self.assertTrue(self.service.verify()["ok"])

    def test_duplicate_event_id_is_idempotent(self) -> None:
        conversation = self.factory.conversation_observed()
        message = self.factory.message_observed("conv-synthetic-1", "m1", "hello")
        first = self.post_events_results([conversation, message])
        self.assertEqual(["durable_accepted", "durable_accepted"], [r["status"] for r in first])
        second = self.post_events_results([conversation, message])
        self.assertEqual(["duplicate", "duplicate"], [r["status"] for r in second])
        self.assertEqual(2, self.db_count("events"))
        self.assertEqual(1, self.db_count("message_nodes"))
        self.assertEqual(1, self.db_count("message_versions"))
        self.assertEqual(2, len(self.event_files()))

    def test_duplicate_ack_replay_after_lost_response(self) -> None:
        conversation = self.factory.conversation_observed()
        message = self.factory.message_observed("conv-synthetic-1", "m1", "replayed")
        self.post_events_results([conversation, message])
        counts_before = {
            table: self.db_count(table)
            for table in ("events", "message_nodes", "message_versions", "conversations")
        }
        # Client lost the response and resends the same batch: only duplicates.
        replay = self.post_events_results([conversation, message])
        self.assertEqual(["duplicate", "duplicate"], [r["status"] for r in replay])
        self.assertEqual(
            counts_before,
            {
                table: self.db_count(table)
                for table in ("events", "message_nodes", "message_versions", "conversations")
            },
        )

    def test_event_id_conflict_rejects_without_overwrite(self) -> None:
        message = self.factory.message_observed("conv-synthetic-1", "m1", "first text")
        self.post_events_results([message])
        raw_files_before = {path.name: path.read_bytes() for path in self.event_files()}
        conflicting = json.loads(json.dumps(message))
        conflicting["payload"]["text"] = "different text"
        results = self.post_events_results([conflicting])
        self.assertEqual("invalid", results[0]["status"])
        self.assertEqual(errors.EVENT_ID_CONFLICT, results[0]["error_code"])
        self.assertEqual(1, self.db_count("events"))
        self.assertEqual(1, self.db_count("message_versions"))
        self.assertEqual(
            raw_files_before,
            {path.name: path.read_bytes() for path in self.event_files()},
        )
        version = self.db_rows("SELECT text FROM message_versions")[0]
        self.assertEqual("first text", version["text"])

    def test_malformed_batch_json_writes_nothing(self) -> None:
        result = self.client.post(
            "/v1/events",
            b'{"schema_version": 1, "events": [',
            token=self.token,
        )
        self.assertEqual(400, result.status)
        self.assertEqual(errors.INVALID_JSON, result.json()["error"]["code"])
        self.assertEqual(0, self.db_count("events"))
        self.assertEqual([], self.event_files())
        self.assert_no_stacktrace(result.body)

    def test_one_invalid_event_does_not_drop_other_events(self) -> None:
        valid_a = self.factory.conversation_observed()
        invalid = self.factory.message_observed("conv-synthetic-1", "m1", "x")
        del invalid["payload"]["text"]  # hard schema violation
        valid_b = self.factory.message_observed("conv-synthetic-1", "m1", "hello")
        payload = self.post_events([valid_a, invalid, valid_b])
        results = payload["results"]
        self.assertEqual(
            ["durable_accepted", "invalid", "durable_accepted"],
            [result["status"] for result in results],
        )
        self.assertEqual(errors.INVALID_PAYLOAD, results[1]["error_code"])
        self.assertEqual(2, self.db_count("events"))
        # The invalid event must not be persisted raw either.
        self.assertEqual(2, len(self.event_files()))

    def test_unknown_event_type_persisted_raw_with_warning(self) -> None:
        future_event = self.factory.envelope(
            "future_event_v9",
            "conv-synthetic-1",
            "m1",
            {"future_payload": {"nested": [1, 2, 3]}},
            extra={"future_top_level": {"kept": True}},
        )
        results = self.post_events_results([future_event])
        self.assertEqual("durable_accepted", results[0]["status"])
        self.assertIn("unknown_event_type", results[0]["warnings"])
        self.assertEqual(1, self.db_count("events"))
        self.assertEqual(1, len(self.event_files()))
        raw = json.loads(self.event_files()[0].read_text("utf-8"))
        self.assertEqual("future_event_v9", raw["event_type"])
        self.assertEqual({"nested": [1, 2, 3]}, raw["payload"]["future_payload"])
        self.assertEqual({"kept": True}, raw["future_top_level"])
        # Unknown event types are persisted but not projected.
        self.assertEqual(0, self.db_count("conversations"))
        gaps = self.db_rows(
            "SELECT gap_code, occurrences FROM compatibility_gaps"
        )
        self.assertIn("unknown_event_type", {row["gap_code"] for row in gaps})

    def test_unknown_fields_on_known_event_are_preserved(self) -> None:
        message = self.factory.message_observed(
            "conv-synthetic-1", "m1", "hello", extra={"future_envelope": 7}
        )
        message["payload"]["future_payload_field"] = {"x": 1}
        results = self.post_events_results([message])
        self.assertEqual("durable_accepted", results[0]["status"])
        self.assertIn("unknown_envelope_fields", results[0]["warnings"])
        self.assertIn("unknown_payload_fields", results[0]["warnings"])
        raw = json.loads(self.event_files()[0].read_text("utf-8"))
        self.assertEqual(7, raw["future_envelope"])
        self.assertEqual({"x": 1}, raw["payload"]["future_payload_field"])

    def test_unknown_source_persisted_with_warning(self) -> None:
        event = self.factory.envelope(
            "message_observed",
            "conv-synthetic-1",
            "m1",
            {
                "message_key": "m1",
                "role": "assistant",
                "text": "hi",
                "content_kind": "text",
                "stream_state": "settled",
                "parent_key": None,
                "sequence": 1,
                "completeness": "visible_dom_only",
                "warnings": [],
            },
            source="future_source_1",
        )
        results = self.post_events_results([event])
        self.assertEqual("durable_accepted", results[0]["status"])
        self.assertIn("unknown_source", results[0]["warnings"])
        self.assertEqual(1, self.db_count("events"))

    def test_invalid_timestamps_and_ids_are_rejected(self) -> None:
        bad_time = self.factory.message_observed(
            "conv-synthetic-1", "m1", "x", at="not-a-timestamp"
        )
        bad_id = self.factory.message_observed("conv-synthetic-1", "m2", "y")
        bad_id["event_id"] = "../evil12"
        short_id = self.factory.message_observed("conv-synthetic-1", "m3", "z")
        short_id["event_id"] = "short"
        results = self.post_events_results([bad_time, bad_id, short_id])
        self.assertEqual(
            ["invalid", "invalid", "invalid"], [r["status"] for r in results]
        )
        self.assertEqual(
            [errors.INVALID_OBSERVED_AT, errors.INVALID_EVENT_ID, errors.INVALID_EVENT_ID],
            [r["error_code"] for r in results],
        )
        self.assertEqual(0, self.db_count("events"))
        self.assertEqual([], self.event_files())

    def test_path_traversal_event_id_creates_no_file(self) -> None:
        parent_entries_before = {path.name for path in self.root.parent.iterdir()}
        for attempt in (
            "../evil1234",
            "..\\..\\evil1234",
            "/absolute123",
            "C:escape1234",
            "a/b/c/d1234",
        ):
            event = self.factory.conversation_observed()
            event["event_id"] = attempt
            results = self.post_events_results([event])
            self.assertEqual("invalid", results[0]["status"], attempt)
            self.assertEqual(errors.INVALID_EVENT_ID, results[0]["error_code"], attempt)
        self.assertEqual([], self.event_files())
        self.assertEqual(
            parent_entries_before, {path.name for path in self.root.parent.iterdir()}
        )
        for directory in ("events", "incoming"):
            files = [
                path
                for path in (self.root / directory).rglob("*")
                if path.is_file()
            ]
            self.assertEqual([], files, directory)

    def test_batch_limits_and_schema_version(self) -> None:
        too_many = [
            self.factory.message_observed("conv-synthetic-1", f"m{index}", "x")
            for index in range(101)
        ]
        result = self.client.post_json(
            "/v1/events", {"schema_version": 1, "events": too_many}, token=self.token
        )
        self.assertEqual(400, result.status)
        self.assertEqual(errors.INVALID_BATCH, result.json()["error"]["code"])

        wrong_version = self.client.post_json(
            "/v1/events", {"schema_version": 2, "events": [too_many[0]]},
            token=self.token,
        )
        self.assertEqual(400, wrong_version.status)
        self.assertEqual(
            errors.INVALID_SCHEMA_VERSION, wrong_version.json()["error"]["code"]
        )
        empty = self.client.post_json(
            "/v1/events", {"schema_version": 1, "events": []}, token=self.token
        )
        self.assertEqual(400, empty.status)
        self.assertEqual(0, self.db_count("events"))

    def test_oversized_event_body_returns_413(self) -> None:
        body = (
            b'{"schema_version":1,"events":[],"padding":"'
            + b"x" * (2 * 1024 * 1024)
            + b'"}'
        )
        result = self.client.post("/v1/events", body, token=self.token)
        self.assertEqual(413, result.status)
        self.assertEqual(errors.PAYLOAD_TOO_LARGE, result.json()["error"]["code"])
        self.assertEqual(0, self.db_count("events"))
        self.assertEqual([], self.event_files())

    def test_crash_window_fault_injection_and_retry_recovery(self) -> None:
        os.environ[FAULT_ENV_VAR] = "after_raw_before_db"
        self.addCleanup(os.environ.pop, FAULT_ENV_VAR, None)
        event = self.factory.message_observed("conv-synthetic-1", "m1", "recover me")
        results = self.post_events_results([event])
        self.assertEqual("retryable_error", results[0]["status"])
        self.assertEqual("injected_fault", results[0]["error_code"])
        # Raw is durable, index is not: exactly the crash window.
        self.assertEqual(1, len(self.event_files()))
        self.assertEqual(0, self.db_count("events"))
        os.environ.pop(FAULT_ENV_VAR, None)
        retry = self.post_events_results([event])
        self.assertEqual("durable_accepted", retry[0]["status"])
        self.assertEqual(1, self.db_count("events"))
        self.assertEqual(1, self.db_count("message_nodes"))
        self.assertEqual(1, self.db_count("message_versions"))
        self.assertEqual(1, len(self.event_files()))
        report = self.service.verify()
        self.assertTrue(report["ok"], report["errors"])

    def test_index_present_raw_missing_is_repaired_on_retry(self) -> None:
        event = self.factory.message_observed("conv-synthetic-1", "m1", "repair me")
        self.post_events_results([event])
        raw_path = self.event_files()[0]
        expected_hash = self.db_rows("SELECT raw_sha256 FROM events")[0]["raw_sha256"]
        raw_path.unlink()
        retry = self.post_events_results([event])
        self.assertEqual("durable_accepted", retry[0]["status"])
        self.assertIn("raw_repaired", retry[0]["warnings"])
        self.assertTrue(raw_path.is_file())
        import hashlib

        self.assertEqual(
            expected_hash, hashlib.sha256(raw_path.read_bytes()).hexdigest()
        )
        self.assertEqual(1, self.db_count("events"))

    def test_index_present_corrupt_raw_is_repaired_on_retry(self) -> None:
        """F-07: duplicate must not hide a corrupt raw object forever."""
        event = self.factory.message_observed(
            "conv-synthetic-1", "m1", "repair corrupt raw"
        )
        self.post_events_results([event])
        raw_path = self.event_files()[0]
        expected_hash = self.db_rows("SELECT raw_sha256 FROM events")[0]["raw_sha256"]
        raw_path.write_bytes(b'{"corrupted":true}')
        report = self.service.verify(write_report=False)
        self.assertFalse(report["ok"], "corruption must be visible before retry")

        retry = self.post_events_results([event])
        self.assertEqual("durable_accepted", retry[0]["status"])
        self.assertIn("raw_repaired", retry[0]["warnings"])
        import hashlib

        self.assertEqual(
            expected_hash, hashlib.sha256(raw_path.read_bytes()).hexdigest()
        )
        self.assertEqual(1, self.db_count("events"))
        self.assertTrue(self.service.verify()["ok"])

    def test_valid_duplicate_rehashes_raw_instead_of_blind_ack(self) -> None:
        """A normal duplicate still re-verifies the raw bytes under the lock."""
        event = self.factory.message_observed("conv-synthetic-1", "m1", "same")
        self.post_events_results([event])
        raw_path = self.event_files()[0]
        original = raw_path.read_bytes()
        retry = self.post_events_results([event])
        self.assertEqual("duplicate", retry[0]["status"])
        self.assertEqual(original, raw_path.read_bytes())
        self.assertEqual(1, self.db_count("events"))
        self.assertTrue(self.service.verify()["ok"])

    def test_invalid_event_results_echo_event_id(self) -> None:
        event = self.factory.conversation_observed()
        event["event_id"] = "BADID"
        results = self.post_events_results([event])
        self.assertEqual("BADID", results[0]["event_id"])
        self.assertIn("status", results[0])
        self.assertIn("warnings", results[0])

    def test_observed_at_offset_is_normalized_to_utc(self) -> None:
        event = self.factory.message_observed(
            "conv-synthetic-1", "m1", "offset timestamp",
            at="2026-10-20T08:00:00+08:00",
        )
        results = self.post_events_results([event])
        self.assertEqual("durable_accepted", results[0]["status"])
        row = self.db_rows("SELECT observed_at, raw_path FROM events")[0]
        self.assertEqual("2026-10-20T00:00:00.000Z", row["observed_at"])
        self.assertTrue(row["raw_path"].startswith("events/2026/10/"))
        self.assertEqual(1, len(self.event_files()))

    def test_naive_timestamp_is_invalid(self) -> None:
        event = self.factory.message_observed(
            "conv-synthetic-1", "m1", "no timezone", at="2026-10-20T00:00:00"
        )
        results = self.post_events_results([event])
        self.assertEqual("invalid", results[0]["status"])
        self.assertEqual(errors.INVALID_OBSERVED_AT, results[0]["error_code"])

    def test_key_and_asset_status_mismatches_are_invalid(self) -> None:
        conversation = self.factory.conversation_observed()
        conversation["payload"]["conversation_key"] = "some-other-key"
        message = self.factory.message_observed("conv-synthetic-1", "m1", "x")
        message["message_ref"] = "different-key"
        asset = self.factory.asset_referenced("conv-synthetic-1", "m1", "asset-1")
        asset["payload"]["status"] = "verified_blob"  # cannot claim bytes in a reference
        results = self.post_events_results([conversation, message, asset])
        self.assertEqual(
            ["invalid", "invalid", "invalid"], [r["status"] for r in results]
        )
        self.assertEqual(
            [
                errors.CONVERSATION_KEY_MISMATCH,
                errors.MESSAGE_KEY_MISMATCH,
                errors.ASSET_STATUS_NOT_ALLOWED,
            ],
            [r["error_code"] for r in results],
        )
        self.assertEqual(0, self.db_count("events"))
        self.assertEqual([], self.event_files())

    def test_unsafe_source_and_event_type_are_invalid(self) -> None:
        bad_source = self.factory.message_observed("conv-synthetic-1", "m1", "x")
        bad_source["source"] = "Bad Source"
        bad_type = self.factory.envelope("Bad-Type", "conv-synthetic-1", None, {})
        results = self.post_events_results([bad_source, bad_type])
        self.assertEqual(["invalid", "invalid"], [r["status"] for r in results])
        self.assertEqual(errors.INVALID_SOURCE, results[0]["error_code"])
        self.assertEqual(errors.INVALID_EVENT_TYPE, results[1]["error_code"])
        self.assertEqual(0, self.db_count("events"))

    def test_non_finite_json_numbers_are_rejected(self) -> None:
        body = b'{"schema_version":1,"events":[{"padding":NaN}]}'
        result = self.client.post("/v1/events", body, token=self.token)
        self.assertEqual(400, result.status)
        self.assertEqual(errors.INVALID_JSON, result.json()["error"]["code"])
        self.assertEqual(0, self.db_count("events"))

    def test_malformed_optional_fields_return_per_event_invalid_not_500(self) -> None:
        bad_title = self.factory.conversation_observed("conv-bad-title")
        bad_title["payload"]["title"] = 12345
        bad_aliases = self.factory.conversation_observed("conv-bad-aliases")
        bad_aliases["payload"]["aliases"] = ["ok", 999]
        good = self.factory.conversation_observed("conv-good")
        results = self.post_events_results([bad_title, bad_aliases, good])
        self.assertEqual(["invalid", "invalid", "durable_accepted"], [r["status"] for r in results])
        self.assertEqual(errors.INVALID_PAYLOAD, results[0]["error_code"])
        self.assertEqual(errors.INVALID_PAYLOAD, results[1]["error_code"])
