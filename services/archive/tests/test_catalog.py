"""Conversation catalog Markdown: order, links, incremental preservation, deletions."""

from __future__ import annotations

from tests.support import ArchiveTestBase, EventFactory


class CatalogTests(ArchiveTestBase):
    def _seed(self) -> tuple[str, str]:
        factory = EventFactory()
        self.post_events_results(
            [
                factory.conversation_observed(
                    "chatgpt:conv-catalog-1", title="第一会话", visible_message_refs=["c1"]
                ),
                factory.message_observed("chatgpt:conv-catalog-1", "c1", "one", role="user"),
                factory.conversation_observed(
                    "chatgpt:conv-catalog-2", title="第二会话", visible_message_refs=["c2"]
                ),
                factory.message_observed("chatgpt:conv-catalog-2", "c2", "two", role="user"),
            ]
        )
        rows = self.service.db.query_all(
            "SELECT id, source_key, scope_id FROM conversations ORDER BY source_key"
        )
        self.assertEqual(2, len(rows))
        for row in rows:
            self.service.render(row["id"])
        self.service.update_catalog(
            [
                {"conversation_ref": rows[0]["source_key"], "title": "第一会话"},
                {"conversation_ref": rows[1]["source_key"], "title": "第二会话"},
            ],
            complete=True,
        )
        return rows[0]["source_key"], rows[1]["source_key"]

    def _refs(self) -> tuple[str, str]:
        rows = self.service.db.query_all(
            "SELECT source_key FROM conversations ORDER BY source_key"
        )
        return rows[0]["source_key"], rows[1]["source_key"]

    def test_catalog_uses_provider_order_and_links_views(self) -> None:
        first, second = self._seed()
        self.service.update_catalog(
            [
                {"conversation_ref": second, "title": "第二会话"},
                {"conversation_ref": first, "title": "第一会话"},
            ],
            complete=True,
        )
        text = (self.service.catalog.index_path).read_text("utf-8")
        self.assertLess(text.index("第二会话"), text.index("第一会话"))
        self.assertIn("](<", text)
        self.assertEqual(2, text.count(".md>"))

    def test_incremental_first_page_never_marks_absent_as_deleted(self) -> None:
        first, second = self._seed()
        self.service.update_catalog(
            [{"conversation_ref": first, "title": "第一会话"}],
            complete=False,
        )
        data = self.service.catalog.load()
        refs = [entry["conversation_ref"] for entry in data["items"]]
        self.assertIn(first, refs)
        self.assertIn(second, refs)
        self.assertEqual([], data["deleted"])

    def test_complete_catalog_moves_missing_to_deleted_section(self) -> None:
        first, second = self._seed()
        self.service.update_catalog(
            [{"conversation_ref": first, "title": "第一会话"}],
            complete=True,
        )
        data = self.service.catalog.load()
        self.assertEqual([first], [entry["conversation_ref"] for entry in data["items"]])
        self.assertEqual([second], [entry["conversation_ref"] for entry in data["deleted"]])
        text = self.service.catalog.index_path.read_text("utf-8")
        self.assertIn("## 已删除会话", text)
        self.assertIn("第二会话", text)

    def test_http_catalog_route_uses_authenticated_service(self) -> None:
        first, _second = self._seed()
        result = self.client.post_json(
            "/v1/catalog",
            {
                "schema_version": 1,
                "account_scope": "local-profile-1",
                "complete": False,
                "items": [{"conversation_ref": first, "title": "第一会话"}],
            },
            token=self.token,
        )
        self.assertEqual(200, result.status, result.body[:500])
        payload = result.json()
        self.assertEqual(True, payload["ok"])
        self.assertEqual(2, payload["items"])

    def test_ingest_refreshes_catalog_without_extension_publish(self) -> None:
        """The database is the catalog authority: a capture batch alone updates it."""
        self.service.auto_render = True
        factory = EventFactory()
        self.post_events_results(
            [
                factory.conversation_observed(
                    "chatgpt:conv-auto-1", title="自动目录会话", visible_message_refs=["a1"]
                ),
                factory.message_observed("chatgpt:conv-auto-1", "a1", "hello", role="user"),
            ]
        )
        data = self.service.catalog.load()
        self.assertEqual(
            ["chatgpt:conv-auto-1"],
            [entry["conversation_ref"] for entry in data["items"]],
        )
        self.assertIsInstance(data.get("updated_at"), str)
        text = self.service.catalog.index_path.read_text("utf-8")
        self.assertIn("自动目录会话", text)
        self.assertIn("_目录更新：", text)
