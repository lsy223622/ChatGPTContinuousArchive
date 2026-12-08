"""Shared test support for the CCA archive service.

Everything is offline: temp archive roots, an in-process HTTP server bound to
an ephemeral loopback port, synthetic events only.  No real chats, credentials
or network calls.
"""

from __future__ import annotations

import http.client
import itertools
import json
import os
import random
import shutil
import sqlite3
import string
import subprocess
import sys
import tempfile
import time
import unittest
from dataclasses import dataclass
from pathlib import Path

SERVICES_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = SERVICES_DIR.parent.parent
SRC_DIR = SERVICES_DIR / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from cca.api.server import create_server  # noqa: E402
from cca.lifecycle import init_archive  # noqa: E402
from cca.pairing import PairingService  # noqa: E402
from cca.storage.db import open_database  # noqa: E402

BASE_TIME = "2026-10-20T00:00:00.000Z"
BASE_SECONDS = 0
_ALPHABET = string.digits + string.ascii_uppercase


def random_event_id() -> str:
    return "EVT" + "".join(random.choices(_ALPHABET, k=23))


def observed_at(seconds: float) -> str:
    """Deterministic ISO timestamps derived from a fixed base instant."""
    total_ms = int(round(seconds * 1000))
    hours, rem_ms = divmod(total_ms, 3600 * 1000)
    minutes, rem_ms = divmod(rem_ms, 60 * 1000)
    secs, millis = divmod(rem_ms, 1000)
    return f"2026-10-20T{hours:02d}:{minutes:02d}:{secs:02d}.{millis:03d}Z"


@dataclass
class HttpResult:
    status: int
    headers: dict
    body: bytes

    def json(self):
        if not self.body:
            return None
        return json.loads(self.body.decode("utf-8"))


class HttpClient:
    """Raw-ish http.client helper allowing custom Host/Origin/Content-Length."""

    def __init__(self, port: int, host: str = "127.0.0.1", timeout: float = 20.0) -> None:
        self.port = port
        self.host = host
        self.timeout = timeout

    def request(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        token: str | None = None,
        headers: dict | None = None,
        host_header: str | None = None,
        declared_length: int | None = None,
        origin: str | None = None,
    ) -> HttpResult:
        connection = http.client.HTTPConnection(
            self.host, self.port, timeout=self.timeout
        )
        try:
            connection.putrequest(
                method,
                path,
                skip_host=host_header is not None,
                skip_accept_encoding=True,
            )
            if host_header is not None:
                connection.putheader("Host", host_header)
            if token is not None:
                connection.putheader("Authorization", f"Bearer {token}")
            if origin is not None:
                connection.putheader("Origin", origin)
            if body is None:
                body = b""
            connection.putheader(
                "Content-Length",
                str(len(body) if declared_length is None else declared_length),
            )
            if body:
                connection.putheader("Content-Type", "application/json")
            for key, value in (headers or {}).items():
                connection.putheader(key, value)
            connection.endheaders()
            if body:
                connection.send(body)
            response = connection.getresponse()
            payload = response.read()
            result_headers = {key.lower(): value for key, value in response.getheaders()}
            return HttpResult(response.status, result_headers, payload)
        finally:
            connection.close()

    def get(self, path: str, **kwargs) -> HttpResult:
        return self.request("GET", path, **kwargs)

    def post(self, path: str, body: bytes = b"", **kwargs) -> HttpResult:
        return self.request("POST", path, body=body, **kwargs)

    def post_json(self, path: str, payload: dict, **kwargs) -> HttpResult:
        return self.post(
            path, json.dumps(payload).encode("utf-8"), **kwargs
        )


class EventFactory:
    """Creates synthetic contract-compliant event envelopes."""

    def __init__(self, account_scope: str = "local-profile-1") -> None:
        self.account_scope = account_scope
        self._clock = 0.0

    def tick(self, seconds: float = 1.0) -> str:
        self._clock += seconds
        return observed_at(self._clock)

    def envelope(
        self,
        event_type: str,
        conversation_ref: str,
        message_ref: str | None,
        payload: dict,
        *,
        event_id: str | None = None,
        at: str | None = None,
        source: str = "synthetic_dom",
        provenance: dict | None = None,
        extra: dict | None = None,
    ) -> dict:
        envelope = {
            "schema_version": 1,
            "event_id": event_id or random_event_id(),
            "source": source,
            "account_scope": self.account_scope,
            "event_type": event_type,
            "observed_at": at if at is not None else self.tick(),
            "conversation_ref": conversation_ref,
            "message_ref": message_ref,
            "source_revision": None,
            "payload": payload,
            "provenance": provenance
            if provenance is not None
            else {
                "page_path": "/c/synthetic",
                "capture_method": "dom",
                "adapter_id": "synthetic_dom_v1",
                "extractor_version": "0.1.0",
                "page_visible": True,
            },
        }
        if extra:
            envelope.update(extra)
        return envelope

    def conversation_observed(
        self,
        conversation_ref: str = "conv-synthetic-1",
        *,
        stable: bool = True,
        title: str | None = "Synthetic conversation",
        aliases: list[str] | None = None,
        visible_message_refs: list[str] | None = None,
        disappeared_message_refs: list[str] | None = None,
        completeness: str = "visible_dom_only",
        payload_warnings: list[str] | None = None,
        conversation_key: str | None = None,
        event_id: str | None = None,
        at: str | None = None,
        extra: dict | None = None,
    ) -> dict:
        payload = {
            "conversation_key": conversation_key or conversation_ref,
            "stable": stable,
            "title": title,
            "aliases": aliases or [],
            "completeness": completeness,
            "visible_message_refs": visible_message_refs or [],
            "disappeared_message_refs": disappeared_message_refs or [],
            "warnings": payload_warnings or [],
        }
        return self.envelope(
            "conversation_observed",
            conversation_ref,
            None,
            payload,
            event_id=event_id,
            at=at,
            extra=extra,
        )

    def message_observed(
        self,
        conversation_ref: str,
        message_key: str,
        text: str,
        *,
        role: str = "assistant",
        parent_key: str | None = None,
        stream_state: str = "settled",
        sequence: int | None = None,
        content_kind: str = "text",
        completeness: str = "visible_dom_only",
        message_ref: str | None = None,
        event_id: str | None = None,
        at: str | None = None,
        extra: dict | None = None,
        structure: list | None = None,
        provider_created_at: str | None = None,
        provider_updated_at: str | None = None,
    ) -> dict:
        payload = {
            "message_key": message_key,
            "role": role,
            "text": text,
            "content_kind": content_kind,
            "stream_state": stream_state,
            "parent_key": parent_key,
            "sequence": sequence,
            "completeness": completeness,
            "warnings": [],
        }
        if structure is not None:
            payload["structure"] = structure
        if provider_created_at is not None:
            payload["provider_created_at"] = provider_created_at
        if provider_updated_at is not None:
            payload["provider_updated_at"] = provider_updated_at
        return self.envelope(
            "message_observed",
            conversation_ref,
            message_ref if message_ref is not None else message_key,
            payload,
            event_id=event_id,
            at=at,
            extra=extra,
        )

    def asset_referenced(
        self,
        conversation_ref: str,
        message_key: str,
        asset_key: str,
        *,
        display_name: str | None = "synthetic-notes.txt",
        mime_hint: str | None = "text/plain",
        byte_size_hint: int | None = 42,
        status: str = "referenced_only",
        origin_kind: str = "dom_reference",
        completeness: str = "visible_dom_only",
        event_id: str | None = None,
        at: str | None = None,
        message_ref: str | None = None,
        extra: dict | None = None,
    ) -> dict:
        payload = {
            "asset_key": asset_key,
            "message_key": message_key,
            "display_name": display_name,
            "mime_hint": mime_hint,
            "byte_size_hint": byte_size_hint,
            "status": status,
            "origin_kind": origin_kind,
            "completeness": completeness,
            "warnings": [],
        }
        return self.envelope(
            "asset_referenced",
            conversation_ref,
            message_ref if message_ref is not None else message_key,
            payload,
            event_id=event_id,
            at=at,
            extra=extra,
        )


class PlainTestBase(unittest.TestCase):
    """Temp dir only: no archive initialization, no server."""

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="cca-test-")
        self.root = Path(self.tmpdir) / "archive"
        self.addCleanup(shutil.rmtree, self.tmpdir, True)


class ArchiveTestBase(PlainTestBase):
    """Temp archive root + in-process HTTP server (ephemeral port)."""

    AUTO_PAIR = True

    def setUp(self) -> None:
        super().setUp()
        self.init_info = init_archive(self.root)
        self.pairing_code = self.init_info["pairing_code"]
        self.server = create_server(self.root, port=0)
        self.server.start_in_thread()
        self.port = self.server.port
        self.client = HttpClient(self.port)
        self.service = self.server.service
        self.factory = EventFactory()
        self.token: str | None = None
        self.addCleanup(self._stop_server)
        if self.AUTO_PAIR:
            self.pair()

    def _stop_server(self) -> None:
        try:
            self.server.stop()
        except Exception:  # noqa: BLE001
            pass

    # --- pairing ---------------------------------------------------------------
    def pair(
        self,
        *,
        code: str | None = None,
        account_scope: str = "local-profile-1",
        client_name: str = "test-client",
        expect_status: int = 200,
    ) -> HttpResult:
        result = self.client.post_json(
            "/v1/pair",
            {
                "pairing_code": code if code is not None else self.pairing_code,
                "client_name": client_name,
                "account_scope": account_scope,
            },
        )
        self.assertEqual(expect_status, result.status, result.body[:300])
        if result.status == 200:
            self.token = result.json()["token"]
        return result

    def rotate_pairing_code(self) -> str:
        database = open_database(self.root / "index" / "archive.sqlite3")
        try:
            service = PairingService(self.service.root, database)
            info = service.issue_code(rotate=True)
        finally:
            database.close_all()
        self.pairing_code = info["pairing_code"]
        return self.pairing_code

    def auth(self, **extra) -> dict:
        headers = {"Authorization": f"Bearer {self.token}"}
        headers.update(extra)
        return headers

    # --- event helpers ---------------------------------------------------------
    def post_events(self, events: list[dict], *, token: str | None = None, expect: int = 200):
        result = self.client.post_json(
            "/v1/events",
            {"schema_version": 1, "extension_version": "0.1.0", "events": events},
            token=token if token is not None else self.token,
        )
        self.assertEqual(expect, result.status, result.body[:500])
        return result.json()

    def post_events_results(self, events: list[dict]) -> list[dict]:
        payload = self.post_events(events)
        return payload["results"]

    # --- http helpers ----------------------------------------------------------
    def get_json(self, path: str, *, token: str | None = None, **kwargs):
        if token is None:
            token = self.token
        result = self.client.get(path, token=token, **kwargs)
        self.assertEqual(200, result.status, result.body[:500])
        return result.json()

    # --- database helpers ------------------------------------------------------
    def connect_db(self) -> sqlite3.Connection:
        connection = sqlite3.connect(str(self.root / "index" / "archive.sqlite3"))
        connection.row_factory = sqlite3.Row
        self.addCleanup(connection.close)
        return connection

    def db_rows(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        # Short-lived connection: long-lived handles would block Windows from
        # replacing the index during ``rebuild --apply`` tests.
        connection = sqlite3.connect(str(self.root / "index" / "archive.sqlite3"))
        connection.row_factory = sqlite3.Row
        try:
            return connection.execute(sql, params).fetchall()
        finally:
            connection.close()

    def db_count(self, table: str) -> int:
        return int(self.db_rows(f"SELECT COUNT(*) AS n FROM {table}")[0]["n"])

    def event_files(self) -> list[Path]:
        events_dir = self.root / "events"
        if not events_dir.is_dir():
            return []
        return sorted(path for path in events_dir.rglob("*.json") if path.is_file())

    def snapshot_manifest_files(self) -> list[Path]:
        snapshots_dir = self.root / "sources" / "snapshots"
        if not snapshots_dir.is_dir():
            return []
        return sorted(
            path for path in snapshots_dir.rglob("*.json") if path.is_file()
        )

    def blob_files(self) -> list[Path]:
        blobs_dir = self.root / "blobs" / "sha256"
        if not blobs_dir.is_dir():
            return []
        return sorted(path for path in blobs_dir.rglob("*") if path.is_file())

    def read_markdown(self, conversation_id: str, mode: str = "history") -> str:
        connection = sqlite3.connect(str(self.root / "index" / "archive.sqlite3"))
        connection.row_factory = sqlite3.Row
        try:
            row = connection.execute(
                "SELECT scope_id FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
        finally:
            connection.close()
        self.assertIsNotNone(row)
        scope_id = row["scope_id"]
        # Views are derived: render (idempotently) before reading the file.
        self.service.render(conversation_id, mode=mode)
        view_dir = "markdown" if mode == "readable" else "markdown-history"
        path = self.root / "views" / view_dir / scope_id / f"{conversation_id}.md"
        self.assertTrue(path.is_file(), f"missing markdown view {path}")
        return path.read_text(encoding="utf-8")

    # --- assertions ------------------------------------------------------------
    def assert_results(self, results: list[dict], expected: list[tuple[str, str]]) -> None:
        self.assertEqual(len(expected), len(results), results)
        for result, (status, event_id) in zip(results, expected):
            self.assertEqual(status, result["status"], result)
            if event_id is not None:
                self.assertEqual(event_id, result["event_id"], result)

    def assert_no_stacktrace(self, body: bytes) -> None:
        text = body.decode("utf-8", errors="replace")
        self.assertNotIn("Traceback", text)
        self.assertNotIn('File "', text)


class CliTestBase(unittest.TestCase):
    """Temp dir helper for subprocess CLI tests."""

    def setUp(self) -> None:
        self.tmpdir = tempfile.mkdtemp(prefix="cca-cli-test-")
        self.addCleanup(shutil.rmtree, self.tmpdir, True)
        self.root = Path(self.tmpdir) / "archive"

    def cli_env(self) -> dict:
        env = dict(os.environ)
        existing = env.get("PYTHONPATH", "")
        env["PYTHONPATH"] = str(SRC_DIR) + (os.pathsep + existing if existing else "")
        env.setdefault("PYTHONIOENCODING", "utf-8")
        return env

    def run_cli(
        self,
        *args: str,
        timeout: float = 90.0,
        check: bool = False,
    ) -> subprocess.CompletedProcess:
        command = [sys.executable, "-m", "cca", *args]
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=self.cli_env(),
            cwd=str(REPO_ROOT),
        )
        if check:
            self.assertEqual(
                0,
                completed.returncode,
                f"stdout={completed.stdout}\nstderr={completed.stderr}",
            )
        return completed

    def wait_for_port_file(self, path: Path, *, timeout: float = 20.0) -> str:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if path.is_file():
                text = path.read_text(encoding="utf-8").strip()
                if text:
                    return text
            time.sleep(0.05)
        self.fail(f"port file {path} was not created")
        raise AssertionError("unreachable")
