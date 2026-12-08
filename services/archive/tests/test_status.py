"""Status/health payloads: counts only, no content, no filenames, no tokens."""

from __future__ import annotations

import json

from tests.support import ArchiveTestBase, CliTestBase


class StatusTests(ArchiveTestBase):
    def _build_content(self) -> str:
        conversation = self.factory.conversation_observed(
            "conv-synthetic-1", title="Synthetic conversation title"
        )
        message = self.factory.message_observed(
            "conv-synthetic-1", "m1", "private synthetic message body"
        )
        asset = self.factory.asset_referenced(
            "conv-synthetic-1",
            "m1",
            "asset-1",
            display_name="synthetic-notes.txt",
            byte_size_hint=11,
        )
        self.post_events_results([conversation, message, asset])
        return self.db_rows("SELECT id FROM conversations")[0]["id"]

    def test_health_has_contract_fields(self) -> None:
        health = self.client.get("/v1/health")
        self.assertEqual(200, health.status)
        payload = health.json()
        for field in (
            "status",
            "service_version",
            "schema_version",
            "archive_format_version",
            "paired_clients",
            "server_time",
        ):
            self.assertIn(field, payload)
        self.assertEqual("ok", payload["status"])
        self.assertEqual(1, payload["schema_version"])
        self.assertEqual(1, payload["archive_format_version"])
        self.assertEqual(1, payload["paired_clients"])

    def test_status_counts_and_no_content(self) -> None:
        self._build_content()
        status = self.get_json("/v1/status")
        self.assertEqual(1, status["scopes"])
        self.assertEqual(1, status["conversations"])
        self.assertEqual(1, status["message_nodes"])
        self.assertEqual(1, status["message_versions"])
        self.assertEqual(3, status["events"])
        self.assertEqual(1, status["snapshots"])
        self.assertEqual(1, status["paired_clients"])
        self.assertIn("last_event_at", status)
        self.assertIsInstance(status["recent_errors"], list)
        self.assertEqual(
            {
                "total",
                "verified_blob",
                "referenced_only",
                "failed",
                "unavailable",
                "pending",
                "queued",
                "fetching",
                "downloaded_unverified",
                "permission_denied",
                "expired",
                "unknown",
            },
            set(status["asset_refs"].keys()),
        )
        self.assertEqual(1, status["asset_refs"]["referenced_only"])
        self.assertEqual(0, status["asset_refs"]["verified_blob"])
        # No content, titles, filenames, tokens or local paths leak.
        serialized = json.dumps(status)
        for forbidden in (
            "private synthetic message body",
            "Synthetic conversation title",
            "synthetic-notes.txt",
            self.token,
            str(self.root),
            "views/markdown",
            "archive.sqlite3",
        ):
            self.assertNotIn(forbidden, serialized, forbidden)

    def test_status_reflects_verified_asset_counts(self) -> None:
        asset_ref_id = None
        self.post_events_results(
            [
                self.factory.message_observed(
                    "conv-synthetic-1", "m1", "hello world"
                ),
                self.factory.asset_referenced(
                    "conv-synthetic-1",
                    "m1",
                    "asset-1",
                    byte_size_hint=11,
                ),
            ]
        )
        asset_ref_id = self.db_rows("SELECT id FROM asset_refs")[0]["id"]
        upload = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}",
            b"hello world",
            token=self.token,
        )
        self.assertEqual(200, upload.status, upload.body[:300])
        status = self.get_json("/v1/status")
        self.assertEqual(1, status["asset_refs"]["verified_blob"])
        self.assertEqual(0, status["asset_refs"]["referenced_only"])
        self.assertEqual(1, status["blobs"])

    def test_status_is_scoped_to_the_authenticated_token(self) -> None:
        """F-03: one local scope cannot read another scope's counts."""
        self._build_content()
        token_a = self.token
        self.rotate_pairing_code()
        self.pair(account_scope="scope-status-b", client_name="status-b")
        token_b = self.token

        status_a = self.get_json("/v1/status", token=token_a)
        status_b = self.get_json("/v1/status", token=token_b)
        self.assertEqual("scope-status-b", status_b["scope"]["label"])
        self.assertEqual(0, status_b["conversations"])
        self.assertEqual(0, status_b["message_nodes"])
        self.assertEqual(0, status_b["events"])
        self.assertEqual(0, status_b["asset_refs"]["total"])
        self.assertEqual(1, status_b["scopes"])
        self.assertEqual(1, status_a["conversations"])
        self.assertEqual(3, status_a["events"])
        self.assertEqual(1, status_a["asset_refs"]["total"])

    def test_missing_scope_never_falls_back_to_global(self) -> None:
        """R-04: a non-existent scope must yield an empty scoped view, not global."""
        self._build_content()
        global_status = self.service.status()
        missing = self.service.status(scope_id="scope-does-not-exist")
        self.assertGreater(global_status["conversations"], 0)
        self.assertEqual(0, missing["scopes"])
        self.assertEqual(0, missing["conversations"])
        self.assertEqual(0, missing["message_nodes"])
        self.assertEqual(0, missing["events"])
        self.assertEqual(0, missing["asset_refs"]["total"])
        self.assertIsNone(missing["scope"])
        self.assertEqual(True, missing["scope_missing"])

    def test_recent_errors_are_code_only(self) -> None:
        event = self.factory.message_observed("conv-synthetic-1", "m1", "x")
        del event["payload"]["text"]
        self.post_events_results([event])
        # Invalid client events are quarantined client-side, not logged; a
        # storage/injected failure would be.  Assert the shape stays sanitized.
        status = self.get_json("/v1/status")
        for entry in status["recent_errors"]:
            self.assertEqual(
                {"at", "component", "error_code"}, set(entry.keys())
            )


class CliStatusTests(CliTestBase):
    def test_cli_status_json_out(self) -> None:
        self.run_cli("init", "--root", str(self.root), check=True)
        payload_path = self.root.parent / "status.json"
        completed = self.run_cli(
            "status", "--root", str(self.root), "--json-out", str(payload_path),
            check=True,
        )
        payload = json.loads(payload_path.read_text("utf-8"))
        self.assertEqual(str(self.root.resolve()), payload["root"])
        for field in (
            "scopes",
            "conversations",
            "message_nodes",
            "message_versions",
            "events",
            "snapshots",
            "blobs",
            "asset_refs",
            "paired_clients",
        ):
            self.assertIn(field, payload)
        self.assertIn("Archive status", completed.stdout)
