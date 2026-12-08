#!/usr/bin/env python3
"""Self-tests for the CCA synthetic chat harness (stdlib unittest, offline).

Run from the repository root::

    python tests/harness/run_tests.py

The suite starts the harness in-process on an ephemeral loopback port and drives
it over real HTTP exactly like an automation client would. It proves fixture
behavior only (``fixture_passed``): page/model/control/API/DOM-contract and
fixture-serving semantics. It does NOT prove real ChatGPT compatibility, real
session capture, browser rendering or extension behavior (those are tested by
``packages/extension`` and, when a browser channel is available, ``tests/e2e``).
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
TESTS_DIR = HERE.parent
REPO_ROOT = TESTS_DIR.parent
FIXTURES_DIR = TESTS_DIR / "fixtures"
PAGE_DIR = HERE / "web"
ATTACHMENTS_MANIFEST = FIXTURES_DIR / "attachments" / "manifest.json"

if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from harness.model import COMMAND_NAMES, UNSUPPORTED_DETAILS  # noqa: E402
from harness.scenarios import SCENARIO_NAMES  # noqa: E402
from harness.server import MAX_CONTROL_BODY_BYTES, running_harness  # noqa: E402

HTTP_TIMEOUT = 15

# Module-level in-process server shared by every HTTP test class.
_SERVER_CONTEXT = None
SERVER = None
BASE_URL = ""
PORT = 0


def setUpModule() -> None:  # noqa: N802 (unittest naming)
    global _SERVER_CONTEXT, SERVER, BASE_URL, PORT
    _SERVER_CONTEXT = running_harness(port=0)
    SERVER, httpd, BASE_URL = _SERVER_CONTEXT.__enter__()
    PORT = httpd.server_address[1]


def tearDownModule() -> None:  # noqa: N802
    global _SERVER_CONTEXT
    if _SERVER_CONTEXT is not None:
        _SERVER_CONTEXT.__exit__(None, None, None)
        _SERVER_CONTEXT = None


# --------------------------------------------------------------- HTTP helpers
def http_request(
    method: str,
    path: str,
    payload: object | None = None,
    *,
    base_url: str | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    url = (base_url or BASE_URL) + path
    body = None
    request_headers = {"Accept": "application/json"}
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        request_headers["Content-Type"] = "application/json"
    if headers:
        request_headers.update(headers)
    request = urllib.request.Request(url, data=body, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def parse_json(raw: bytes) -> object | None:
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None


def raw_http(
    method: str,
    path: str,
    *,
    host: str | None = None,
    origin: str | None = None,
    body: bytes | None = None,
    extra_headers: dict[str, str] | None = None,
    port: int | None = None,
) -> tuple[int, dict[str, str], bytes]:
    """Low-level request so tests can control Host/Origin headers exactly."""
    connection = http.client.HTTPConnection("127.0.0.1", port or PORT, timeout=HTTP_TIMEOUT)
    try:
        connection.putrequest(method, path, skip_host=host is not None, skip_accept_encoding=True)
        if host is not None:
            connection.putheader("Host", host)
        if origin is not None:
            connection.putheader("Origin", origin)
        headers = dict(extra_headers or {})
        if body is not None:
            headers.setdefault("Content-Type", "application/json")
            headers["Content-Length"] = str(len(body))
        for name, value in headers.items():
            connection.putheader(name, value)
        connection.endheaders()
        if body is not None:
            connection.send(body)
        response = connection.getresponse()
        payload = response.read()
        return response.status, dict(response.getheaders()), payload
    finally:
        connection.close()


def load_manifest() -> dict:
    return json.loads(ATTACHMENTS_MANIFEST.read_text(encoding="utf-8"))


def manifest_entry(key: str) -> dict:
    for entry in load_manifest()["files"]:
        if entry["key"] == key:
            return entry
    raise AssertionError(f"fixture key not found in manifest: {key}")


def fixture_generator_module():
    """Import tests/fixtures/generate.py without leaving it on sys.path permanently."""
    fixtures = str(FIXTURES_DIR)
    added = fixtures not in sys.path
    if added:
        sys.path.insert(0, fixtures)
    try:
        import generate  # noqa: PLC0415 (local import on purpose)

        return generate
    finally:
        if added:
            try:
                sys.path.remove(fixtures)
            except ValueError:  # pragma: no cover
                pass


# ------------------------------------------------------------- base test case
class HarnessHTTPTestCase(unittest.TestCase):
    """Shared helpers; each test starts from a fully reset harness."""

    maxDiff = 4000

    def setUp(self) -> None:
        status, _headers, body = http_request("POST", "/control/reset", {})
        self.assertEqual(status, 200, body[:500])

    # -- request helpers ---------------------------------------------------
    def request_json(self, method: str, path: str, payload: object | None = None, *, headers=None):
        status, response_headers, body = http_request(method, path, payload, headers=headers)
        parsed = parse_json(body)
        return status, response_headers, parsed, body

    def get_json(self, path: str, *, status: int = 200) -> dict:
        actual, _headers, parsed, body = self.request_json("GET", path)
        self.assertEqual(actual, status, body[:800])
        self.assertIsInstance(parsed, dict, body[:800])
        return parsed

    def post_command(self, command: str, args: dict | None = None, *, tab: str = "tab-test") -> dict:
        status, _headers, parsed, body = self.request_json(
            "POST",
            "/control/command",
            {"tab": tab, "command": command, "args": args or {}},
        )
        self.assertEqual(status, 200, body[:800])
        self.assertIsInstance(parsed, dict, body[:800])
        self.assertTrue(parsed.get("ok"), parsed)
        return parsed

    def post_command_error(
        self, command: object, args: object = None, *, tab: str = "tab-test", expected_status: int = 400
    ) -> dict:
        status, _headers, parsed, body = self.request_json(
            "POST",
            "/control/command",
            {"tab": tab, "command": command, "args": args if args is not None else {}},
        )
        self.assertEqual(status, expected_status, body[:800])
        self.assertIsInstance(parsed, dict, body[:800])
        self.assertFalse(parsed.get("ok"), parsed)
        self.assertIn("error", parsed)
        return parsed

    def state(self, tab: str = "tab-test") -> dict:
        return self.get_json(f"/control/state?tab={tab}")

    def message_by_id(self, state: dict, message_id: str) -> dict:
        for message in state["messages"]:
            if message["id"] == message_id:
                return message
        raise AssertionError(f"message id not found: {message_id}")


# -------------------------------------------------------------- health/state
class HealthAndStateTests(HarnessHTTPTestCase):
    def test_health_contract(self) -> None:
        status, headers, parsed, body = self.request_json("GET", "/health")
        self.assertEqual(status, 200, body[:500])
        assert parsed is not None
        self.assertEqual(parsed["status"], "ok")
        self.assertEqual(parsed["service"], "cca-synthetic-harness")
        self.assertTrue(parsed["synthetic_only"])
        self.assertEqual(parsed["host"], "127.0.0.1")
        self.assertEqual(parsed["port"], PORT)
        self.assertEqual(parsed["evidence_label"], "fixture_passed")
        self.assertEqual(sorted(parsed["commands"]), sorted(COMMAND_NAMES))
        self.assertEqual(sorted(parsed["scenarios"]), sorted(SCENARIO_NAMES))
        self.assertIn("tab_count", parsed)
        self.assertTrue(parsed["assets_available"])
        self.assertEqual(headers.get("X-Synthetic-Harness"), "true")
        self.assertIn("application/json", headers.get("Content-Type", ""))

    def test_default_state_contract(self) -> None:
        state = self.state()
        self.assertEqual(state["revision"], 0)
        self.assertTrue(state["synthetic"])
        conversation = state["conversation"]
        self.assertEqual(conversation["key"], "conv-synthetic-1")
        self.assertTrue(conversation["stable"])
        self.assertIsInstance(conversation["title"], str)
        self.assertTrue(conversation["title"])
        self.assertEqual(conversation["aliases"], [])
        self.assertEqual(conversation["route"], "/c/conv-synthetic-1")
        self.assertEqual(len(state["messages"]), 2)
        first, second = state["messages"]
        self.assertEqual((first["id"], first["role"], first["parent_id"]), ("synthetic-m1", "user", None))
        self.assertEqual((second["id"], second["role"], second["parent_id"]), ("synthetic-m2", "assistant", "synthetic-m1"))
        for message in state["messages"]:
            self.assertEqual(message["stream_state"], "complete")
            self.assertFalse(message["hidden"])
            self.assertEqual(message["attachments"], [])
        self.assertFalse(state["unsupported_markup"])
        self.assertIsNone(state["unsupported_details"])
        self.assertEqual(state["visible_count"], 2)
        self.assertEqual(state["hidden_count"], 0)
        self.assertEqual(state["message_count"], 2)

    def test_state_and_control_state_serve_same_model(self) -> None:
        self.post_command("append_user_message", {"text": "Synthetic state comparison."})
        control = self.get_json("/control/state?tab=tab-test")
        plain = self.get_json("/state?tab=tab-test")
        self.assertTrue(plain["ok"])
        for key in ("revision", "conversation", "messages", "hidden_count", "visible_count", "unsupported_markup"):
            self.assertEqual(plain[key], control[key], key)
        self.assertEqual(plain["tab"], "tab-test")

    def test_polling_since_revision_short_circuit(self) -> None:
        state = self.state()
        unchanged = self.get_json(f"/state?tab=tab-test&since={state['revision']}")
        self.assertTrue(unchanged["unchanged"])
        self.assertEqual(unchanged["revision"], state["revision"])
        self.assertNotIn("messages", unchanged)
        self.post_command("append_user_message", {"text": "Synthetic polling change."})
        changed = self.get_json(f"/state?tab=tab-test&since={state['revision']}")
        self.assertFalse(changed["unchanged"])
        self.assertEqual(changed["revision"], state["revision"] + 1)
        self.assertIn("messages", changed)


# ----------------------------------------------------------------- streaming
class StreamingTests(HarnessHTTPTestCase):
    def test_stream_five_full_text_updates_then_settle(self) -> None:
        appended = self.post_command("append_user_message", {"text": "Synthetic streaming question."})
        self.assertEqual(appended["parent_id"], "synthetic-m2")
        user_id = appended["message_id"]
        started = self.post_command("start_assistant_message", {})
        assistant_id = started["message_id"]
        self.assertEqual(started["stream_state"], "streaming")
        self.assertEqual(started["parent_id"], user_id)

        state = self.state()
        self.assertEqual(state["revision"], 2)
        self.assertEqual(state["streaming_count"], 1)
        self.assertEqual({m["id"] for m in state["messages"]}, {"synthetic-m1", "synthetic-m2", user_id, assistant_id})

        final_text = ""
        for update in range(1, 6):
            final_text = "Synthetic partial " + " ".join(f"chunk-{index}" for index in range(1, update + 1))
            response = self.post_command(
                "update_assistant_message", {"id": assistant_id, "text": final_text}
            )
            self.assertEqual(response["text_length"], len(final_text))
            state = self.state()
            message = self.message_by_id(state, assistant_id)
            # Full current text is stored on every update; never concatenated by the server.
            self.assertEqual(message["text"], final_text)
            self.assertEqual(message["stream_state"], "streaming")
            self.assertEqual(state["revision"], 2 + update)

        settled = self.post_command("settle_assistant_message", {"id": assistant_id})
        self.assertEqual(settled["stream_state"], "complete")
        self.assertEqual(settled["revision"], 8)
        state = self.state()
        message = self.message_by_id(state, assistant_id)
        self.assertEqual(message["text"], final_text)
        self.assertEqual(message["stream_state"], "complete")
        self.assertEqual(state["streaming_count"], 0)
        self.assertEqual(len(state["messages"]), 4)

    def test_streaming_commands_validate_arguments(self) -> None:
        append = self.post_command("append_user_message", {"text": "Synthetic validation question."})
        user_id = append["message_id"]
        start = self.post_command("start_assistant_message", {"id": "synthetic-stream-check"})
        assistant_id = start["message_id"]

        self.post_command_error("update_assistant_message", {"id": "synthetic-missing", "text": "x"}, expected_status=404)
        missing_text = self.post_command_error("update_assistant_message", {"id": assistant_id})
        self.assertEqual(missing_text["error"]["code"], "invalid_argument")
        self.post_command("settle_assistant_message", {"id": assistant_id})
        not_streaming = self.post_command_error("update_assistant_message", {"id": assistant_id, "text": "x"}, expected_status=409)
        self.assertEqual(not_streaming["error"]["code"], "not_streaming")
        not_assistant = self.post_command_error(
            "update_assistant_message", {"id": user_id, "text": "x"}, expected_status=409
        )
        self.assertEqual(not_assistant["error"]["code"], "not_assistant_message")
        no_stream = self.post_command_error("settle_assistant_message", {}, expected_status=409)
        self.assertEqual(no_stream["error"]["code"], "no_streaming_message")
        self.post_command_error("set_message_state", {"id": assistant_id, "stream_state": "exploded"})


# ------------------------------------------------------- edit / regenerate
class EditRegenerateTests(HarnessHTTPTestCase):
    def test_edit_user_message_replaces_full_text_keeps_id(self) -> None:
        append = self.post_command("append_user_message", {"text": "Synthetic original question.", "id": "synthetic-edit-u1"})
        self.assertEqual(append["message_id"], "synthetic-edit-u1")
        self.post_command(
            "edit_user_message",
            {"id": "synthetic-edit-u1", "new_text": "Synthetic edited question with new text."},
        )
        state = self.state()
        message = self.message_by_id(state, "synthetic-edit-u1")
        self.assertEqual(message["role"], "user")
        self.assertEqual(message["text"], "Synthetic edited question with new text.")
        self.assertEqual(len([m for m in state["messages"] if m["id"] == "synthetic-edit-u1"]), 1)

    def test_regenerate_creates_sibling_branch_with_same_parent(self) -> None:
        self.post_command("append_user_message", {"text": "Synthetic branch question.", "id": "synthetic-branch-u1"})
        self.post_command("start_assistant_message", {"id": "synthetic-branch-a1", "parent_id": "synthetic-branch-u1"})
        self.post_command("update_assistant_message", {"id": "synthetic-branch-a1", "text": "Synthetic first reply."})
        self.post_command("settle_assistant_message", {"id": "synthetic-branch-a1"})
        self.post_command(
            "regenerate_assistant_message",
            {"parent_id": "synthetic-branch-u1", "new_id": "synthetic-branch-a2", "text": "Synthetic regenerated reply."},
        )
        state = self.state()
        children = [message for message in state["messages"] if message["parent_id"] == "synthetic-branch-u1"]
        self.assertEqual([child["id"] for child in children], ["synthetic-branch-a1", "synthetic-branch-a2"])
        self.assertTrue(all(child["role"] == "assistant" for child in children))
        self.assertEqual(children[0]["text"], "Synthetic first reply.")
        self.assertEqual(children[1]["text"], "Synthetic regenerated reply.")
        duplicate = self.post_command_error(
            "regenerate_assistant_message", {"parent_id": "synthetic-branch-u1", "new_id": "synthetic-branch-a2"},
            expected_status=409,
        )
        self.assertEqual(duplicate["error"]["code"], "duplicate_message_id")


# ------------------------------------------------- provisional ids / tabs
class ProvisionalAndTabsTests(HarnessHTTPTestCase):
    def test_temporary_id_promoted_records_alias_and_keeps_messages(self) -> None:
        temporary = self.post_command(
            "set_conversation",
            {"id": "tmp-synthetic-provisional", "stable": False, "title": "Synthetic provisional"},
        )
        self.assertTrue(temporary["messages_cleared"])
        conversation = temporary["conversation"]
        self.assertEqual(conversation["route"], "/c/tmp-synthetic-provisional")
        self.assertFalse(conversation["stable"])
        append = self.post_command("append_user_message", {"text": "Synthetic provisional question."})
        start = self.post_command("start_assistant_message", {})
        self.post_command("update_assistant_message", {"id": start["message_id"], "text": "Synthetic provisional reply."})
        self.post_command("settle_assistant_message", {"id": start["message_id"]})
        self.assertEqual(self.state()["message_count"], 2)

        promoted = self.post_command(
            "set_conversation",
            {"id": "conv-synthetic-provisional", "stable": True, "title": "Synthetic promoted"},
        )
        self.assertTrue(promoted["promoted"])
        self.assertFalse(promoted["messages_cleared"])
        state = self.state()
        self.assertEqual(state["conversation"]["key"], "conv-synthetic-provisional")
        self.assertTrue(state["conversation"]["stable"])
        self.assertEqual(state["conversation"]["aliases"], ["tmp-synthetic-provisional"])
        self.assertEqual(state["conversation"]["route"], "/c/conv-synthetic-provisional")
        self.assertEqual(state["message_count"], 2)
        self.assertEqual(state["messages"][0]["id"], append["message_id"])
        self.assertEqual(state["messages"][0]["parent_id"], None)

    def test_navigating_to_different_stable_conversation_clears_messages(self) -> None:
        navigated = self.post_command(
            "set_conversation", {"id": "conv-synthetic-other", "stable": True, "title": "Synthetic other"}
        )
        self.assertTrue(navigated["messages_cleared"])
        self.assertEqual(navigated["conversation"]["aliases"], [])
        self.assertEqual(self.state()["message_count"], 0)

    def test_invalid_conversation_ids_rejected(self) -> None:
        stable_tmp = self.post_command_error(
            "set_conversation", {"id": "tmp-synthetic-x", "stable": True}
        )
        self.assertEqual(stable_tmp["error"]["code"], "invalid_conversation_id")
        unstable_stable = self.post_command_error(
            "set_conversation", {"id": "conv-synthetic-x", "stable": False}
        )
        self.assertEqual(unstable_stable["error"]["code"], "invalid_temporary_id")
        self.post_command_error("set_conversation", {"id": "conv-synthetic-x"})
        self.post_command_error("set_conversation", {"id": "bad id with spaces", "stable": True})

    def test_two_tabs_are_isolated_with_identical_text(self) -> None:
        shared_text = "Identical synthetic text in two tabs."
        self.post_command("reset", {"seed": "tab-a"}, tab="tab-a")
        self.post_command("set_conversation", {"id": "conv-synthetic-a", "stable": True, "title": "Tab A"}, tab="tab-a")
        self.post_command("append_user_message", {"text": shared_text}, tab="tab-a")
        self.post_command("reset", {"seed": "tab-b"}, tab="tab-b")
        self.post_command("set_conversation", {"id": "conv-synthetic-b", "stable": True, "title": "Tab B"}, tab="tab-b")
        self.post_command("append_user_message", {"text": shared_text}, tab="tab-b")

        state_a = self.state("tab-a")
        state_b = self.state("tab-b")
        self.assertEqual(state_a["conversation"]["key"], "conv-synthetic-a")
        self.assertEqual(state_b["conversation"]["key"], "conv-synthetic-b")
        self.assertNotEqual(state_a["conversation"]["key"], state_b["conversation"]["key"])
        self.assertEqual([message["text"] for message in state_a["messages"]], [shared_text])
        self.assertEqual([message["text"] for message in state_b["messages"]], [shared_text])
        self.assertEqual(len(state_a["messages"]), len(state_b["messages"]))
        # same ids are fine because the conversations differ; never merged by text.
        self.assertNotEqual(state_a["conversation"]["key"], state_b["conversation"]["key"])
        self.assertEqual(self.get_json("/control/state?tab=tab-a")["messages"][0]["text"], shared_text)


# ------------------------------------------------------ visibility / markup
class VisibilityAndMarkupTests(HarnessHTTPTestCase):
    def _append_four_messages(self) -> list[str]:
        ids = []
        for index in range(1, 3):
            appended = self.post_command(
                "append_user_message", {"text": f"Synthetic visibility question {index}.", "id": f"synthetic-vis-{index}"}
            )
            ids.append(appended["message_id"])
        return ids

    def test_hide_older_messages_keeps_hidden_model_entries(self) -> None:
        self._append_four_messages()
        state = self.state()
        self.assertEqual(state["message_count"], 4)
        self.post_command("hide_older_messages", {"count": 2})
        state = self.state()
        self.assertEqual(state["message_count"], 4)
        self.assertEqual(state["visible_count"], 2)
        self.assertEqual(state["hidden_count"], 2)
        self.assertEqual([message["hidden"] for message in state["messages"]], [True, True, False, False])
        self.assertEqual(state["messages"][0]["text"], "Hello from the synthetic harness. All content on this page is fictional.")
        self.post_command_error("hide_older_messages", {"count": 99})
        self.post_command_error("hide_older_messages", {"count": -1})

    def test_show_older_messages_restores_visibility(self) -> None:
        self._append_four_messages()
        self.post_command("hide_older_messages", {"count": 1})
        self.assertEqual(self.state()["hidden_count"], 3)
        self.post_command("show_older_messages", {})
        state = self.state()
        self.assertEqual(state["hidden_count"], 0)
        self.assertEqual(state["visible_count"], 4)
        self.assertTrue(all(not message["hidden"] for message in state["messages"]))

    def test_unsupported_markup_flag_and_details_in_state(self) -> None:
        before = self.state()
        self.assertFalse(before["unsupported_markup"])
        self.assertIsNone(before["unsupported_details"])
        response = self.post_command("toggle_unsupported_markup", {"enabled": True})
        self.assertTrue(response["unsupported_markup"])
        state = self.state()
        self.assertTrue(state["unsupported_markup"])
        details = state["unsupported_details"]
        self.assertIsInstance(details, dict)
        self.assertEqual(details["sample_text"], UNSUPPORTED_DETAILS["sample_text"])
        self.assertIn("<script>", details["sample_text"])
        self.assertIn("<img", details["sample_text"])
        self.assertEqual(details["unknown_element_tag"], "cca-unknown-rich-text")
        self.assertIn("asset_key", details["extra_attachment"])
        self.assertEqual(state["message_count"], before["message_count"])
        self.post_command("toggle_unsupported_markup", {"enabled": False})
        self.assertFalse(self.state()["unsupported_markup"])
        self.post_command_error("toggle_unsupported_markup", {"enabled": "yes"})


# --------------------------------------------------------------- attachments
class AttachmentTests(HarnessHTTPTestCase):
    def test_attach_reference_from_fixture_manifest(self) -> None:
        entry = manifest_entry("hello-text")
        start = self.post_command("start_assistant_message", {"id": "synthetic-attach-m1"})
        self.assertEqual(start["parent_id"], "synthetic-m1")
        response = self.post_command(
            "attach_reference",
            {
                "message_id": "synthetic-attach-m1",
                "asset": {
                    "asset_key": entry["key"],
                    "filename": entry["filename"],
                    "mime": entry["mime"],
                    "size": entry["size"],
                },
            },
        )
        self.assertEqual(response["attachment_count"], 1)
        state = self.state()
        message = self.message_by_id(state, "synthetic-attach-m1")
        self.assertEqual(len(message["attachments"]), 1)
        attachment = message["attachments"][0]
        self.assertEqual(attachment["asset_key"], "hello-text")
        self.assertEqual(attachment["filename"], "hello.txt")
        self.assertEqual(attachment["mime"], "text/plain")
        self.assertEqual(attachment["size"], entry["size"])

    def test_attach_reference_by_asset_key_and_unknown_key(self) -> None:
        self.post_command("start_assistant_message", {"id": "synthetic-attach-m2"})
        response = self.post_command(
            "attach_reference", {"message_id": "synthetic-attach-m2", "asset_key": "tiny-png"}
        )
        self.assertEqual(response["attachment"]["filename"], "tiny-synthetic.png")
        unknown = self.post_command_error(
            "attach_reference", {"message_id": "synthetic-attach-m2", "asset_key": "not-a-fixture"}, expected_status=404
        )
        self.assertEqual(unknown["error"]["code"], "unknown_asset_reference")
        missing_message = self.post_command_error(
            "attach_reference", {"message_id": "synthetic-missing", "asset_key": "tiny-png"}, expected_status=404
        )
        self.assertEqual(missing_message["error"]["code"], "unknown_message")

    def test_invalid_attachment_rejected(self) -> None:
        self.post_command("start_assistant_message", {"id": "synthetic-attach-m3"})
        for bad_asset in (
            {"asset_key": "x", "filename": "../escape.txt", "mime": "text/plain", "size": 1},
            {"asset_key": "x", "filename": "sub/dir.txt", "mime": "text/plain", "size": 1},
            {"asset_key": "bad key!", "filename": "ok.txt", "mime": "text/plain", "size": 1},
            {"asset_key": "x", "filename": "ok.txt", "mime": "not-a-mime", "size": 1},
            {"asset_key": "x", "filename": "ok.txt", "mime": "text/plain", "size": -5},
        ):
            response = self.post_command_error(
                "attach_reference", {"message_id": "synthetic-attach-m3", "asset": bad_asset}
            )
            self.assertEqual(response["error"]["code"], "invalid_attachment")


# ------------------------------------------------------------ reset/errors
class ResetAndErrorsTests(HarnessHTTPTestCase):
    def test_reset_command_and_reset_endpoint(self) -> None:
        self.post_command("append_user_message", {"text": "Synthetic before reset."})
        reset = self.post_command("reset", {})
        self.assertEqual(reset["revision"], 0)
        self.assertEqual(reset["conversation"]["key"], "conv-synthetic-1")
        state = self.state()
        self.assertEqual(state["revision"], 0)
        self.assertEqual(state["message_count"], 2)

        self.post_command("append_user_message", {"text": "Synthetic tab a."}, tab="tab-a")
        self.post_command("append_user_message", {"text": "Synthetic tab b."}, tab="tab-b")
        status, _headers, parsed, body = self.request_json("POST", "/control/reset", {})
        self.assertEqual(status, 200, body[:500])
        assert parsed is not None
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["tabs_after"], [])
        self.assertIn("tab-a", parsed["cleared"])
        self.assertIn("tab-b", parsed["cleared"])

        single = self.post_command("append_user_message", {"text": "Synthetic single tab."}, tab="tab-single")
        self.assertEqual(single["revision"], 1)
        status, _headers, parsed, body = self.request_json("POST", "/control/reset", {"tab": "tab-single"})
        self.assertEqual(status, 200, body[:500])
        assert parsed is not None
        self.assertEqual(parsed["cleared"], ["tab-single"])
        self.assertEqual(self.state("tab-single")["revision"], 0)

    def test_unknown_command_and_invalid_bodies(self) -> None:
        response = self.post_command_error("bogus_command")
        self.assertEqual(response["error"]["code"], "unknown_command")
        self.assertIn("bogus_command", response["error"]["message"])
        no_command = self.post_command_error(None)
        self.assertEqual(no_command["error"]["code"], "invalid_command")
        bad_args = self.post_command_error("append_user_message", ["not", "an", "object"])
        self.assertEqual(bad_args["error"]["code"], "invalid_argument")

        # Empty body parses as {} and fails command validation; a truly missing
        # Content-Length header is rejected separately (411).
        status, _headers, parsed, body = self.request_json("POST", "/control/command", None)
        self.assertEqual(status, 400, body[:500])
        assert parsed is not None
        self.assertEqual(parsed["error"]["code"], "invalid_command")
        status, _headers, raw = raw_http("POST", "/control/command")
        self.assertEqual(status, 411, raw[:500])
        decoded = parse_json(raw)
        assert isinstance(decoded, dict)
        self.assertEqual(decoded["error"]["code"], "length_required")
        raw = b"{not valid json"
        status, _headers, raw_body = raw_http(
            "POST",
            "/control/command",
            body=raw,
            extra_headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 400, raw_body[:500])
        decoded = parse_json(raw_body)
        assert isinstance(decoded, dict)
        self.assertEqual(decoded["error"]["code"], "invalid_json")

        status, _headers, parsed, body = self.request_json("POST", "/control/state", {"tab": "tab-test", "revision": 0})
        self.assertEqual(status, 200, body[:500])
        assert parsed is not None
        self.assertTrue(parsed["received"])
        self.assertFalse(parsed["persisted"])

    def test_oversized_control_body_rejected(self) -> None:
        connection = http.client.HTTPConnection("127.0.0.1", PORT, timeout=HTTP_TIMEOUT)
        try:
            connection.putrequest("POST", "/control/command", skip_accept_encoding=True)
            connection.putheader("Content-Type", "application/json")
            connection.putheader("Content-Length", str(MAX_CONTROL_BODY_BYTES + 1))
            connection.endheaders()
            response = connection.getresponse()
            payload = response.read()
        finally:
            connection.close()
        self.assertEqual(response.status, 413, payload[:500])
        decoded = parse_json(payload)
        assert isinstance(decoded, dict)
        self.assertEqual(decoded["error"]["code"], "payload_too_large")

    def test_get_on_control_command_is_405(self) -> None:
        status, headers, body = http_request("GET", "/control/command")
        self.assertEqual(status, 405, body[:500])
        self.assertEqual(headers.get("Allow"), "POST")
        decoded = parse_json(body)
        assert isinstance(decoded, dict)
        self.assertEqual(decoded["error"]["code"], "method_not_allowed")


# ---------------------------------------------------------------- security
class SecurityTests(HarnessHTTPTestCase):
    def test_non_loopback_host_rejected(self) -> None:
        status, _headers, body = raw_http("GET", "/health", host="attacker.example.com:80")
        self.assertEqual(status, 403, body[:500])
        decoded = parse_json(body)
        assert isinstance(decoded, dict)
        self.assertEqual(decoded["error"]["code"], "host_rejected")
        status, _headers, body = raw_http("GET", "/health", host="127.0.0.1.attacker.example:80")
        self.assertEqual(status, 403, body[:500])

    def test_localhost_host_allowed(self) -> None:
        status, _headers, body = raw_http("GET", "/health", host=f"localhost:{PORT}")
        self.assertEqual(status, 200, body[:500])
        decoded = parse_json(body)
        assert isinstance(decoded, dict)
        self.assertEqual(decoded["service"], "cca-synthetic-harness")

    def test_foreign_origin_rejected(self) -> None:
        status, _headers, body = raw_http("GET", "/health", host=f"127.0.0.1:{PORT}", origin="http://attacker.example.com")
        self.assertEqual(status, 403, body[:500])
        decoded = parse_json(body)
        assert isinstance(decoded, dict)
        self.assertEqual(decoded["error"]["code"], "origin_rejected")
        wrong_port = raw_http(
            "GET", "/health", host=f"127.0.0.1:{PORT}", origin=f"http://127.0.0.1:{PORT + 1}"
        )
        self.assertEqual(wrong_port[0], 403, wrong_port[2][:500])
        null_origin = raw_http("GET", "/health", host=f"127.0.0.1:{PORT}", origin="null")
        self.assertEqual(null_origin[0], 403, null_origin[2][:500])

    def test_same_origin_allowed(self) -> None:
        body = json.dumps({"tab": "tab-test", "command": "append_user_message", "args": {"text": "Synthetic origin."}}).encode()
        status, _headers, raw = raw_http(
            "POST",
            "/control/command",
            host=f"127.0.0.1:{PORT}",
            origin=f"http://127.0.0.1:{PORT}",
            body=body,
        )
        self.assertEqual(status, 200, raw[:500])
        localhost = json.dumps({"tab": "tab-test", "command": "show_older_messages", "args": {}}).encode()
        status, _headers, raw = raw_http(
            "POST", "/control/command", host=f"localhost:{PORT}", origin=f"http://localhost:{PORT}", body=localhost
        )
        self.assertEqual(status, 200, raw[:500])

    def test_no_cors_headers(self) -> None:
        for path in ("/health", "/control/state?tab=tab-test"):
            status, headers, _body = http_request("GET", path)
            self.assertEqual(status, 200)
            header_names = {name.lower() for name in headers}
            self.assertNotIn("access-control-allow-origin", header_names)
            self.assertNotIn("access-control-allow-credentials", header_names)

    def test_no_such_route_and_method_behavior(self) -> None:
        status, _headers, body = http_request("GET", "/definitely-not-a-route")
        self.assertEqual(status, 404, body[:500])
        status, _headers, body = http_request("POST", "/definitely-not-a-route", {})
        self.assertEqual(status, 404, body[:500])
        status, headers, body = http_request("HEAD", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertEqual(headers.get("Content-Type"), "application/json; charset=utf-8")
        status, _headers, _body = http_request("GET", "/favicon.ico")
        self.assertEqual(status, 204)


# ------------------------------------------------- static / fixture serving
class StaticAndFixtureServingTests(HarnessHTTPTestCase):
    def test_page_index_served_with_banner_and_csp(self) -> None:
        status, headers, body = http_request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("Content-Type", ""))
        self.assertIn("Content-Security-Policy", headers)
        html = body.decode("utf-8")
        self.assertIn("SYNTHETIC HARNESS", html)
        self.assertIn("not a real ChatGPT page; no real data", html)
        self.assertIn("data-cca-conversation", html)
        self.assertIn('src="/app.js"', html)
        self.assertIn('href="/app.css"', html)

    def test_app_js_and_css_served(self) -> None:
        status, headers, body = http_request("GET", "/app.js")
        self.assertEqual(status, 200)
        self.assertIn("text/javascript", headers.get("Content-Type", ""))
        self.assertIn("window.__fakePage", body.decode("utf-8"))
        status, headers, body = http_request("GET", "/app.css")
        self.assertEqual(status, 200)
        self.assertIn("text/css", headers.get("Content-Type", ""))

    def test_spa_conversation_route_serves_page(self) -> None:
        for path in ("/c/conv-synthetic-1", f"/c/tmp-synthetic-provisional?tab=tab-x"):
            status, headers, body = http_request("GET", path)
            self.assertEqual(status, 200, path)
            self.assertIn("text/html", headers.get("Content-Type", ""))
            self.assertIn("SYNTHETIC HARNESS", body.decode("utf-8"))
        status, _headers, _body = http_request("GET", "/c/not-a-conversation/extra")
        self.assertEqual(status, 404)

    def test_asset_bytes_match_manifest(self) -> None:
        manifest = load_manifest()
        for entry in manifest["files"]:
            status, headers, body = http_request("GET", f"/assets/{entry['path']}")
            self.assertEqual(status, 200, entry["path"])
            self.assertEqual(len(body), entry["size"], entry["path"])
            self.assertEqual(hashlib.sha256(body).hexdigest(), entry["sha256"], entry["path"])
            if entry["path"].endswith(".txt") or entry["path"].endswith(".html"):
                self.assertIn("charset=utf-8", headers.get("Content-Type", ""))
        empty = http_request("GET", "/assets/empty.bin")
        self.assertEqual(empty[0], 200)
        self.assertEqual(empty[2], b"")

    def test_asset_endpoint_exposes_page_reference_list(self) -> None:
        manifest = self.get_json("/assets")
        self.assertTrue(manifest["available"])
        self.assertEqual(len(manifest["page_assets"]), len(load_manifest()["files"]))
        for asset in manifest["page_assets"]:
            self.assertTrue(asset["key"])
            self.assertTrue(asset["filename"])
            self.assertIn("sha256", asset)

    def test_asset_traversal_and_unknown_rejected(self) -> None:
        for path in ("/assets/nope.bin", "/assets/%2e%2e/index.html", "/assets/..%2findex.html", "/assets/./empty.bin"):
            status, _headers, body = http_request("GET", path)
            self.assertEqual(status, 404, (path, body[:200]))
            decoded = parse_json(body)
            self.assertIsInstance(decoded, dict, path)
            self.assertFalse(decoded["ok"])
        status, _headers, body = http_request("GET", "/assets/login-page.html")
        self.assertEqual(status, 200)
        self.assertIn("SYNTHETIC LOGIN PAGE FIXTURE", body.decode("utf-8"))
        # The HTML fixture must never be served without a locked-down CSP.
        status, headers, _body = http_request("GET", "/assets/login-page.html")
        self.assertIn("Content-Security-Policy", headers)
        self.assertIn("default-src 'none'", headers["Content-Security-Policy"])


# ------------------------------------------------------- page source contract
class PageContractStaticTests(unittest.TestCase):
    """Static source checks for the DOM contract, CSP and safe-text handling."""

    def test_index_html_contract_csp_and_banner(self) -> None:
        html = (PAGE_DIR / "index.html").read_text(encoding="utf-8")
        self.assertIn("SYNTHETIC HARNESS", html)
        self.assertIn("not a real ChatGPT page; no real data", html)
        self.assertIn('http-equiv="Content-Security-Policy"', html)
        for directive in (
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self'",
            "img-src 'self' data:",
            "connect-src 'self'",
        ):
            self.assertIn(directive, html)
        self.assertNotIn("unsafe-inline", html)
        self.assertNotIn("unsafe-eval", html)
        self.assertIn('id="app"', html)
        self.assertIn("data-cca-conversation", html)
        self.assertNotRegex(html, r"<script(?![^>]*\bsrc=)")
        self.assertNotRegex(html, r"\son[a-z]+\s*=")
        self.assertIsNone(re.search(r"https?://", html))
        self.assertNotIn("<style", html)

    def test_app_js_uses_safe_dom_apis_only(self) -> None:
        source = (PAGE_DIR / "app.js").read_text(encoding="utf-8")
        forbidden = (
            "innerHTML",
            "outerHTML",
            "insertAdjacentHTML",
            "document.write",
            "eval(",
            "new Function",
            "srcdoc",
        )
        for token in forbidden:
            self.assertNotIn(token, source, f"unsafe HTML/script sink in app.js: {token}")
        self.assertIn("textContent", source)
        self.assertIn("setAttribute", source)
        self.assertIsNone(re.search(r"https?://", source))
        self.assertNotRegex(source, r"<script")

    def test_app_js_implements_dom_contract_and_controller(self) -> None:
        source = (PAGE_DIR / "app.js").read_text(encoding="utf-8")
        for attribute in (
            "data-cca-conversation",
            "data-conversation-id",
            "data-conversation-stable",
            "data-conversation-title",
            "data-testid",
            "data-cca-message",
            "data-message-id",
            "data-role",
            "data-parent-id",
            "data-stream-state",
            "data-cca-text",
            "data-cca-attachment",
            "data-asset-id",
            "data-filename",
            "data-mime",
            "data-size",
        ):
            self.assertIn(attribute, source, f"missing DOM contract attribute in app.js: {attribute}")
        for method in (
            "reset",
            "navigateToConversation",
            "appendUserMessage",
            "startAssistantMessage",
            "updateAssistantMessage",
            "settleAssistantMessage",
            "regenerateAssistantMessage",
            "editUserMessage",
            "attachReference",
            "hideOlderMessages",
            "toggleUnsupportedMarkup",
            "setConversation",
            "getSnapshot",
        ):
            self.assertIn(method + ":", source, f"missing FakePageController method: {method}")
        self.assertIn("window.__fakePage", source)
        self.assertIn("POLL_INTERVAL_MS = 150", source)
        self.assertIn("/state?tab=", source)
        self.assertIn("Content-Security-Policy", (PAGE_DIR / "index.html").read_text(encoding="utf-8"))
        css = (PAGE_DIR / "app.css").read_text(encoding="utf-8")
        self.assertNotIn("@import", css)
        self.assertIsNone(re.search(r"url\(\s*['\"]?https?:", css))

    def test_no_telemetry_or_external_script_references(self) -> None:
        for name in ("index.html", "app.js", "app.css"):
            text = (PAGE_DIR / name).read_text(encoding="utf-8").lower()
            for token in ("google-analytics", "gstatic", "cdn.", "sentry", "segment.io"):
                self.assertNotIn(token, text, f"unexpected external/telemetry reference in {name}")


# ---------------------------------------------------------- fixture generator
class FixtureGeneratorTests(unittest.TestCase):
    def test_manifest_hashes_match_generated_bytes(self) -> None:
        manifest = load_manifest()
        self.assertEqual(manifest["schema_version"], 1)
        self.assertTrue(manifest["synthetic"])
        self.assertEqual(manifest["evidence_label"], "fixture_passed")
        self.assertEqual(len(manifest["files"]), 8)
        for entry in manifest["files"]:
            path = FIXTURES_DIR / "attachments" / entry["path"]
            self.assertTrue(path.is_file(), entry["path"])
            payload = path.read_bytes()
            self.assertEqual(len(payload), entry["size"], entry["path"])
            self.assertEqual(hashlib.sha256(payload).hexdigest(), entry["sha256"], entry["path"])
            self.assertLess(len(payload), 100_000, f"fixture too large: {entry['path']}")
            self.assertTrue(entry["synthetic"])
            self.assertEqual(entry["filename"], entry["path"].rsplit("/", 1)[-1])

    def test_required_fixture_categories_present(self) -> None:
        by_key = {entry["key"]: entry for entry in load_manifest()["files"]}
        self.assertEqual(by_key["empty-bin"]["size"], 0)
        self.assertEqual(by_key["identical-a"]["sha256"], by_key["identical-b"]["sha256"])
        self.assertNotEqual(by_key["identical-a"]["filename"], by_key["identical-b"]["filename"])
        self.assertEqual(by_key["same-name-a"]["filename"], by_key["same-name-b"]["filename"])
        self.assertNotEqual(by_key["same-name-a"]["sha256"], by_key["same-name-b"]["sha256"])
        png = (FIXTURES_DIR / "attachments" / by_key["tiny-png"]["path"]).read_bytes()
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        login = (FIXTURES_DIR / "attachments" / by_key["html-as-binary"]["path"]).read_bytes()
        self.assertIn(b"SYNTHETIC LOGIN PAGE FIXTURE", login)
        self.assertNotIn(b"<script", login.lower())

    def test_generator_is_deterministic_and_check_passes(self) -> None:
        generator = fixture_generator_module()
        committed_manifest = (FIXTURES_DIR / "attachments" / "manifest.json").read_bytes()
        self.assertEqual(generator.check(FIXTURES_DIR / "attachments"), [])
        temporary = Path(tempfile.mkdtemp(prefix="cca-fixtures-"))
        try:
            generator.generate(temporary)
            self.assertEqual((temporary / "manifest.json").read_bytes(), committed_manifest)
            self.assertEqual(generator.check(temporary), [])
        finally:
            shutil.rmtree(temporary, ignore_errors=True)

    def test_event_fixtures_are_valid_json_and_synthetic(self) -> None:
        events_dir = FIXTURES_DIR / "events"
        expected_files = {
            "unknown-fields.json",
            "unknown-event-type.json",
            "malicious-rich-text.json",
            "malformed-envelope.json",
            "asset-referenced-only.json",
        }
        self.assertEqual({path.name for path in events_dir.glob("*.json")}, expected_files)
        for name in sorted(expected_files):
            payload = json.loads((events_dir / name).read_text(encoding="utf-8"))
            self.assertTrue(payload["synthetic"], name)
            self.assertIn("events", payload, name)
            self.assertTrue(payload["events"], name)
        malicious = json.loads((events_dir / "malicious-rich-text.json").read_text(encoding="utf-8"))
        text = malicious["events"][-1]["payload"]["text"]
        self.assertIn("<script>", text)
        self.assertIn("onerror", text)
        self.assertGreater(len(text), 1000)
        unknown_type = json.loads((events_dir / "unknown-event-type.json").read_text(encoding="utf-8"))
        self.assertEqual(unknown_type["events"][0]["event_type"], "future_synthetic_rich_event")
        malformed = json.loads((events_dir / "malformed-envelope.json").read_text(encoding="utf-8"))
        self.assertEqual(malformed["events"][0]["event_id"], "bad event id with spaces!!")


# ------------------------------------------------------------------ scenarios
class ScenarioTests(HarnessHTTPTestCase):
    def test_all_scenarios_metadata_valid(self) -> None:
        listing = self.get_json("/scenarios")
        self.assertTrue(listing["synthetic"])
        names = [scenario["name"] for scenario in listing["scenarios"]]
        self.assertEqual(sorted(names), sorted(SCENARIO_NAMES))
        for name in SCENARIO_NAMES:
            scenario = self.get_json(f"/scenario/{name}")
            self.assertEqual(scenario["name"], name)
            self.assertTrue(scenario["synthetic"])
            self.assertEqual(scenario["evidence_label"], "fixture_passed")
            self.assertIsInstance(scenario["description"], str)
            self.assertTrue(scenario["commands"])
            for entry in scenario["commands"]:
                self.assertIn("tab", entry)
                self.assertIn(entry["command"], COMMAND_NAMES, entry)
                self.assertIsInstance(entry.get("args"), dict)
            self.assertIsInstance(scenario["expected"], dict)

    def test_unknown_scenario_404(self) -> None:
        status, _headers, parsed, body = self.request_json("GET", "/scenario/does-not-exist")
        self.assertEqual(status, 404, body[:500])
        assert parsed is not None
        self.assertEqual(parsed["error"]["code"], "unknown_scenario")
        status, _headers, _parsed, _body = self.request_json("GET", "/scenario/..%2fetc")
        self.assertEqual(status, 404)

    def test_scenario_replay_matches_expected_state(self) -> None:
        for name in SCENARIO_NAMES:
            with self.subTest(scenario=name):
                scenario = self.get_json(f"/scenario/{name}")
                tabs = []
                for entry in scenario["commands"]:
                    response = self.post_command(entry["command"], entry.get("args", {}), tab=entry["tab"])
                    self.assertTrue(response["ok"], (name, entry))
                    tabs.append(entry["tab"])
                expected = scenario["expected"]
                unique_tabs = sorted(set(tabs))
                if len(unique_tabs) == 1:
                    state = self.state(unique_tabs[0])
                    if "state_revision" in expected:
                        self.assertEqual(state["revision"], expected["state_revision"], name)
                else:
                    for tab in unique_tabs:
                        state = self.state(tab)
                        if "state_revision_per_tab" in expected:
                            self.assertEqual(state["revision"], expected["state_revision_per_tab"], (name, tab))

                if name == "live-stream":
                    state = self.state("tab-live-stream")
                    assistant = [m for m in state["messages"] if m["role"] == "assistant" and m["id"].startswith("synthetic-stream")]
                    self.assertEqual(len(assistant), 1)
                    self.assertEqual(assistant[0]["text"], expected["final_text"])
                    self.assertEqual(assistant[0]["stream_state"], "complete")
                elif name == "provisional-id":
                    state = self.state("tab-provisional-id")
                    self.assertEqual(state["conversation"]["aliases"], expected["aliases"])
                    self.assertTrue(state["conversation"]["stable"])
                    self.assertEqual(state["message_count"], expected["messages_preserved"])
                elif name == "two-tabs":
                    state_a = self.state("tab-a")
                    state_b = self.state("tab-b")
                    self.assertEqual(
                        sorted([state_a["conversation"]["key"], state_b["conversation"]["key"]]),
                        sorted(expected["conversations"]),
                    )
                    texts_a = [message["text"] for message in state_a["messages"]]
                    texts_b = [message["text"] for message in state_b["messages"]]
                    self.assertIn("Identical synthetic text in two tabs.", texts_a)
                    self.assertIn("Identical synthetic text in two tabs.", texts_b)
                elif name == "edit-regenerate":
                    state = self.state("tab-edit-regenerate")
                    children = [
                        message["id"]
                        for message in state["messages"]
                        if message["parent_id"] == "synthetic-edit-u1"
                    ]
                    self.assertEqual(children, expected["assistant_children_of_user"])
                elif name == "unknown-markup":
                    state = self.state("tab-unknown-markup")
                    self.assertTrue(state["unsupported_markup"])
                    self.assertTrue(
                        any("<script>" in message["text"] for message in state["messages"]),
                        "literal script-looking text must be preserved in state",
                    )
                elif name == "asset-ref-only":
                    state = self.state("tab-asset-ref-only")
                    message = self.message_by_id(state, "synthetic-asset-m1")
                    self.assertEqual(message["attachments"], [expected["attachment"]])


# ---------------------------------------------------------------- concurrency
class ConcurrencyTests(HarnessHTTPTestCase):
    def test_parallel_appends_are_serialized_and_lossless(self) -> None:
        count = 24

        def append(index: int) -> tuple[int, dict]:
            payload = {
                "tab": "tab-concurrent",
                "command": "append_user_message",
                "args": {"text": f"Synthetic concurrent message {index}."},
            }
            status, _headers, body = http_request("POST", "/control/command", payload)
            return status, parse_json(body) or {"raw": body.decode("utf-8", "replace")}

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(append, range(count)))
        for status, parsed in results:
            self.assertEqual(status, 200, parsed)
            self.assertTrue(parsed.get("ok"), parsed)
        state = self.state("tab-concurrent")
        self.assertEqual(state["revision"], count)
        self.assertEqual(state["message_count"], 2 + count)  # reset seeds two fixture messages
        message_ids = [message["id"] for message in state["messages"]]
        self.assertEqual(len(message_ids), len(set(message_ids)), "server generated duplicate message ids")
        appended_texts = {message["text"] for message in state["messages"][2:]}
        self.assertEqual(appended_texts, {f"Synthetic concurrent message {index}." for index in range(count)})


# ------------------------------------------------------------------- CLI/CLI
class CliTests(unittest.TestCase):
    """Exercise the real command line on an ephemeral port using a port file."""

    def _run_cli_case(self, pythonpath: str) -> None:
        with tempfile.TemporaryDirectory(prefix="cca-harness-cli-") as temporary:
            port_file = Path(temporary) / "harness-port"
            environment = dict(os.environ)
            environment["PYTHONPATH"] = pythonpath
            environment["PYTHONIOENCODING"] = "utf-8"
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    "harness",
                    "--port",
                    "0",
                    "--port-file",
                    str(port_file),
                    "--quiet",
                ],
                cwd=str(REPO_ROOT),
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            try:
                deadline = time.monotonic() + 20.0
                bound_port = None
                while time.monotonic() < deadline:
                    if process.poll() is not None:
                        break
                    if port_file.is_file():
                        text = port_file.read_text(encoding="ascii").strip()
                        if text:
                            bound_port = int(text)
                            break
                    time.sleep(0.05)
                self.assertIsNotNone(bound_port, "CLI did not write the port file")
                status, _headers, body = http_request(
                    "GET", "/health", base_url=f"http://127.0.0.1:{bound_port}"
                )
                self.assertEqual(status, 200, body[:500])
                health = parse_json(body)
                assert isinstance(health, dict)
                self.assertEqual(health["status"], "ok")
                self.assertEqual(health["port"], bound_port)
                self.assertTrue(health["synthetic_only"])
                self.assertEqual(health["service"], "cca-synthetic-harness")
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:  # pragma: no cover - defensive
                    process.kill()
                    process.wait(timeout=10)
                for stream in (process.stdout, process.stderr):
                    if stream is not None:
                        stream.close()

    def test_cli_port_file_with_tests_on_pythonpath(self) -> None:
        self._run_cli_case(str(TESTS_DIR))

    def test_cli_module_with_harness_dir_on_pythonpath(self) -> None:
        self._run_cli_case(str(HERE))


if __name__ == "__main__":
    unittest.main(verbosity=2)
