"""End-to-end CLI smoke tests (subprocesses, ephemeral ports, temp roots)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time

from tests.support import (
    CliTestBase,
    EventFactory,
    HttpClient,
    REPO_ROOT,
    SRC_DIR,
)


class CliWorkflowTests(CliTestBase):
    def _init(self) -> tuple[str, dict]:
        json_out = self.root.parent / "init.json"
        completed = self.run_cli(
            "init", "--root", str(self.root), "--json-out", str(json_out),
            check=True,
        )
        self.assertIn("Pairing code:", completed.stdout)
        return json.loads(json_out.read_text("utf-8"))["pairing_code"], json.loads(
            json_out.read_text("utf-8")
        )

    def _start_server(self, port_file, server_json):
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
        host_port = self.wait_for_port_file(port_file)
        return process, host_port

    def _stop_server(self, process) -> None:
        process.terminate()
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()

    def _seed_events_with_server(self, port: int, pairing_code: str) -> None:
        client = HttpClient(port)
        paired = client.post_json(
            "/v1/pair",
            {"pairing_code": pairing_code, "client_name": "cli-e2e"},
        )
        self.assertEqual(200, paired.status, paired.body[:300])
        token = paired.json()["token"]
        factory = EventFactory()
        events = [
            factory.conversation_observed(
                "conv-synthetic-1", title="Synthetic conversation"
            ),
            factory.message_observed("conv-synthetic-1", "m1", "hello there"),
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
        self.assertTrue(
            all(
                result["status"] == "durable_accepted"
                for result in posted.json()["results"]
            )
        )

    def test_full_cli_workflow(self) -> None:
        pairing_code, init_payload = self._init()
        self.assertTrue(init_payload["created"])
        self.assertEqual(str(self.root.resolve()), init_payload["root"])

        pair_json = self.root.parent / "pair.json"
        self.run_cli(
            "pair", "--root", str(self.root), "--rotate", "--json-out", str(pair_json),
            check=True,
        )
        pairing_code = json.loads(pair_json.read_text("utf-8"))["pairing_code"]

        port_file = self.root.parent / "port.txt"
        server_json = self.root.parent / "server.json"
        process, host_port = self._start_server(port_file, server_json)

        # Port file is plain text "127.0.0.1:<port>"; server info JSON agrees.
        self.assertRegex(host_port, r"^127\.0\.0\.1:\d+$")
        self.assertEqual("127.0.0.1", host_port.split(":")[0])
        port = int(host_port.split(":")[1])
        info = json.loads(server_json.read_text("utf-8"))
        self.assertEqual(port, info["port"])
        self.assertEqual("127.0.0.1", info["host"])

        self._seed_events_with_server(port, pairing_code)

        status_json = self.root.parent / "status.json"
        status_run = self.run_cli(
            "status", "--root", str(self.root), "--json-out", str(status_json),
            check=True,
        )
        self.assertIn("Archive status", status_run.stdout)
        status = json.loads(status_json.read_text("utf-8"))
        self.assertEqual(3, status["events"])
        self.assertEqual(1, status["conversations"])
        self.assertEqual(1, status["message_versions"])
        self.assertEqual(1, status["asset_refs"]["referenced_only"])

        verify_json = self.root.parent / "verify.json"
        verify_run = self.run_cli(
            "verify", "--root", str(self.root), "--json-out", str(verify_json)
        )
        self.assertEqual(0, verify_run.returncode, verify_run.stderr)
        self.assertIn("OK", verify_run.stdout)
        self.assertTrue(json.loads(verify_json.read_text("utf-8"))["ok"])

        render_json = self.root.parent / "render.json"
        render_run = self.run_cli(
            "render", "--root", str(self.root), "--json-out", str(render_json),
            check=True,
        )
        rendered = json.loads(render_json.read_text("utf-8"))
        self.assertEqual(1, rendered["count"])
        view_path = self.root / rendered["rendered"][0]["path"]
        self.assertTrue(view_path.is_file())
        view_text = view_path.read_text("utf-8")
        self.assertIn("hello there", view_text)
        self.assertNotIn("conversation_id:", view_text)
        self.assertIn("views/markdown", render_run.stdout)
        self.assertIn("displayed=1", render_run.stdout)
        self.assertIn("nodes=1", render_run.stdout)

        history_json = self.root.parent / "render-history.json"
        history_run = self.run_cli(
            "render", "--root", str(self.root), "--mode", "history",
            "--json-out", str(history_json), check=True,
        )
        history = json.loads(history_json.read_text("utf-8"))
        history_path = self.root / history["rendered"][0]["path"]
        history_text = history_path.read_text("utf-8")
        self.assertIn("visible_dom_only", history_text)
        self.assertIn("referenced only != backed up", history_text)
        self.assertIn("views/markdown-history", history_run.stdout)

        self._stop_server(process)

    def test_asset_ingest_and_assets_list_cli(self) -> None:
        pairing_code, _ = self._init()
        port_file = self.root.parent / "port.txt"
        server_json = self.root.parent / "server.json"
        process, host_port = self._start_server(port_file, server_json)
        port = int(host_port.split(":")[1])
        self._seed_events_with_server(port, pairing_code)

        list_json = self.root.parent / "list.json"
        self.run_cli(
            "assets", "list", "--root", str(self.root), "--json-out", str(list_json),
            check=True,
        )
        listing = json.loads(list_json.read_text("utf-8"))
        self.assertEqual(1, listing["count"])
        asset_ref = listing["asset_refs"][0]
        self.assertEqual("referenced_only", asset_ref["status"])

        input_file = self.root.parent / "payload.bin"
        input_file.write_bytes(b"hello world")
        ingest_json = self.root.parent / "asset-ingest.json"
        completed = self.run_cli(
            "asset-ingest",
            "--root", str(self.root),
            "--asset-ref", asset_ref["id"],
            "--file", str(input_file),
            "--json-out", str(ingest_json),
            check=True,
        )
        self.assertIn("verified_blob", completed.stdout)
        payload = json.loads(ingest_json.read_text("utf-8"))
        self.assertEqual("verified_blob", payload["status"])

        filtered_json = self.root.parent / "list-verified.json"
        self.run_cli(
            "assets", "list", "--root", str(self.root), "--status", "verified_blob",
            "--json-out", str(filtered_json), check=True,
        )
        filtered = json.loads(filtered_json.read_text("utf-8"))
        self.assertEqual(1, filtered["count"])
        self.assertEqual("verified_blob", filtered["asset_refs"][0]["status"])

        verify_run = self.run_cli("verify", "--root", str(self.root))
        self.assertEqual(0, verify_run.returncode, verify_run.stdout + verify_run.stderr)
        self._stop_server(process)

    def test_render_unknown_conversation_is_stable_cli_error(self) -> None:
        self._init()
        completed = self.run_cli(
            "render",
            "--root", str(self.root),
            "--conversation", "00000000-0000-0000-0000-000000000000",
        )
        self.assertEqual(1, completed.returncode)
        self.assertIn("unknown_conversation", completed.stderr)
        self.assertNotIn("Traceback", completed.stderr)

    def test_rebuild_apply_cli(self) -> None:
        self._init()
        from cca.service import ArchiveService

        service = ArchiveService(self.root)
        try:
            factory = EventFactory()
            for event in (
                factory.conversation_observed("conv-synthetic-1", title="Synthetic"),
                factory.message_observed("conv-synthetic-1", "m1", "hello"),
            ):
                result = service.ingest.ingest_event(event)
                self.assertEqual("durable_accepted", result.status)
        finally:
            service.close()
        json_out = self.root.parent / "rebuild.json"
        completed = self.run_cli(
            "rebuild", "--root", str(self.root), "--apply", "--force",
            "--json-out", str(json_out),
        )
        self.assertEqual(0, completed.returncode, completed.stdout + completed.stderr)
        report = json.loads(json_out.read_text("utf-8"))
        self.assertTrue(report["ok"])
        self.assertTrue(report["applied"])
        self.assertEqual(2, report["replayed_events"])
        render_json = self.root.parent / "render.json"
        self.run_cli(
            "render", "--root", str(self.root), "--json-out", str(render_json),
            check=True,
        )
        self.assertEqual(1, json.loads(render_json.read_text("utf-8"))["count"])
        self.assertEqual(
            0, self.run_cli("verify", "--root", str(self.root)).returncode
        )
