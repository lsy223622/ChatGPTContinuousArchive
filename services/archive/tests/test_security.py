"""HTTP security boundary: Host/Origin/auth/limits/methods/error hygiene."""

from __future__ import annotations

import json

from cca import errors
from cca.api.security import ASSET_BODY_LIMIT, ASSET_MAX_BYTES, UPLOAD_CHUNK_BYTES

from tests.support import ArchiveTestBase

EXTENSION_ORIGIN = "chrome-extension://" + "a" * 32


class SecurityTests(ArchiveTestBase):
    def _message_event(self):
        return self.factory.message_observed(
            "conv-synthetic-1", "m1", "secret synthetic text"
        )

    def test_asset_upload_limits_are_wired(self) -> None:
        # The single-shot small-file path stays at 64 MiB; large assets use
        # chunked sessions bounded by one 32 MiB chunk and a 1 GiB total.
        self.assertEqual(64 * 1024 * 1024, ASSET_BODY_LIMIT)
        self.assertEqual(1024 * 1024 * 1024, ASSET_MAX_BYTES)
        self.assertEqual(32 * 1024 * 1024, UPLOAD_CHUNK_BYTES)
        self.assertLess(UPLOAD_CHUNK_BYTES, ASSET_MAX_BYTES)
        self.assertLessEqual(ASSET_BODY_LIMIT, ASSET_MAX_BYTES)
        # The asset/CLI layer uses the same 1 GiB ceiling as the HTTP sessions.
        from cca.assets import MAX_BLOB_BYTES

        self.assertEqual(ASSET_MAX_BYTES, MAX_BLOB_BYTES)

    def test_upload_session_routes_enforce_host_origin_auth(self) -> None:
        session_id = "0" * 32
        unauthenticated = self.client.post_json(
            "/v1/assets/sessions", {"asset_ref_id": "x", "size_bytes": 1}
        )
        self.assertEqual(401, unauthenticated.status)
        self.assertEqual(errors.UNAUTHORIZED, unauthenticated.json()["error"]["code"])
        wrong_host = self.client.get(
            "/v1/assets/sessions",
            token=self.token,
            host_header=f"evil.example:{self.port}",
        )
        self.assertEqual(403, wrong_host.status)
        self.assertEqual(errors.HOST_REJECTED, wrong_host.json()["error"]["code"])
        wrong_origin = self.client.request(
            "DELETE",
            f"/v1/assets/sessions/{session_id}",
            token=self.token,
            origin="https://evil.example",
        )
        self.assertEqual(403, wrong_origin.status)
        self.assertEqual(errors.ORIGIN_REJECTED, wrong_origin.json()["error"]["code"])
        # The abandon method must be advertised to an extension preflight.
        preflight = self.client.request(
            "OPTIONS", f"/v1/assets/sessions/{session_id}", origin=EXTENSION_ORIGIN
        )
        self.assertEqual(204, preflight.status)
        self.assertIn(
            "DELETE", preflight.headers.get("access-control-allow-methods", "")
        )

    def test_wrong_host_is_rejected_without_writes(self) -> None:
        event = self._message_event()
        body = json.dumps({"schema_version": 1, "events": [event]}).encode("utf-8")
        result = self.client.post(
            "/v1/events",
            body,
            token=self.token,
            host_header=f"evil.example:{self.port}",
        )
        self.assertEqual(403, result.status)
        self.assertEqual(errors.HOST_REJECTED, result.json()["error"]["code"])
        self.assertEqual(0, self.db_count("events"))
        self.assertEqual([], self.event_files())
        # localhost is not the contract host either.
        localhost = self.client.get(
            "/v1/health", host_header=f"localhost:{self.port}"
        )
        self.assertEqual(403, localhost.status)

    def test_wrong_origin_is_rejected(self) -> None:
        result = self.client.get(
            "/v1/health", origin="https://evil.example"
        )
        self.assertEqual(403, result.status)
        self.assertEqual(errors.ORIGIN_REJECTED, result.json()["error"]["code"])
        for origin in (
            "chrome-extension://too-short",
            "http://127.0.0.1:%d" % self.port,
            "nullable",
        ):
            rejected = self.client.get("/v1/health", origin=origin)
            self.assertEqual(403, rejected.status, origin)

    def test_extension_origin_is_allowed_with_cors_header(self) -> None:
        result = self.client.get("/v1/health", origin=EXTENSION_ORIGIN)
        self.assertEqual(200, result.status)
        self.assertEqual(EXTENSION_ORIGIN, result.headers.get("access-control-allow-origin"))
        self.assertEqual("ok", result.json()["status"])
        # Requests without Origin (CLI/tests) stay allowed.
        without_origin = self.client.get("/v1/health")
        self.assertEqual(200, without_origin.status)

    def test_options_preflight_only_for_extension_origin(self) -> None:
        preflight = self.client.request(
            "OPTIONS", "/v1/events", origin=EXTENSION_ORIGIN
        )
        self.assertEqual(204, preflight.status)
        self.assertEqual(EXTENSION_ORIGIN, preflight.headers.get("access-control-allow-origin"))
        self.assertIn(
            "POST", preflight.headers.get("access-control-allow-methods", "")
        )
        allowed_headers = preflight.headers.get(
            "access-control-allow-headers", ""
        ).lower()
        self.assertIn("authorization", allowed_headers)
        self.assertIn("x-cca-expected-sha256", allowed_headers)

        no_origin = self.client.request("OPTIONS", "/v1/events")
        self.assertEqual(403, no_origin.status)
        bad_origin = self.client.request(
            "OPTIONS", "/v1/events", origin="https://evil.example"
        )
        self.assertEqual(403, bad_origin.status)

    def test_missing_and_wrong_tokens_are_401(self) -> None:
        message = self._message_event()
        body = json.dumps({"schema_version": 1, "events": [message]}).encode("utf-8")
        for headers in ({}, {"Authorization": "Bearer"}, {"Authorization": "Basic abc"}):
            result = self.client.post("/v1/events", body, headers=headers)
            self.assertEqual(401, result.status, headers)
            self.assertEqual(errors.UNAUTHORIZED, result.json()["error"]["code"])
            self.assert_no_stacktrace(result.body)
        wrong = self.client.get("/v1/status", token="B" * 43)
        self.assertEqual(401, wrong.status)

    def test_method_not_allowed(self) -> None:
        get_events = self.client.get("/v1/events", token=self.token)
        self.assertEqual(405, get_events.status)
        self.assertEqual(errors.METHOD_NOT_ALLOWED, get_events.json()["error"]["code"])
        self.assertIn("POST", get_events.headers.get("allow", ""))
        post_status = self.client.post("/v1/status", b"", token=self.token)
        self.assertEqual(405, post_status.status)
        self.assertIn("GET", post_status.headers.get("allow", ""))
        delete_status = self.client.request("DELETE", "/v1/status", token=self.token)
        self.assertEqual(405, delete_status.status)

    def test_unknown_path_is_404(self) -> None:
        for path in ("/v1/nope", "/", "/v1/status/", "/v1/events/extra"):
            result = self.client.get(path, token=self.token)
            self.assertEqual(404, result.status, path)
            self.assertEqual(errors.NOT_FOUND, result.json()["error"]["code"])

    def test_error_responses_have_no_stacktrace_or_content(self) -> None:
        result = self.client.post_json(
            "/v1/events", {"schema_version": 1, "events": "not-a-list"},
            token=self.token,
        )
        self.assertEqual(400, result.status)
        payload = result.json()
        self.assertIn("error", payload)
        self.assertIn("code", payload["error"])
        self.assertIn("message", payload["error"])
        self.assert_no_stacktrace(result.body)
        self.assertNotIn(b"secret synthetic text", result.body)

    def test_events_require_json_object_batch(self) -> None:
        for body in (b"[]", b'"string"', b"null", b"123"):
            result = self.client.post("/v1/events", body, token=self.token)
            self.assertEqual(400, result.status, body)
        self.assertEqual(0, self.db_count("events"))


class AuthFlowTests(ArchiveTestBase):
    AUTO_PAIR = False

    def test_token_grants_access_to_all_protected_routes(self) -> None:
        self.pair()
        conv = self.factory.conversation_observed()
        self.post_events_results([conv])
        status = self.get_json("/v1/status")
        self.assertEqual(1, status["events"])
        self.assertEqual(1, status["conversations"])
        health = self.client.get("/v1/health")
        self.assertEqual(200, health.status)
