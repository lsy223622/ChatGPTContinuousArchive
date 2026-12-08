"""Archive layout, format marker and ``cca init`` behaviour (contract §3)."""

from __future__ import annotations

import json

from cca import ARCHIVE_FORMAT_VERSION, SCHEMA_VERSION, SERVICE_VERSION, errors
from cca.config import ArchiveRoot
from cca.lifecycle import init_archive
from cca.storage.db import open_database

from tests.support import ArchiveTestBase, CliTestBase, PlainTestBase

REQUIRED_TABLES = {
    "scopes",
    "conversations",
    "conversation_aliases",
    "snapshots",
    "events",
    "message_nodes",
    "message_versions",
    "message_edges",
    "blobs",
    "asset_refs",
    "pairings",
    "sync_runs",
    "capability_reports",
    "compatibility_gaps",
    "schema_migrations",
}


class ArchiveLayoutTests(PlainTestBase):
    def test_init_creates_contract_layout(self) -> None:
        result = init_archive(self.root)
        self.assertTrue(result["created"])
        self.assertEqual(ARCHIVE_FORMAT_VERSION, result["archive_format_version"])
        self.assertEqual(SCHEMA_VERSION, result["schema_version"])
        self.assertEqual(SERVICE_VERSION, result["service_version"])
        self.assertIsNotNone(result["pairing_code"])

        for relative in (
            "incoming",
            "events",
            "sources/snapshots",
            "blobs/sha256",
            "index",
            "views/markdown",
            "reports",
            "state",
        ):
            self.assertTrue((self.root / relative).is_dir(), relative)
        self.assertTrue((self.root / "archive_format.json").is_file())
        self.assertTrue((self.root / "index" / "archive.sqlite3").is_file())
        self.assertTrue((self.root / "state" / "pairing.json").is_file())
        self.assertTrue((self.root / "state" / "client-token.json").is_file())

        marker = json.loads((self.root / "archive_format.json").read_text("utf-8"))
        self.assertEqual(ARCHIVE_FORMAT_VERSION, marker["archive_format_version"])
        self.assertEqual(SCHEMA_VERSION, marker["schema_version"])
        self.assertEqual("fixture_only", marker["evidence"])

    def test_state_pairing_json_schema(self) -> None:
        init_archive(self.root)
        state = json.loads((self.root / "state" / "pairing.json").read_text("utf-8"))
        self.assertEqual(1, state["schema_version"])
        self.assertIsInstance(state["failure_timestamps"], list)
        active = state["active"]
        self.assertIsNotNone(active)
        self.assertEqual(64, len(active["code_hash"]))
        self.assertIsNone(active["used_at"])

    def test_state_client_token_placeholder_before_pairing(self) -> None:
        init_archive(self.root)
        token_state = json.loads(
            (self.root / "state" / "client-token.json").read_text("utf-8")
        )
        self.assertEqual(1, token_state["schema_version"])
        self.assertIsNone(token_state["token"])
        self.assertEqual("unpaired", token_state["state"])

    def test_database_required_tables_exist(self) -> None:
        init_archive(self.root)
        database = open_database(self.root / "index" / "archive.sqlite3")
        try:
            rows = database.query_all(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
            names = {row["name"] for row in rows}
        finally:
            database.close_all()
        self.assertTrue(REQUIRED_TABLES.issubset(names), REQUIRED_TABLES - names)
        self.assertIn("schema_migrations", names)

    def test_init_is_idempotent_and_does_not_destroy(self) -> None:
        first = init_archive(self.root)
        marker_before = (self.root / "archive_format.json").read_bytes()
        second = init_archive(self.root)
        self.assertFalse(second["created"])
        self.assertIsNone(second["pairing_code"])
        self.assertTrue(second["pairing_code_pending"])
        self.assertEqual(
            marker_before, (self.root / "archive_format.json").read_bytes()
        )
        self.assertEqual(
            first["archive_format_version"], second["archive_format_version"]
        )

    def test_init_after_consumed_code_issues_new_code(self) -> None:
        from cca.pairing import PairingService

        first = init_archive(self.root)
        database = open_database(self.root / "index" / "archive.sqlite3")
        try:
            pairing = PairingService(ArchiveRoot(self.root), database)
            pairing.pair(
                pairing_code=first["pairing_code"],
                account_scope="local-profile-1",
                client_name="test",
            )
        finally:
            database.close_all()
        second = init_archive(self.root)
        self.assertFalse(second["created"])
        self.assertIsNotNone(second["pairing_code"])
        self.assertNotEqual(first["pairing_code"], second["pairing_code"])

    def test_unsupported_archive_format_is_rejected(self) -> None:
        init_archive(self.root)
        marker_path = self.root / "archive_format.json"
        marker = json.loads(marker_path.read_text("utf-8"))
        marker["archive_format_version"] = 99
        marker_path.write_text(json.dumps(marker), encoding="utf-8")
        with self.assertRaises(errors.ArchiveError) as ctx:
            init_archive(self.root)
        self.assertEqual(errors.ARCHIVE_FORMAT_UNSUPPORTED, ctx.exception.code)


class ArchivePathsTests(ArchiveTestBase):
    def test_events_and_snapshot_paths_follow_contract(self) -> None:
        conversation = self.factory.conversation_observed()
        message = self.factory.message_observed("conv-synthetic-1", "m1", "hello")
        self.post_events_results([conversation, message])
        files = self.event_files()
        self.assertEqual(2, len(files))
        for file in files:
            self.assertRegex(
                file.as_posix(), r"/events/2026/10/[A-Za-z0-9_-]{8,128}\.json$"
            )
        manifests = self.snapshot_manifest_files()
        self.assertEqual(1, len(manifests))
        self.assertRegex(
            manifests[0].as_posix(),
            r"/sources/snapshots/synthetic_dom/[0-9a-f-]{36}/[0-9a-f-]{36}/"
            r"[0-9a-f-]{36}\.json$",
        )
        blob_root = self.root / "blobs" / "sha256"
        self.assertTrue(blob_root.is_dir())


class CliInitTests(CliTestBase):
    def test_cli_init_writes_json_and_prints_pairing_code(self) -> None:
        json_out = self.root.parent / "init.json"
        completed = self.run_cli(
            "init", "--root", str(self.root), "--json-out", str(json_out), check=True
        )
        self.assertIn("Pairing code:", completed.stdout)
        payload = json.loads(json_out.read_text("utf-8"))
        self.assertTrue(payload["created"])
        self.assertEqual(str(self.root.resolve()), payload["root"])
        self.assertEqual(ARCHIVE_FORMAT_VERSION, payload["archive_format_version"])
        self.assertRegex(payload["pairing_code"], r"^[A-Z2-9]{4}-[A-Z2-9]{4}$")
        self.assertIn(payload["pairing_code"], completed.stdout)

    def test_cli_reinit_is_idempotent(self) -> None:
        self.run_cli("init", "--root", str(self.root), check=True)
        json_out = self.root.parent / "init2.json"
        completed = self.run_cli(
            "init", "--root", str(self.root), "--json-out", str(json_out), check=True
        )
        payload = json.loads(json_out.read_text("utf-8"))
        self.assertFalse(payload["created"])
        self.assertTrue(payload["pairing_code_pending"])
        self.assertIn("already initialized", completed.stdout.lower())

    def test_cli_status_on_missing_root_uses_error_code(self) -> None:
        completed = self.run_cli("status", "--root", str(self.root))
        self.assertEqual(1, completed.returncode)
        self.assertIn("archive_not_initialized", completed.stderr)
        self.assertNotIn("Traceback", completed.stderr)

    def test_cli_init_force_reissues_pairing_code(self) -> None:
        self.run_cli("init", "--root", str(self.root), check=True)
        json_out = self.root.parent / "init-force.json"
        completed = self.run_cli(
            "init", "--root", str(self.root), "--force", "--json-out", str(json_out),
            check=True,
        )
        payload = json.loads(json_out.read_text("utf-8"))
        self.assertFalse(payload["created"])
        self.assertRegex(payload["pairing_code"], r"^[A-Z2-9]{4}-[A-Z2-9]{4}$")
        self.assertTrue(payload["pairing_code_rotated"])
        self.assertIn(payload["pairing_code"], completed.stdout)
