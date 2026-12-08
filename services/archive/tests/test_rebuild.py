"""Rebuild index from raw: deterministic IDs, counts and render equivalence."""

from __future__ import annotations

import json
import sqlite3

from cca import errors
from cca.config import ArchiveRoot
from cca.rebuild import rebuild_from_raw
from cca.service import ArchiveService
from cca.storage.raw import canonical_event_bytes

from tests.support import ArchiveTestBase

COMPARE_TABLES = (
    "scopes",
    "conversations",
    "conversation_aliases",
    "conversation_titles",
    "snapshots",
    "events",
    "message_nodes",
    "message_versions",
    "message_edges",
    "blobs",
    "asset_refs",
)


def _table_ids(database_path) -> dict[str, set[str]]:
    connection = sqlite3.connect(str(database_path))
    try:
        result = {}
        for table in COMPARE_TABLES:
            rows = connection.execute(f"SELECT * FROM {table}").fetchall()
            columns = [
                description[0]
                for description in connection.execute(
                    f"SELECT * FROM {table} LIMIT 0"
                ).description
            ]
            key_columns = {
                "scopes": ["id"],
                "conversations": ["id"],
                "conversation_aliases": ["scope_id", "alias"],
                "conversation_titles": ["conversation_id", "observed_at", "title"],
                "snapshots": ["id"],
                "events": ["event_id"],
                "message_nodes": ["id"],
                "message_versions": ["id"],
                "message_edges": ["conversation_id", "parent_node_id", "child_node_id"],
                "blobs": ["sha256"],
                "asset_refs": ["id"],
            }[table]
            indexes = [columns.index(name) for name in key_columns]
            result[table] = {
                tuple(str(row[index]) for index in indexes) for row in rows
            }
        return result
    finally:
        connection.close()


class RebuildTests(ArchiveTestBase):
    def _build_sample_archive(self) -> str:
        conversation_id = None
        events = [
            self.factory.conversation_observed("tmp-9f3a", stable=False, title="Draft"),
            self.factory.message_observed("tmp-9f3a", "m1", "Hello", role="user"),
            self.factory.message_observed(
                "tmp-9f3a", "a1", "wor", parent_key="m1", stream_state="streaming"
            ),
            self.factory.message_observed(
                "tmp-9f3a", "a1", "world", parent_key="m1", stream_state="settled"
            ),
            self.factory.conversation_observed(
                "conv-synthetic-1",
                stable=True,
                title="Synthetic conversation",
                aliases=["tmp-9f3a"],
                visible_message_refs=["m1", "a1"],
            ),
            self.factory.asset_referenced(
                "conv-synthetic-1", "a1", "asset-1", byte_size_hint=11
            ),
            self.factory.envelope(
                "future_event_v9", "conv-synthetic-1", None, {"future": True}
            ),
            self.factory.conversation_observed(
                "conv-synthetic-1",
                stable=True,
                title="Synthetic conversation v2",
                disappeared_message_refs=["m1"],
            ),
        ]
        results = self.post_events_results(events)
        self.assertEqual(
            ["durable_accepted"] * len(events),
            [result["status"] for result in results],
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        return conversation_id

    def test_rebuild_reproduces_ids_and_counts(self) -> None:
        conversation_id = self._build_sample_archive()
        # Upload bytes too: blob files must be re-registered and verified asset
        # bindings restored from the local bindings ledger.
        asset_ref_id = self.db_rows("SELECT id FROM asset_refs")[0]["id"]
        upload = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}", b"hello world",
            token=self.token,
        )
        self.assertEqual(200, upload.status, upload.body[:300])

        self.server.stop()
        output = self.root.parent / "rebuilt.sqlite3"
        report = rebuild_from_raw(self.root, output_db=output)
        self.assertTrue(report["ok"], report["errors"])
        self.assertFalse(report["applied"])
        self.assertEqual(8, report["raw_event_files"])
        self.assertEqual(8, report["replayed_events"])
        self.assertEqual(1, report["registered_blobs"])
        self.assertEqual(1, report["restored_asset_bindings"])

        original_ids = _table_ids(self.root / "index" / "archive.sqlite3")
        rebuilt_ids = _table_ids(output)
        for table in COMPARE_TABLES:
            self.assertEqual(original_ids[table], rebuilt_ids[table], table)

        # Counts match for the same tables.
        for table in COMPARE_TABLES:
            self.assertGreaterEqual(
                len(rebuilt_ids[table]), 1, f"{table} unexpectedly empty"
            )

        # The rebuilt index is usable via the normal service code.
        rebuilt_service = ArchiveService(ArchiveRoot(self.root).root)
        try:
            # ArchiveService always opens the live index, not the rebuild
            # output; open the rebuilt DB directly for render parity below.
            pass
        finally:
            rebuilt_service.close()
        # Render after installing the rebuilt index and compare to original.
        original_markdown = self._render_bytes()
        apply_report = rebuild_from_raw(self.root, apply=True, force=True)
        self.assertTrue(apply_report["ok"], apply_report["errors"])
        self.assertTrue(apply_report["applied"])
        service = ArchiveService(self.root)
        try:
            service.render()
        finally:
            service.close()
        self.assertEqual(original_markdown, self._render_bytes())
        service = ArchiveService(self.root)
        try:
            verify_report = service.verify()
        finally:
            service.close()
        self.assertTrue(verify_report["ok"], verify_report["errors"])
        self.assertEqual(conversation_id, self.db_rows("SELECT id FROM conversations")[0]["id"])

    def _render_bytes(self) -> dict[str, bytes]:
        conversation = self.db_rows("SELECT id, scope_id FROM conversations")[0]
        service = ArchiveService(self.root)
        try:
            service.render()
        finally:
            service.close()
        path = (
            self.root
            / "views"
            / "markdown"
            / conversation["scope_id"]
            / f"{conversation['id']}.md"
        )
        return {path.name: path.read_bytes()}

    def test_rebuild_is_deterministic(self) -> None:
        self._build_sample_archive()
        self.server.stop()
        first = rebuild_from_raw(self.root, output_db=self.root.parent / "rebuild-1.sqlite3")
        second = rebuild_from_raw(self.root, output_db=self.root.parent / "rebuild-2.sqlite3")
        self.assertTrue(first["ok"], first["errors"])
        self.assertTrue(second["ok"], second["errors"])
        ids_first = _table_ids(self.root.parent / "rebuild-1.sqlite3")
        ids_second = _table_ids(self.root.parent / "rebuild-2.sqlite3")
        for table in COMPARE_TABLES:
            self.assertEqual(ids_first[table], ids_second[table], table)

    def test_rebuild_refuses_existing_output_without_force(self) -> None:
        self._build_sample_archive()
        self.server.stop()
        output = self.root.parent / "existing.sqlite3"
        output.write_bytes(b"not a database")
        with self.assertRaises(errors.ArchiveError) as ctx:
            rebuild_from_raw(self.root, output_db=output)
        self.assertEqual(errors.OUTPUT_EXISTS, ctx.exception.code)
        report = rebuild_from_raw(self.root, output_db=output, force=True)
        self.assertTrue(report["ok"], report["errors"])

    def test_rebuild_reports_unreadable_raw(self) -> None:
        self._build_sample_archive()
        self.server.stop()
        corrupt = self.root / "events" / "2026" / "10" / "CORRUPT00000000000000001.json"
        corrupt.write_bytes(b"{this is not json")
        output = self.root.parent / "rebuilt-corrupt.sqlite3"
        report = rebuild_from_raw(self.root, output_db=output)
        self.assertFalse(report["ok"])
        error_codes = {entry["code"] for entry in report["errors"]}
        self.assertIn(errors.RAW_UNREADABLE, error_codes)
        # Readable events were still replayed; raw was not modified.
        self.assertGreaterEqual(report["replayed_events"], 1)
        self.assertTrue(corrupt.is_file())

    def test_failed_apply_preserves_index_and_reports_partial_output(self) -> None:
        self._build_sample_archive()
        self.server.stop()
        archive = ArchiveRoot(self.root)
        original = _table_ids(archive.database_path)
        next(archive.events_dir.rglob("*.json")).write_bytes(b"{")
        report = rebuild_from_raw(self.root, apply=True, force=True)
        self.assertFalse(report["ok"])
        self.assertFalse(report["applied"])
        self.assertEqual(original, _table_ids(archive.database_path))
        self.assertEqual(7, len(_table_ids(report["output_db"])["events"]))

    def test_force_output_cannot_overwrite_live_index(self) -> None:
        self._build_sample_archive()
        self.server.stop()
        index = ArchiveRoot(self.root).database_path
        original = index.read_bytes()
        with self.assertRaises(errors.ArchiveError):
            rebuild_from_raw(self.root, output_db=index, force=True)
        self.assertEqual(original, index.read_bytes())

    def test_rebuild_apply_preserves_existing_pairings(self) -> None:
        self._build_sample_archive()
        self.server.stop()
        report = rebuild_from_raw(self.root, apply=True, force=True)
        self.assertTrue(report["ok"], report["errors"])
        self.assertTrue(report["applied"])
        restarted = ArchiveService(self.root)
        try:
            self.assertIsNotNone(restarted.pairing.authenticate(self.token))
        finally:
            restarted.close()
