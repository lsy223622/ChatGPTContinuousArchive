"""Offline regression for the desktop host's pipe and archive lifecycle."""

import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services/archive/tests"))
from support import EventFactory, HttpClient


class DesktopHostTests(unittest.TestCase):
    def test_start_pair_stop_restart_and_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            original = base / "初始归档"
            archive = base / "合成归档"
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            url = f"http://127.0.0.1:{port}"
            env = dict(os.environ, APPDATA=str(base), CCA_ARCHIVE_ROOT=str(original),
                       CCA_GUI_PORT=str(port))
            command = [sys.executable, str(Path(__file__).resolve().parents[2] / "gui/winui/host.py")]
            if os.environ.get("CCA_TEST_HOST_EXE"):
                command = [os.environ["CCA_TEST_HOST_EXE"]]

            def start_host():
                return subprocess.Popen(
                    command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    text=True, encoding="utf-8",
                )

            def request(host, action, **values):
                host.stdin.write(json.dumps(dict(action=action, **values)) + "\n")
                host.stdin.flush()
                response = json.loads(host.stdout.readline())
                self.assertNotIn("error", response, response)
                return response

            with start_host() as host:
                self.assertEqual(request(host, "settings")["root"], str(original))
                request(host, "save", root=str(archive), auto_start=False)
                self.assertTrue(request(host, "start")["pairing_code"])
                pairing = request(host, "pair")["pairing_code"]
                self.assertEqual(request(host, "status"), {"conversations": 0, "events": 0})
                client = HttpClient(port)
                factory = EventFactory()
                paired = client.post_json("/v1/pair", {
                    "pairing_code": pairing, "client_name": "winui-test",
                    "account_scope": factory.account_scope,
                })
                self.assertEqual(paired.status, 200)
                events = [
                    factory.conversation_observed(),
                    factory.message_observed("conv-synthetic-1", "msg-001", "WinUI synthetic archive test"),
                ]
                posted = client.post_json("/v1/events", {
                    "schema_version": 1, "extension_version": "0.1.0", "events": events,
                }, token=paired.json()["token"])
                self.assertEqual(posted.status, 200)
                self.assertEqual(request(host, "status"), {"conversations": 1, "events": 2})
                with urlopen(url + "/v1/health", timeout=4) as response:
                    self.assertEqual(response.status, 200)
                with urlopen(url + "/viewer", timeout=4) as response:
                    self.assertEqual(response.status, 200)
                request(host, "stop")
                with self.assertRaises(URLError):
                    urlopen(url + "/v1/health", timeout=2)
                request(host, "start")
                self.assertEqual(request(host, "status"), {"conversations": 1, "events": 2})
                host.stdin.close()
                self.assertEqual(host.wait(timeout=20), 0)
            self.assertTrue((archive / "archive_format.json").is_file())
            self.assertTrue(any((archive / "events").rglob("*.json")))
            self.assertTrue((archive / "index/archive.sqlite3").is_file())
            self.assertTrue(any("WinUI synthetic archive test" in file.read_text("utf-8")
                                for file in (archive / "views/markdown").rglob("*.md")))
            self.assertFalse(original.exists())
            del env["CCA_ARCHIVE_ROOT"]
            with start_host() as host:
                self.assertEqual(request(host, "settings"), {
                    "root": str(archive), "auto_start": False, "port": port,
                })
                host.stdin.close()
                self.assertEqual(host.wait(timeout=20), 0)


if __name__ == "__main__":
    unittest.main()
