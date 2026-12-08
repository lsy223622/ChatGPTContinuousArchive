"""Pairing: one-time codes, bearer tokens, rate limiting, optional scope."""

from __future__ import annotations

import json
import re

from cca import errors
from cca.ids import scope_id as make_scope_id
from cca.pairing import DEFAULT_ACCOUNT_SCOPE

from tests.support import ArchiveTestBase, CliTestBase


class PairingTests(ArchiveTestBase):
    AUTO_PAIR = False

    def _pair_payload(self, **overrides) -> dict:
        payload = {
            "pairing_code": self.init_info["pairing_code"],
            "client_name": "test-client",
            "account_scope": "local-profile-1",
        }
        payload.update(overrides)
        return payload

    def test_pair_success_returns_token_and_deterministic_scope(self) -> None:
        result = self.client.post_json("/v1/pair", self._pair_payload())
        self.assertEqual(200, result.status, result.body[:300])
        payload = result.json()
        self.assertEqual(43, len(payload["token"]))
        self.assertTrue(re.fullmatch(r"[A-Za-z0-9_-]{43}", payload["token"]))
        self.assertTrue(payload["token_id"])
        self.assertEqual(make_scope_id("local-profile-1"), payload["scope"]["id"])
        self.assertEqual("local-profile-1", payload["scope"]["label"])
        self.assertIn("server_time", payload)

    def test_account_scope_is_optional_and_defaults(self) -> None:
        payload = self._pair_payload()
        del payload["account_scope"]
        result = self.client.post_json("/v1/pair", payload)
        self.assertEqual(200, result.status, result.body[:300])
        body = result.json()
        self.assertEqual(DEFAULT_ACCOUNT_SCOPE, body["scope"]["label"])
        self.assertEqual(make_scope_id(DEFAULT_ACCOUNT_SCOPE), body["scope"]["id"])

    def test_blank_account_scope_defaults(self) -> None:
        result = self.client.post_json(
            "/v1/pair", self._pair_payload(account_scope="   ")
        )
        self.assertEqual(200, result.status, result.body[:300])
        self.assertEqual(
            DEFAULT_ACCOUNT_SCOPE, result.json()["scope"]["label"]
        )

    def test_wrong_code_returns_401_invalid_pairing_code(self) -> None:
        result = self.client.post_json(
            "/v1/pair", self._pair_payload(pairing_code="ZZZZ-ZZZZ")
        )
        self.assertEqual(401, result.status)
        self.assertEqual(errors.INVALID_PAIRING_CODE, result.json()["error"]["code"])
        # One failure does not consume or rate limit the real code.
        result = self.client.post_json("/v1/pair", self._pair_payload())
        self.assertEqual(200, result.status, result.body[:300])

    def test_malformed_code_is_401_not_400(self) -> None:
        # Any non-empty string is treated as a code attempt (guess counting).
        for malformed in ("nope", "ABCDEFGH", "aaaa-bbbb", "1234-5678"):
            result = self.client.post_json(
                "/v1/pair", self._pair_payload(pairing_code=malformed)
            )
            self.assertEqual(401, result.status, result.body[:200])
            self.assertEqual(
                errors.INVALID_PAIRING_CODE, result.json()["error"]["code"]
            )
        # Structurally invalid JSON bodies are 400, not auth failures.
        bad = self.client.post_json("/v1/pair", {"pairing_code": 12345})
        self.assertEqual(400, bad.status)
        self.assertEqual(errors.INVALID_REQUEST, bad.json()["error"]["code"])

    def test_reused_code_returns_409(self) -> None:
        first = self.client.post_json("/v1/pair", self._pair_payload())
        self.assertEqual(200, first.status)
        second = self.client.post_json("/v1/pair", self._pair_payload())
        self.assertEqual(409, second.status)
        self.assertEqual(errors.PAIRING_CODE_USED, second.json()["error"]["code"])

    def test_multi_account_mode_allows_multiple_browser_profiles(self) -> None:
        self.service.pairing.allow_reuse = True
        first = self.client.post_json("/v1/pair", self._pair_payload(client_name="profile-a"))
        second = self.client.post_json("/v1/pair", self._pair_payload(client_name="profile-b"))
        self.assertEqual(200, first.status)
        self.assertEqual(200, second.status)
        self.assertNotEqual(first.json()["token"], second.json()["token"])

    def test_rate_limit_after_five_failures(self) -> None:
        for attempt in range(5):
            result = self.client.post_json(
                "/v1/pair", self._pair_payload(pairing_code="QQQQ-QQQQ")
            )
            self.assertEqual(401, result.status, f"attempt {attempt}")
        limited = self.client.post_json(
            "/v1/pair", self._pair_payload(pairing_code="QQQQ-QQQQ")
        )
        self.assertEqual(429, limited.status)
        self.assertEqual(errors.TOO_MANY_ATTEMPTS, limited.json()["error"]["code"])
        # Rotating the code resets the failure counter and allows pairing.
        new_code = self.rotate_pairing_code()
        ok = self.client.post_json(
            "/v1/pair", self._pair_payload(pairing_code=new_code)
        )
        self.assertEqual(200, ok.status, ok.body[:300])

    def test_pair_invalid_json_body_is_400(self) -> None:
        result = self.client.post("/v1/pair", b"{not json", token=None)
        self.assertEqual(400, result.status)
        self.assertEqual(errors.INVALID_JSON, result.json()["error"]["code"])

    def test_protected_routes_require_bearer_token(self) -> None:
        for path in ("/v1/status",):
            missing = self.client.get(path)
            self.assertEqual(401, missing.status)
            self.assertEqual(errors.UNAUTHORIZED, missing.json()["error"]["code"])
            wrong = self.client.get(path, token="A" * 43)
            self.assertEqual(401, wrong.status)
        # Health is unauthenticated and content-free.
        health = self.client.get("/v1/health")
        self.assertEqual(200, health.status)
        self.assertEqual("ok", health.json()["status"])
        self.assertEqual(0, health.json()["paired_clients"])

    def test_client_token_file_written_for_local_cli(self) -> None:
        result = self.client.post_json("/v1/pair", self._pair_payload())
        body = result.json()
        token_state = json.loads(
            (self.root / "state" / "client-token.json").read_text("utf-8")
        )
        self.assertEqual(body["token"], token_state["token"])
        self.assertEqual(body["token_id"], token_state["token_id"])
        self.assertEqual(body["scope"]["id"], token_state["scope_id"])
        self.assertEqual("local-profile-1", token_state["account_scope"])

    def test_pairing_state_stores_only_code_hash(self) -> None:
        code = self.rotate_pairing_code()
        state_text = (self.root / "state" / "pairing.json").read_text("utf-8")
        self.assertNotIn(code, state_text)
        self.assertIn("code_hash", state_text)

    def test_paired_clients_count_and_status_excludes_token(self) -> None:
        first = self.client.post_json("/v1/pair", self._pair_payload())
        token = first.json()["token"]
        second_code = self.rotate_pairing_code()
        second = self.client.post_json(
            "/v1/pair", self._pair_payload(pairing_code=second_code)
        )
        self.assertEqual(200, second.status)
        status = self.client.get("/v1/status", token=token)
        self.assertEqual(200, status.status)
        status_text = status.body.decode("utf-8")
        self.assertNotIn(token, status_text)
        self.assertNotIn(second.json()["token"], status_text)
        self.assertEqual(2, status.json()["paired_clients"])
        health = self.client.get("/v1/health").json()
        self.assertEqual(2, health["paired_clients"])

    def test_scope_mismatch_in_events_is_invalid(self) -> None:
        self.pair()
        event = self.factory.conversation_observed()
        event["account_scope"] = "other-profile"
        payload = self.post_events([event])
        self.assertEqual("invalid", payload["results"][0]["status"])
        self.assertEqual("scope_mismatch", payload["results"][0]["error_code"])
        self.assertEqual(0, self.db_count("events"))

    def test_pairing_code_alphabet_format(self) -> None:
        code = self.rotate_pairing_code()
        self.assertRegex(code, r"^[A-Z2-9]{4}-[A-Z2-9]{4}$")


class CliPairTests(CliTestBase):
    def test_cli_pair_rotate_json_out(self) -> None:
        self.run_cli("init", "--root", str(self.root), check=True)
        json_out = self.root.parent / "pair.json"
        completed = self.run_cli(
            "pair", "--root", str(self.root), "--rotate", "--json-out", str(json_out),
            check=True,
        )
        payload = json.loads(json_out.read_text("utf-8"))
        self.assertRegex(payload["pairing_code"], r"^[A-Z2-9]{4}-[A-Z2-9]{4}$")
        self.assertTrue(payload["rotated"])
        self.assertFalse(payload["pairing_code_used"])
        self.assertIn(payload["pairing_code"], completed.stdout)

    def test_cli_pair_without_rotate_when_pending_fails(self) -> None:
        self.run_cli("init", "--root", str(self.root), check=True)
        completed = self.run_cli("pair", "--root", str(self.root))
        self.assertEqual(1, completed.returncode)
        self.assertIn("pairing_code_active", completed.stderr)
