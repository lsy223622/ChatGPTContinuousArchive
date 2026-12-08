"""Offline integrity verification: raw/index/blob consistency and exit codes."""

from __future__ import annotations

import hashlib
import json

from cca import errors
from cca.storage.raw import canonical_event_bytes

from tests.support import ArchiveTestBase, CliTestBase

CONTENT = b"hello world"


class VerifyTests(ArchiveTestBase):
    def _build_archive(self) -> list[Path]:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-synthetic-1", title="Synthetic conversation"
                ),
                self.factory.message_observed("conv-synthetic-1", "m1", "hello"),
                self.factory.asset_referenced(
                    "conv-synthetic-1", "m1", "asset-1", byte_size_hint=len(CONTENT)
                ),
            ]
        )
        return self.event_files()

    def _upload(self, data: bytes = CONTENT) -> str:
        asset_ref_id = self.db_rows("SELECT id FROM asset_refs")[0]["id"]
        result = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}", data, token=self.token
        )
        self.assertEqual(200, result.status, result.body[:300])
        return result.json()["blob_sha256"]

    def test_fresh_archive_verifies_ok(self) -> None:
        self._build_archive()
        report = self.service.verify()
        self.assertTrue(report["ok"], report["errors"])
        self.assertEqual([], report["errors"])
        names = {check["name"] for check in report["checks"]}
        for expected in (
            "archive_format",
            "database",
            "raw_events",
            "snapshots",
            "blobs",
            "asset_refs",
            "incoming",
            "event_types",
        ):
            self.assertIn(expected, names)
        report_path = self.root / report["report_path"]
        self.assertTrue(report_path.is_file())
        on_disk = json.loads(report_path.read_text("utf-8"))
        self.assertTrue(on_disk["ok"])
        self.assertIn("counts", on_disk)

    def test_referenced_only_is_reported_as_not_backed_up(self) -> None:
        self._build_archive()
        report = self.service.verify()
        self.assertTrue(report["ok"])
        warning_codes = {entry["code"] for entry in report["warnings"]}
        self.assertIn(errors.REFERENCES_NOT_BACKED_UP, warning_codes)
        self.assertEqual(0, report["counts"]["blob_files"])
        self.assertEqual(1, report["counts"]["asset_refs"]["referenced_only"])

    def test_tampered_blob_is_detected(self) -> None:
        self._build_archive()
        digest = self._upload()
        blob_path = self.root / "blobs" / "sha256" / digest[:2] / digest
        self.assertTrue(blob_path.is_file())
        blob_path.write_bytes(b"tampered content")
        report = self.service.verify()
        self.assertFalse(report["ok"])
        error_codes = {entry["code"] for entry in report["errors"]}
        self.assertIn(errors.BLOB_CORRUPT, error_codes)

    def test_missing_blob_is_detected(self) -> None:
        self._build_archive()
        digest = self._upload()
        blob_path = self.root / "blobs" / "sha256" / digest[:2] / digest
        blob_path.unlink()
        report = self.service.verify()
        self.assertFalse(report["ok"])
        error_codes = {entry["code"] for entry in report["errors"]}
        self.assertIn(errors.BLOB_MISSING, error_codes)

    def test_tampered_raw_event_is_detected(self) -> None:
        files = self._build_archive()
        message_file = None
        for file in files:
            data = json.loads(file.read_text("utf-8"))
            if data["event_type"] == "message_observed":
                message_file = file
        self.assertIsNotNone(message_file)
        payload = json.loads(message_file.read_text("utf-8"))
        payload["payload"]["text"] = "tampered text"
        message_file.write_bytes(canonical_event_bytes(payload))
        report = self.service.verify()
        self.assertFalse(report["ok"])
        error_codes = {entry["code"] for entry in report["errors"]}
        self.assertIn(errors.RAW_HASH_MISMATCH, error_codes)

    def test_missing_raw_event_is_detected(self) -> None:
        files = self._build_archive()
        files[0].unlink()
        report = self.service.verify()
        self.assertFalse(report["ok"])
        error_codes = {entry["code"] for entry in report["errors"]}
        self.assertIn(errors.RAW_MISSING, error_codes)

    def test_unindexed_raw_is_a_recovery_warning(self) -> None:
        self._build_archive()
        event = self.factory.message_observed(
            "conv-synthetic-1", "m-recovered", "raw only"
        )
        relative = event["event_id"]
        path = (
            self.root / "events" / "2026" / "10" / f"{relative}.json"
        )
        path.write_bytes(canonical_event_bytes(event))
        report = self.service.verify()
        self.assertTrue(report["ok"], report["errors"])
        warning_codes = {entry["code"] for entry in report["warnings"]}
        self.assertIn(errors.RAW_NOT_INDEXED, warning_codes)

    def test_incoming_temp_files_are_reported(self) -> None:
        self._build_archive()
        temp = self.root / "incoming" / "leftover.part"
        temp.write_bytes(b"partial")
        report = self.service.verify()
        self.assertTrue(report["ok"])
        warning_codes = {entry["code"] for entry in report["warnings"]}
        self.assertIn(errors.INCOMING_TEMP_PRESENT, warning_codes)
        self.assertEqual(1, report["counts"]["incoming_temp_files"])

    def test_report_contains_no_content_or_filenames(self) -> None:
        self._build_archive()
        self._upload()
        report = self.service.verify()
        serialized = json.dumps(report)
        for forbidden in (
            "hello",
            "Synthetic conversation",
            "synthetic-notes.txt",
            self.token,
            str(self.root),
        ):
            self.assertNotIn(forbidden, serialized, forbidden)


class CliVerifyTests(CliTestBase):
    def _init(self) -> str:
        json_out = self.root.parent / "init.json"
        self.run_cli(
            "init", "--root", str(self.root), "--json-out", str(json_out),
            check=True,
        )
        return json.loads(json_out.read_text("utf-8"))["pairing_code"]

    def _ingest_direct(self) -> None:
        from cca.service import ArchiveService
        from tests.support import EventFactory

        factory = EventFactory()
        service = ArchiveService(self.root)
        try:
            for event in (
                factory.conversation_observed("conv-synthetic-1", title="Synthetic"),
                factory.message_observed("conv-synthetic-1", "m1", "hello"),
            ):
                result = service.ingest.ingest_event(
                    event, expected_scope="local-profile-1"
                )
                self.assertEqual("durable_accepted", result.status, result.to_dict())
        finally:
            service.close()

    def test_cli_verify_exit_zero_on_ok_and_writes_json(self) -> None:
        self._init()
        self._ingest_direct()
        json_out = self.root.parent / "verify.json"
        completed = self.run_cli(
            "verify", "--root", str(self.root), "--json-out", str(json_out)
        )
        self.assertEqual(0, completed.returncode, completed.stderr)
        payload = json.loads(json_out.read_text("utf-8"))
        self.assertTrue(payload["ok"])
        self.assertIn("run_id", payload)
        self.assertIn("checks", payload)
        self.assertIn("Verify", completed.stdout)

    def test_cli_verify_exit_two_on_corruption_and_still_writes_json(self) -> None:
        self._init()
        self._ingest_direct()
        # Corrupt a raw event file in place.
        files = sorted((self.root / "events").rglob("*.json"))
        self.assertTrue(files)
        files[0].write_bytes(b'{"tampered": true}')
        json_out = self.root.parent / "verify-bad.json"
        completed = self.run_cli(
            "verify", "--root", str(self.root), "--json-out", str(json_out)
        )
        self.assertEqual(2, completed.returncode)
        self.assertIn("FAILED", completed.stdout)
        payload = json.loads(json_out.read_text("utf-8"))
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])
        self.assertNotIn("Traceback", completed.stdout + completed.stderr)

    def test_cli_verify_corrupt_database_exits_two(self) -> None:
        self._init()
        database_path = self.root / "index" / "archive.sqlite3"
        database_path.write_bytes(b"this is not a sqlite database")
        json_out = self.root.parent / "verify-corrupt.json"
        completed = self.run_cli(
            "verify", "--root", str(self.root), "--json-out", str(json_out)
        )
        self.assertEqual(2, completed.returncode)
        self.assertIn("FAILED", completed.stdout)
        self.assertNotIn("Traceback", completed.stdout + completed.stderr)
        payload = json.loads(json_out.read_text("utf-8"))
        self.assertFalse(payload["ok"])
        codes = {entry["code"] for entry in payload["errors"]}
        self.assertIn(errors.DB_INTEGRITY_FAILED, codes)
