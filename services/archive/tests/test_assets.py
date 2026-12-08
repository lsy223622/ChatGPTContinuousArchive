"""AssetRef -> Blob pipeline (contract §2.4, docs/04 §6)."""

from __future__ import annotations

import hashlib
import json
import unittest.mock

from cca import errors

from tests.support import ArchiveTestBase, CliTestBase

CONTENT = b"hello world"          # 11 bytes
OTHER_CONTENT = b"other content!"  # 14 bytes


class AssetReferenceTests(ArchiveTestBase):
    def _create_reference(
        self,
        *,
        asset_key: str = "asset-1",
        byte_size_hint: int | None = len(CONTENT),
        display_name: str = "synthetic-notes.txt",
        conversation_ref: str = "conv-synthetic-1",
        message_key: str = "m1",
    ) -> str:
        events = [
            self.factory.message_observed(
                conversation_ref, message_key, "message text"
            ),
            self.factory.asset_referenced(
                conversation_ref,
                message_key,
                asset_key,
                byte_size_hint=byte_size_hint,
                display_name=display_name,
            ),
        ]
        self.post_events_results(events)
        row = self.db_rows(
            "SELECT id FROM asset_refs WHERE asset_key = ?", (asset_key,)
        )
        self.assertEqual(1, len(row), "asset reference was not projected")
        return row[0]["id"]

    def _upload(self, asset_ref_id: str, data: bytes, **kwargs):
        return self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}", data, token=self.token, **kwargs
        )

    def test_upload_auto_renders_verified_attachment_link(self) -> None:
        asset_ref_id = self._create_reference()
        declared_size = self.db_rows(
            "SELECT byte_size_hint FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]["byte_size_hint"]
        self.service.auto_render = True
        response = self._upload(
            asset_ref_id,
            b"x" * int(declared_size),
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(200, response.status, response.body[:300])
        row = self.db_rows(
            "SELECT conversation_id FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]
        conversation = self.db_rows(
            "SELECT scope_id FROM conversations WHERE id = ?",
            (row["conversation_id"],),
        )[0]
        view = (
            self.service.root.root
            / "views"
            / "markdown"
            / conversation["scope_id"]
            / f"{row['conversation_id']}.md"
        )
        self.assertTrue(view.is_file())
        self.assertIn("已验证备份", view.read_text("utf-8"))

    def test_reference_is_referenced_only_not_backed_up(self) -> None:
        asset_ref_id = self._create_reference()
        row = self.db_rows(
            "SELECT * FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]
        self.assertEqual("referenced_only", row["status"])
        self.assertIsNone(row["blob_sha256"])
        self.assertEqual(0, self.db_count("blobs"))
        self.assertEqual([], self.blob_files())
        status = self.get_json("/v1/status")
        self.assertEqual(1, status["asset_refs"]["referenced_only"])
        self.assertEqual(0, status["asset_refs"]["verified_blob"])
        conversation = self.db_rows("SELECT id FROM conversations")[0]
        markdown = self.read_markdown(conversation["id"])
        self.assertIn("referenced only != backed up", markdown)
        self.assertIn("NOT backed up", markdown)

    def test_cross_scope_upload_is_rejected_without_side_effects(self) -> None:
        """F-03: a token may only mutate AssetRefs owned by its own scope."""
        asset_ref_id = self._create_reference()
        token_a = self.token
        self.rotate_pairing_code()
        self.pair(account_scope="scope-b", client_name="scope-b-client")
        token_b = self.token
        self.assertNotEqual(token_a, token_b)

        cross = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}",
            b"scope-b-bytes",
            token=token_b,
        )
        self.assertEqual(404, cross.status, cross.body[:300])
        self.assertEqual("unknown_asset_ref", cross.json()["error"]["code"])
        row = self.db_rows("SELECT status, blob_sha256 FROM asset_refs WHERE id = ?", (asset_ref_id,))[0]
        self.assertEqual("referenced_only", row["status"])
        self.assertIsNone(row["blob_sha256"])
        self.assertEqual(0, self.db_count("blobs"))
        self.assertEqual([], self.blob_files())

        status_b = self.get_json("/v1/status", token=token_b)
        self.assertEqual(0, status_b["conversations"])
        self.assertEqual(0, status_b["asset_refs"]["total"])
        self.assertEqual("scope-b", status_b["scope"]["label"])
        self.assertEqual(1, status_b["scopes"])

        # A's legitimate upload still works and is counted only in A's status.
        upload = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}", b"hello world", token=token_a
        )
        self.assertEqual(200, upload.status, upload.body[:300])
        self.assertEqual(1, self.db_count("blobs"))
        status_a = self.get_json("/v1/status", token=token_a)
        self.assertEqual(1, status_a["asset_refs"]["verified_blob"])
        self.assertEqual(1, status_a["blobs"])

    def test_upload_verifies_blob(self) -> None:
        asset_ref_id = self._create_reference()
        expected = hashlib.sha256(CONTENT).hexdigest()
        result = self._upload(asset_ref_id, CONTENT)
        self.assertEqual(200, result.status, result.body[:300])
        payload = result.json()
        self.assertEqual("verified_blob", payload["status"])
        self.assertEqual(expected, payload["blob_sha256"])
        self.assertEqual(len(CONTENT), payload["size_bytes"])
        self.assertFalse(payload["duplicate_blob"])
        self.assertIn("verified_at", payload)
        blob_path = (
            self.root / "blobs" / "sha256" / expected[:2] / expected
        )
        self.assertTrue(blob_path.is_file())
        self.assertEqual(CONTENT, blob_path.read_bytes())
        row = self.db_rows(
            "SELECT * FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]
        self.assertEqual("verified_blob", row["status"])
        self.assertEqual(expected, row["blob_sha256"])
        self.assertIsNone(row["last_error_code"])
        blobs = self.db_rows("SELECT * FROM blobs")
        self.assertEqual(1, len(blobs))
        self.assertEqual(len(CONTENT), blobs[0]["size_bytes"])
        self.assertIsNotNone(blobs[0]["verified_at"])

    def test_same_hash_different_refs_share_one_blob(self) -> None:
        first = self._create_reference(asset_key="asset-a")
        second = self._create_reference(asset_key="asset-b", message_key="m2")
        # m2 must exist for the projection; create it.
        self.post_events_results(
            [self.factory.message_observed("conv-synthetic-1", "m2", "second")]
        )
        result_a = self._upload(first, CONTENT)
        result_b = self._upload(second, CONTENT)
        self.assertEqual(200, result_a.status, result_a.body[:200])
        self.assertEqual(200, result_b.status, result_b.body[:200])
        self.assertFalse(result_a.json()["duplicate_blob"])
        self.assertTrue(result_b.json()["duplicate_blob"])
        self.assertEqual(1, self.db_count("blobs"))
        self.assertEqual(1, len(self.blob_files()))
        verified = self.db_rows(
            "SELECT status FROM asset_refs WHERE status = 'verified_blob'"
        )
        self.assertEqual(2, len(verified))

    def test_same_display_name_different_hash_are_separate_blobs(self) -> None:
        first = self._create_reference(asset_key="asset-a", byte_size_hint=14)
        second = self._create_reference(asset_key="asset-b", byte_size_hint=11)
        self.post_events_results(
            [self.factory.message_observed("conv-synthetic-1", "m2", "second")]
        )
        self.assertEqual(200, self._upload(first, OTHER_CONTENT).status)
        self.assertEqual(200, self._upload(second, CONTENT).status)
        self.assertEqual(2, self.db_count("blobs"))
        self.assertEqual(2, len(self.blob_files()))

    def test_size_mismatch_marks_failed_then_retry_succeeds(self) -> None:
        asset_ref_id = self._create_reference(byte_size_hint=len(CONTENT))
        mismatch = self._upload(asset_ref_id, CONTENT + b"!")
        self.assertEqual(409, mismatch.status)
        self.assertEqual(errors.SIZE_MISMATCH, mismatch.json()["error"]["code"])
        row = self.db_rows(
            "SELECT * FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]
        self.assertEqual("failed", row["status"])
        self.assertEqual("size_mismatch", row["last_error_code"])
        self.assertEqual(0, self.db_count("blobs"))
        # A later correctly sized upload may still verify.
        retry = self._upload(asset_ref_id, CONTENT)
        self.assertEqual(200, retry.status, retry.body[:200])
        row = self.db_rows(
            "SELECT * FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]
        self.assertEqual("verified_blob", row["status"])
        self.assertIsNone(row["last_error_code"])

    def test_expected_sha256_header_mismatch_marks_failed_then_retry(self) -> None:
        asset_ref_id = self._create_reference(byte_size_hint=None)
        wrong_sha = hashlib.sha256(OTHER_CONTENT).hexdigest()
        mismatch = self._upload(
            asset_ref_id,
            CONTENT,
            headers={"X-CCA-Expected-SHA256": wrong_sha},
        )
        self.assertEqual(409, mismatch.status)
        self.assertEqual(errors.SHA256_MISMATCH, mismatch.json()["error"]["code"])
        row = self.db_rows(
            "SELECT * FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]
        self.assertEqual("failed", row["status"])
        self.assertEqual("sha256_mismatch", row["last_error_code"])
        retry = self._upload(
            asset_ref_id,
            CONTENT,
            headers={"X-CCA-Expected-SHA256": hashlib.sha256(CONTENT).hexdigest()},
        )
        self.assertEqual(200, retry.status, retry.body[:200])

    def test_empty_body_is_415(self) -> None:
        asset_ref_id = self._create_reference()
        result = self._upload(asset_ref_id, b"")
        self.assertEqual(415, result.status)
        self.assertEqual(errors.EMPTY_BODY, result.json()["error"]["code"])
        self.assertEqual(0, self.db_count("blobs"))

    def test_unknown_asset_ref_is_404(self) -> None:
        result = self._upload("00000000-0000-0000-0000-000000000000", CONTENT)
        self.assertEqual(404, result.status)
        self.assertEqual(errors.UNKNOWN_ASSET_REF, result.json()["error"]["code"])

    def test_missing_asset_ref_query_is_400(self) -> None:
        result = self.client.post("/v1/assets", CONTENT, token=self.token)
        self.assertEqual(400, result.status)
        self.assertEqual(errors.INVALID_REQUEST, result.json()["error"]["code"])

    def test_oversized_upload_is_413(self) -> None:
        asset_ref_id = self._create_reference(byte_size_hint=None)
        with unittest.mock.patch("cca.api.server.ASSET_BODY_LIMIT", 1024):
            result = self._upload(asset_ref_id, b"x" * 2048)
        self.assertEqual(413, result.status)
        self.assertEqual(errors.PAYLOAD_TOO_LARGE, result.json()["error"]["code"])
        self.assertEqual(0, self.db_count("blobs"))
        self.assertEqual([], self.blob_files())

    def test_part_files_are_never_counted_as_blobs(self) -> None:
        asset_ref_id = self._create_reference(byte_size_hint=len(CONTENT))
        self._upload(asset_ref_id, CONTENT + b"!!")
        self.assertEqual([], self.blob_files())
        leftover = [
            path
            for path in (self.root / "incoming").iterdir()
            if path.name.endswith((".part", ".tmp"))
        ]
        self.assertEqual([], leftover)
        report = self.service.verify()
        self.assertTrue(report["ok"], report["errors"])
        self.assertEqual(0, report["counts"].get("blob_files", 0))


class AssetCliTests(CliTestBase):
    def test_assets_list_and_asset_ingest_cli(self) -> None:
        # Build a small archive through the public CLI/HTTP surface.
        init_json = self.root.parent / "init.json"
        self.run_cli(
            "init", "--root", str(self.root), "--json-out", str(init_json),
            check=True,
        )
        pairing_code = json.loads(init_json.read_text("utf-8"))["pairing_code"]
        server_json = self.root.parent / "serve.json"
        port_file = self.root.parent / "port.txt"
        import subprocess
        import sys
        import time
        from tests.support import SRC_DIR, REPO_ROOT
        import os

        env = dict(os.environ)
        env["PYTHONPATH"] = str(SRC_DIR)
        process = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "cca",
                "serve",
                "--root",
                str(self.root),
                "--port",
                "0",
                "--port-file",
                str(port_file),
                "--json-out",
                str(server_json),
            ],
            env=env,
            cwd=str(REPO_ROOT),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(process.terminate)
        from tests.support import HttpClient

        deadline = time.time() + 20
        host_port = ""
        while time.time() < deadline:
            if port_file.is_file():
                host_port = port_file.read_text("utf-8").strip()
                if host_port:
                    break
            time.sleep(0.05)
        self.assertTrue(host_port, "serve did not write the port file")
        port = int(host_port.split(":")[1])
        client = HttpClient(port)
        pair = client.post_json(
            "/v1/pair",
            {"pairing_code": pairing_code, "client_name": "cli-test"},
        )
        self.assertEqual(200, pair.status, pair.body[:300])
        token = pair.json()["token"]
        from tests.support import EventFactory

        factory = EventFactory()
        events = [
            factory.message_observed("conv-synthetic-1", "m1", "hello world"),
            factory.asset_referenced(
                "conv-synthetic-1", "m1", "asset-1", byte_size_hint=11
            ),
        ]
        posted = client.post_json(
            "/v1/events",
            {"schema_version": 1, "events": events},
            token=token,
        )
        self.assertEqual(200, posted.status, posted.body[:300])

        listing = self.root.parent / "assets.json"
        self.run_cli(
            "assets", "list", "--root", str(self.root), "--json-out", str(listing),
            check=True,
        )
        payload = json.loads(listing.read_text("utf-8"))
        self.assertEqual(1, payload["count"])
        self.assertFalse(payload["truncated"])
        asset_ref = payload["asset_refs"][0]
        self.assertEqual("referenced_only", asset_ref["status"])
        self.assertIsNone(asset_ref["blob_sha256"])
        for field in (
            "id",
            "asset_key",
            "conversation_id",
            "message_node_id",
            "status",
            "display_name",
            "mime_hint",
            "byte_size_hint",
            "blob_sha256",
            "last_error_code",
            "created_at",
            "updated_at",
        ):
            self.assertIn(field, asset_ref)

        source_file = self.root.parent / "input.bin"
        source_file.write_bytes(CONTENT)
        ingest_json = self.root.parent / "ingest.json"
        completed = self.run_cli(
            "asset-ingest",
            "--root", str(self.root),
            "--asset-ref", asset_ref["id"],
            "--file", str(source_file),
            "--json-out", str(ingest_json),
            check=True,
        )
        ingested = json.loads(ingest_json.read_text("utf-8"))
        self.assertEqual("verified_blob", ingested["status"])
        self.assertEqual(hashlib.sha256(CONTENT).hexdigest(), ingested["blob_sha256"])
        self.assertIn("verified_blob", completed.stdout)

        filtered = self.root.parent / "assets-verified.json"
        self.run_cli(
            "assets", "list", "--root", str(self.root),
            "--status", "verified_blob", "--json-out", str(filtered),
            check=True,
        )
        self.assertEqual(1, json.loads(filtered.read_text("utf-8"))["count"])
