"""Resumable chunked upload sessions for large attachments (contract §2.4).

The single-shot ``POST /v1/assets`` path stays bounded by the 64 MiB request
limit; everything larger (up to the 1 GiB asset ceiling) goes through chunked
sessions.  These tests are fully offline and use synthetic bytes only.
"""

from __future__ import annotations

import hashlib
import json
import unittest.mock

from cca import errors
from cca.api.security import ASSET_BODY_LIMIT, ASSET_MAX_BYTES, UPLOAD_CHUNK_BYTES
from cca.multi_account import AccountRouter

from tests.support import ArchiveTestBase, EventFactory

CONTENT = b"chunked-upload-content"  # 22 synthetic bytes
OTHER_CONTENT = b"different-bytes"


class UploadSessionTests(ArchiveTestBase):
    def _create_reference(
        self,
        *,
        asset_key: str = "asset-1",
        byte_size_hint: int | None = None,
        message_key: str = "m1",
    ) -> str:
        self.post_events_results(
            [
                self.factory.message_observed(
                    "conv-synthetic-1", message_key, "message text"
                ),
                self.factory.asset_referenced(
                    "conv-synthetic-1",
                    message_key,
                    asset_key,
                    byte_size_hint=byte_size_hint,
                ),
            ]
        )
        row = self.db_rows(
            "SELECT id FROM asset_refs WHERE asset_key = ?", (asset_key,)
        )
        self.assertEqual(1, len(row), "asset reference was not projected")
        return row[0]["id"]

    def _start(self, asset_ref_id: str, size_bytes: int, **extra):
        body = {"asset_ref_id": asset_ref_id, "size_bytes": size_bytes}
        body.update(extra)
        return self.client.post_json("/v1/assets/sessions", body, token=self.token)

    def _chunk(self, session_id: str, index: int, data: bytes, **kwargs):
        kwargs.setdefault("token", self.token)
        return self.client.post(
            f"/v1/assets/sessions/{session_id}/chunks?index={index}", data, **kwargs
        )

    def _complete(self, session_id: str, **kwargs):
        kwargs.setdefault("token", self.token)
        return self.client.post(
            f"/v1/assets/sessions/{session_id}/complete", b"", **kwargs
        )

    def _abandon(self, session_id: str, **kwargs):
        kwargs.setdefault("token", self.token)
        return self.client.request(
            "DELETE", f"/v1/assets/sessions/{session_id}", **kwargs
        )

    def _session_dir(self, session_id: str):
        return self.root / "incoming" / "asset-sessions" / session_id

    def _session_entries(self) -> list:
        sessions_root = self.root / "incoming" / "asset-sessions"
        if not sessions_root.is_dir():
            return []
        return sorted(entry.name for entry in sessions_root.iterdir())

    def _open_session(self, size_bytes: int = len(CONTENT)) -> str:
        asset_ref_id = self._create_reference()
        started = self._start(asset_ref_id, size_bytes)
        self.assertEqual(200, started.status, started.body[:300])
        return started.json()["session_id"]

    # --- happy path -------------------------------------------------------------
    def test_create_returns_limits_and_zero_state(self) -> None:
        asset_ref_id = self._create_reference(byte_size_hint=len(CONTENT))
        result = self._start(asset_ref_id, len(CONTENT))
        self.assertEqual(200, result.status, result.body[:300])
        payload = result.json()
        self.assertEqual(1, payload["schema_version"])
        self.assertEqual(0, payload["received_bytes"])
        self.assertEqual(UPLOAD_CHUNK_BYTES, payload["chunk_size"])
        self.assertEqual(ASSET_MAX_BYTES, payload["max_bytes"])
        session_id = payload["session_id"]
        self.assertRegex(session_id, r"^[0-9a-f]{32}$")
        self.assertTrue((self._session_dir(session_id) / "meta.json").is_file())
        self.assertEqual(0, self.db_count("blobs"))

    def test_multi_chunk_round_trip_verifies_blob(self) -> None:
        content = b"A" * 700 + b"B" * 300
        expected_sha = hashlib.sha256(content).hexdigest()
        asset_ref_id = self._create_reference(byte_size_hint=len(content))
        started = self._start(
            asset_ref_id, len(content), mime_type="application/octet-stream"
        )
        self.assertEqual(200, started.status, started.body[:300])
        session_id = started.json()["session_id"]

        received = 0
        for index, piece in enumerate((content[:300], content[300:600], content[600:])):
            chunk = self._chunk(session_id, index, piece)
            self.assertEqual(200, chunk.status, chunk.body[:300])
            received += len(piece)
            payload = chunk.json()
            self.assertEqual(session_id, payload["session_id"])
            self.assertEqual(1, payload["schema_version"])
            self.assertEqual(received, payload["received_bytes"])
            self.assertEqual(index + 1, payload["next_index"])

        done = self._complete(session_id)
        self.assertEqual(200, done.status, done.body[:300])
        payload = done.json()
        # Identical shape to a successful single-shot POST /v1/assets.
        self.assertEqual(
            {
                "asset_ref_id",
                "status",
                "blob_sha256",
                "size_bytes",
                "duplicate_blob",
                "verified_at",
            },
            set(payload),
        )
        self.assertEqual(asset_ref_id, payload["asset_ref_id"])
        self.assertEqual("verified_blob", payload["status"])
        self.assertEqual(expected_sha, payload["blob_sha256"])
        self.assertEqual(len(content), payload["size_bytes"])
        self.assertFalse(payload["duplicate_blob"])
        blob_path = self.root / "blobs" / "sha256" / expected_sha[:2] / expected_sha
        self.assertEqual(content, blob_path.read_bytes())
        row = self.db_rows("SELECT * FROM asset_refs WHERE id = ?", (asset_ref_id,))[0]
        self.assertEqual("verified_blob", row["status"])
        self.assertEqual(expected_sha, row["blob_sha256"])
        blob_row = self.db_rows("SELECT * FROM blobs WHERE sha256 = ?", (expected_sha,))[0]
        self.assertEqual("application/octet-stream", blob_row["mime_hint"])
        # Session bytes are operational state and are removed on completion.
        self.assertFalse(self._session_dir(session_id).exists())
        self.assertFalse(self.service.assets.has_upload_session(session_id))
        self.assertNotIn(session_id, self._session_entries())

    def test_complete_payload_matches_single_shot_upload(self) -> None:
        content = b"single shot comparison"
        first = self._create_reference(byte_size_hint=len(content))
        single = self.client.post(
            f"/v1/assets?asset_ref_id={first}", content, token=self.token
        )
        self.assertEqual(200, single.status, single.body[:200])
        single_keys = set(single.json())

        second = self._create_reference(
            asset_key="asset-2", byte_size_hint=len(content), message_key="m2"
        )
        started = self._start(second, len(content))
        session_id = started.json()["session_id"]
        self.assertEqual(200, self._chunk(session_id, 0, content).status)
        done = self._complete(session_id)
        self.assertEqual(200, done.status, done.body[:200])
        self.assertEqual(single_keys, set(done.json()))

    # --- declared size ceiling --------------------------------------------------
    def test_one_gib_declared_size_is_accepted(self) -> None:
        asset_ref_id = self._create_reference()
        started = self._start(asset_ref_id, ASSET_MAX_BYTES)
        self.assertEqual(200, started.status, started.body[:300])
        payload = started.json()
        self.assertEqual(ASSET_MAX_BYTES, payload["max_bytes"])
        self.assertEqual(UPLOAD_CHUNK_BYTES, payload["chunk_size"])
        abandoned = self._abandon(payload["session_id"])
        self.assertEqual(200, abandoned.status, abandoned.body[:200])
        self.assertEqual({"session_id": payload["session_id"], "abandoned": True}, abandoned.json())

    def test_size_over_one_gib_is_413(self) -> None:
        asset_ref_id = self._create_reference()
        result = self._start(asset_ref_id, ASSET_MAX_BYTES + 1)
        self.assertEqual(413, result.status, result.body[:300])
        self.assertEqual(errors.PAYLOAD_TOO_LARGE, result.json()["error"]["code"])
        self.assertEqual([], self._session_entries())
        self.assertEqual(0, self.db_count("blobs"))

    def test_chunk_body_over_chunk_limit_is_413(self) -> None:
        asset_ref_id = self._create_reference()
        started = self._start(asset_ref_id, 4096)
        session_id = started.json()["session_id"]
        with unittest.mock.patch("cca.api.server.UPLOAD_CHUNK_BYTES", 1024):
            result = self._chunk(session_id, 0, b"x" * 2048)
        self.assertEqual(413, result.status, result.body[:300])
        self.assertEqual(errors.PAYLOAD_TOO_LARGE, result.json()["error"]["code"])
        # The rejected chunk was not recorded.
        meta = self.service.assets.upload_session_meta(session_id)
        self.assertEqual(0, meta["received_bytes"])
        self.assertEqual(0, meta["next_index"])

    # --- ordering / completeness ------------------------------------------------
    def test_out_of_order_and_duplicate_chunks_are_409(self) -> None:
        session_id = self._open_session(size_bytes=100)
        skipped = self._chunk(session_id, 1, b"x" * 10)
        self.assertEqual(409, skipped.status, skipped.body[:200])
        self.assertEqual(errors.CHUNK_OUT_OF_ORDER, skipped.json()["error"]["code"])
        self.assertEqual(200, self._chunk(session_id, 0, b"x" * 10).status)
        duplicate = self._chunk(session_id, 0, b"x" * 10)
        self.assertEqual(409, duplicate.status, duplicate.body[:200])
        self.assertEqual(errors.CHUNK_OUT_OF_ORDER, duplicate.json()["error"]["code"])
        far = self._chunk(session_id, 3, b"x" * 10)
        self.assertEqual(409, far.status, far.body[:200])

    def test_complete_without_chunks_is_415(self) -> None:
        session_id = self._open_session(size_bytes=10)
        result = self._complete(session_id)
        self.assertEqual(415, result.status, result.body[:300])
        self.assertEqual(errors.EMPTY_BODY, result.json()["error"]["code"])
        # The session survives a premature complete so the client can resume.
        self.assertTrue(self.service.assets.has_upload_session(session_id))
        self.assertEqual(200, self._chunk(session_id, 0, b"0123456789").status)
        self.assertEqual(200, self._complete(session_id).status)

    def test_complete_before_all_bytes_is_409_then_completes(self) -> None:
        session_id = self._open_session(size_bytes=20)
        self.assertEqual(200, self._chunk(session_id, 0, b"a" * 10).status)
        early = self._complete(session_id)
        self.assertEqual(409, early.status, early.body[:300])
        self.assertEqual(errors.UPLOAD_INCOMPLETE, early.json()["error"]["code"])
        self.assertEqual(200, self._chunk(session_id, 1, b"b" * 10).status)
        self.assertEqual(200, self._complete(session_id).status)

    def test_chunk_overflowing_declared_size_is_409(self) -> None:
        session_id = self._open_session(size_bytes=20)
        self.assertEqual(200, self._chunk(session_id, 0, b"a" * 10).status)
        overflow = self._chunk(session_id, 1, b"b" * 15)
        self.assertEqual(409, overflow.status, overflow.body[:300])
        self.assertEqual(errors.SIZE_MISMATCH, overflow.json()["error"]["code"])
        # Retrying the same index with matching bytes still works.
        self.assertEqual(200, self._chunk(session_id, 1, b"b" * 10).status)
        self.assertEqual(200, self._complete(session_id).status)

    # --- hash / abandon / lookup ------------------------------------------------
    def test_expected_sha_mismatch_is_409_and_retryable_after_abandon(self) -> None:
        asset_ref_id = self._create_reference(byte_size_hint=len(CONTENT))
        wrong_sha = hashlib.sha256(OTHER_CONTENT).hexdigest()
        started = self._start(
            asset_ref_id, len(CONTENT), expected_sha256=wrong_sha
        )
        self.assertEqual(200, started.status, started.body[:300])
        session_id = started.json()["session_id"]
        self.assertEqual(200, self._chunk(session_id, 0, CONTENT).status)
        mismatch = self._complete(session_id)
        self.assertEqual(409, mismatch.status, mismatch.body[:300])
        self.assertEqual(errors.SHA256_MISMATCH, mismatch.json()["error"]["code"])
        row = self.db_rows(
            "SELECT status, last_error_code FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )[0]
        self.assertEqual("failed", row["status"])
        self.assertEqual("sha256_mismatch", row["last_error_code"])
        self.assertEqual(0, self.db_count("blobs"))
        self.assertEqual([], self.blob_files())
        # The session is kept for inspection/retry and can be abandoned.
        abandoned = self._abandon(session_id)
        self.assertEqual(200, abandoned.status, abandoned.body[:200])
        self.assertFalse(self._session_dir(session_id).exists())

    def test_abandon_removes_session(self) -> None:
        session_id = self._open_session(size_bytes=len(CONTENT))
        self.assertEqual(200, self._chunk(session_id, 0, CONTENT).status)
        abandoned = self._abandon(session_id)
        self.assertEqual(200, abandoned.status, abandoned.body[:300])
        self.assertEqual({"session_id": session_id, "abandoned": True}, abandoned.json())
        self.assertFalse(self._session_dir(session_id).exists())
        self.assertEqual([], self._session_entries())
        self.assertEqual(404, self._complete(session_id).status)
        self.assertEqual(404, self._abandon(session_id).status)

    def test_unknown_and_malformed_sessions_are_404(self) -> None:
        for session_id in ("0" * 32, "not-a-session-id", "A" * 32, "0" * 31):
            chunk = self._chunk(session_id, 0, b"x")
            self.assertEqual(404, chunk.status, chunk.body[:200])
            self.assertEqual(
                errors.UNKNOWN_UPLOAD_SESSION, chunk.json()["error"]["code"]
            )
            self.assertEqual(404, self._complete(session_id).status)
            self.assertEqual(404, self._abandon(session_id).status)

    def test_unknown_asset_ref_is_404(self) -> None:
        result = self._start("00000000-0000-0000-0000-000000000000", 10)
        self.assertEqual(404, result.status, result.body[:300])
        self.assertEqual(errors.UNKNOWN_ASSET_REF, result.json()["error"]["code"])

    def test_invalid_create_requests_are_400(self) -> None:
        asset_ref_id = self._create_reference()
        cases = (
            {"size_bytes": 10},
            {"asset_ref_id": "", "size_bytes": 10},
            {"asset_ref_id": asset_ref_id},
            {"asset_ref_id": asset_ref_id, "size_bytes": 0},
            {"asset_ref_id": asset_ref_id, "size_bytes": -1},
            {"asset_ref_id": asset_ref_id, "size_bytes": "10"},
            {"asset_ref_id": asset_ref_id, "size_bytes": True},
            {"asset_ref_id": asset_ref_id, "size_bytes": 10, "expected_sha256": "zz"},
            {"asset_ref_id": asset_ref_id, "size_bytes": 10, "mime_type": 5},
            {
                "asset_ref_id": asset_ref_id,
                "size_bytes": 10,
                "mime_type": "x" * 201,
            },
        )
        for case in cases:
            result = self.client.post_json(
                "/v1/assets/sessions", case, token=self.token
            )
            self.assertEqual(400, result.status, (case, result.body[:200]))
            self.assertEqual(errors.INVALID_REQUEST, result.json()["error"]["code"])
        malformed = self.client.post(
            "/v1/assets/sessions", b"not-json", token=self.token
        )
        self.assertEqual(400, malformed.status)
        self.assertEqual(errors.INVALID_JSON, malformed.json()["error"]["code"])
        not_object = self.client.post_json(
            "/v1/assets/sessions", ["not", "an", "object"], token=self.token
        )
        self.assertEqual(400, not_object.status)
        self.assertEqual([], self._session_entries())

    # --- scope / auth / HTTP method --------------------------------------------
    def test_cross_scope_session_access_is_404(self) -> None:
        asset_ref_id = self._create_reference(byte_size_hint=len(CONTENT))
        token_a = self.token
        started = self._start(asset_ref_id, len(CONTENT))
        self.assertEqual(200, started.status, started.body[:300])
        session_id = started.json()["session_id"]

        self.rotate_pairing_code()
        self.pair(account_scope="scope-b", client_name="scope-b-client")
        token_b = self.token
        self.assertNotEqual(token_a, token_b)

        # B cannot see A's session, A's asset reference, or its state.
        self.assertEqual(404, self._chunk(session_id, 0, CONTENT).status)
        self.assertEqual(404, self._complete(session_id).status)
        self.assertEqual(404, self._abandon(session_id).status)
        create_b = self._start(asset_ref_id, len(CONTENT))
        self.assertEqual(404, create_b.status, create_b.body[:200])
        self.assertEqual(errors.UNKNOWN_ASSET_REF, create_b.json()["error"]["code"])
        self.assertEqual(errors.UNKNOWN_ASSET_REF, self._start(
            "00000000-0000-0000-0000-000000000000", 10
        ).json()["error"]["code"])

        # A can still resume and verify its own upload.
        self.assertEqual(200, self._chunk(session_id, 0, CONTENT, token=token_a).status)
        done = self._complete(session_id, token=token_a)
        self.assertEqual(200, done.status, done.body[:300])
        self.assertEqual(hashlib.sha256(CONTENT).hexdigest(), done.json()["blob_sha256"])

    def test_session_routes_require_auth(self) -> None:
        session_id = "0" * 32
        no_token = self.client.post_json(
            "/v1/assets/sessions", {"asset_ref_id": "x", "size_bytes": 1}
        )
        self.assertEqual(401, no_token.status)
        self.assertEqual(errors.UNAUTHORIZED, no_token.json()["error"]["code"])
        for result in (
            self.client.post(
                f"/v1/assets/sessions/{session_id}/chunks?index=0", b"x"
            ),
            self.client.post(f"/v1/assets/sessions/{session_id}/complete", b""),
            self.client.request("DELETE", f"/v1/assets/sessions/{session_id}"),
        ):
            self.assertEqual(401, result.status)
            self.assertEqual(errors.UNAUTHORIZED, result.json()["error"]["code"])

    def test_session_path_methods(self) -> None:
        session_id = "0" * 32
        get_session = self.client.get(
            f"/v1/assets/sessions/{session_id}", token=self.token
        )
        self.assertEqual(405, get_session.status)
        self.assertIn("DELETE", get_session.headers.get("allow", ""))
        get_chunks = self.client.get(
            f"/v1/assets/sessions/{session_id}/chunks", token=self.token
        )
        self.assertEqual(405, get_chunks.status)
        self.assertIn("POST", get_chunks.headers.get("allow", ""))
        get_create = self.client.get("/v1/assets/sessions", token=self.token)
        self.assertEqual(405, get_create.status)
        self.assertIn("POST", get_create.headers.get("allow", ""))

    def test_single_shot_upload_path_still_works(self) -> None:
        content = b"small-file-path"
        asset_ref_id = self._create_reference(byte_size_hint=len(content))
        result = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}", content, token=self.token
        )
        self.assertEqual(200, result.status, result.body[:300])
        self.assertEqual("verified_blob", result.json()["status"])
        self.assertLessEqual(len(content), ASSET_BODY_LIMIT)


class MultiAccountUploadSessionTests(ArchiveTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.router = AccountRouter(self.service)
        self.service.account_router = self.router
        factory = EventFactory("acct-upload")
        self.post_events_results(
            [
                factory.message_observed("conv-acct-1", "m1", "account body"),
                factory.asset_referenced(
                    "conv-acct-1",
                    "m1",
                    "asset-acct-1",
                    byte_size_hint=len(CONTENT),
                ),
            ]
        )
        self.account = self.router.service_for_scope("acct-upload")
        row = self.account.db.query_one(
            "SELECT id FROM asset_refs WHERE asset_key = ?", ("asset-acct-1",)
        )
        self.assertIsNotNone(row)
        self.asset_ref_id = row["id"]

    def test_session_is_created_and_completed_in_owning_account_root(self) -> None:
        started = self.client.post_json(
            "/v1/assets/sessions",
            {"asset_ref_id": self.asset_ref_id, "size_bytes": len(CONTENT)},
            token=self.token,
        )
        self.assertEqual(200, started.status, started.body[:300])
        session_id = started.json()["session_id"]
        account_session = (
            self.account.root.incoming_dir / "asset-sessions" / session_id
        )
        control_session = (
            self.service.root.incoming_dir / "asset-sessions" / session_id
        )
        self.assertTrue((account_session / "meta.json").is_file())
        self.assertFalse(control_session.exists())
        chunk = self.client.post(
            f"/v1/assets/sessions/{session_id}/chunks?index=0",
            CONTENT,
            token=self.token,
        )
        self.assertEqual(200, chunk.status, chunk.body[:300])
        done = self.client.post(
            f"/v1/assets/sessions/{session_id}/complete", b"", token=self.token
        )
        self.assertEqual(200, done.status, done.body[:300])
        expected_sha = hashlib.sha256(CONTENT).hexdigest()
        row = self.account.db.query_one(
            "SELECT status, blob_sha256 FROM asset_refs WHERE id = ?",
            (self.asset_ref_id,),
        )
        self.assertEqual("verified_blob", row["status"])
        self.assertEqual(expected_sha, row["blob_sha256"])
        self.assertTrue(
            (self.account.root.root / "blobs" / "sha256" / expected_sha[:2] / expected_sha).is_file()
        )
        # The control root index did not receive the asset.
        self.assertIsNone(
            self.service.db.query_one(
                "SELECT id FROM asset_refs WHERE id = ?", (self.asset_ref_id,)
            )
        )
        self.assertFalse(account_session.exists())

    def test_other_account_scope_cannot_resume_session(self) -> None:
        started = self.client.post_json(
            "/v1/assets/sessions",
            {"asset_ref_id": self.asset_ref_id, "size_bytes": len(CONTENT)},
            token=self.token,
        )
        self.assertEqual(200, started.status, started.body[:300])
        session_id = started.json()["session_id"]
        token_a = self.token
        self.rotate_pairing_code()
        self.pair(account_scope="scope-b", client_name="scope-b-client")
        self.assertNotEqual(token_a, self.token)
        chunk = self.client.post(
            f"/v1/assets/sessions/{session_id}/chunks?index=0",
            CONTENT,
            token=self.token,
        )
        self.assertEqual(404, chunk.status, chunk.body[:300])
        self.assertEqual(errors.UNKNOWN_UPLOAD_SESSION, chunk.json()["error"]["code"])
        self.assertTrue(self.account.assets.has_upload_session(session_id))
        # The creating scope can still finish the upload.
        self.assertEqual(
            200,
            self.client.post(
                f"/v1/assets/sessions/{session_id}/chunks?index=0",
                CONTENT,
                token=token_a,
            ).status,
        )
        done = self.client.post(
            f"/v1/assets/sessions/{session_id}/complete", b"", token=token_a
        )
        self.assertEqual(200, done.status, done.body[:300])
        self.assertEqual(
            hashlib.sha256(CONTENT).hexdigest(), json.loads(done.body)["blob_sha256"]
        )
