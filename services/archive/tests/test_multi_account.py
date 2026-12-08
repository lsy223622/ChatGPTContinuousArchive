"""Multi-account routing: account scopes get independent archive roots."""

from __future__ import annotations

from cca.multi_account import AccountRouter

from tests.support import ArchiveTestBase, EventFactory


class MultiAccountRoutingTests(ArchiveTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.router = AccountRouter(self.service)
        self.service.account_router = self.router

    def test_status_requests_release_controller_and_account_connections(self) -> None:
        account = self.router.service_for_scope("acct-connections")
        databases = [self.service.db, account.db]
        baseline = [len(db._connections) for db in databases]
        for _ in range(3):
            self.get_json("/v1/status")
        self.assertEqual(baseline, [len(db._connections) for db in databases])

    def test_events_with_different_account_scopes_use_different_roots(self) -> None:
        factory_a = EventFactory("acct-a")
        self.post_events_results(
            [
                factory_a.conversation_observed(
                    "conv-a-1", title="Account A", visible_message_refs=["a1"]
                ),
                factory_a.message_observed("conv-a-1", "a1", "A body", role="user"),
            ]
        )
        factory_b = EventFactory("acct-b")
        self.post_events_results(
            [
                factory_b.conversation_observed(
                    "conv-b-1", title="Account B", visible_message_refs=["b1"]
                ),
                factory_b.message_observed("conv-b-1", "b1", "B body", role="user"),
            ]
        )
        service_a = self.router.service_for_scope("acct-a")
        service_b = self.router.service_for_scope("acct-b")
        self.assertNotEqual(service_a.root.root, service_b.root.root)
        self.assertNotEqual(service_a.root.root, self.service.root.root)
        self.assertIn("accounts", service_a.root.root.parts)
        self.assertEqual(1, service_a.db.scalar("SELECT COUNT(*) FROM conversations"))
        self.assertEqual(1, service_b.db.scalar("SELECT COUNT(*) FROM conversations"))
        self.assertEqual(0, self.service.db.scalar("SELECT COUNT(*) FROM conversations"))

    def test_catalog_email_is_used_by_viewer_and_survives_catalog_refresh(self) -> None:
        from cca.viewer import Viewer

        payload = {
            "schema_version": 1, "account_scope": "acct-email",
            "items": [], "complete": False, "account_email": "viewer@example.invalid",
        }
        response = self.client.post_json("/v1/catalog", payload, token=self.token)
        self.assertEqual(200, response.status, response.body)
        viewer = Viewer(self.service.root.root)
        self.assertEqual("viewer@example.invalid", viewer.account_label("acct-email"))
        del payload["account_email"]
        response = self.client.post_json("/v1/catalog", payload, token=self.token)
        self.assertEqual(200, response.status)
        self.assertEqual("viewer@example.invalid", viewer.account_label("acct-email"))
        payload["account_email"] = "invalid"
        response = self.client.post_json("/v1/catalog", payload, token=self.token)
        self.assertEqual(400, response.status)

    def test_status_aggregates_control_and_account_roots(self) -> None:
        factory = EventFactory("acct-status")
        self.post_events_results(
            [
                factory.conversation_observed(
                    "conv-status-1", visible_message_refs=["s1"]
                ),
                factory.message_observed("conv-status-1", "s1", "status", role="user"),
            ]
        )
        status = self.router.status(scope_id=None)
        self.assertGreaterEqual(status["conversations"], 1)
        self.assertGreaterEqual(status["events"], 2)
