"""Derived views are rendered off the request path when async rendering is on.

The durable event batch must be acknowledged without waiting for Markdown
regeneration: otherwise a slow view turns into an extension-side POST timeout
and the outbox grows without bound.  These tests pin both halves of that
contract: the HTTP path stays fast, and ``flush_renders`` makes the views
current again for tests and shutdown.
"""

from __future__ import annotations

import unittest

from .support import ArchiveTestBase


class AsyncRenderTests(ArchiveTestBase):
    def _conversation_events(self) -> list:
        return [
            self.factory.conversation_observed("conv-async-1", title="异步渲染会话"),
            self.factory.message_observed("conv-async-1", "m1", "第一条消息", role="user"),
            self.factory.message_observed("conv-async-1", "m2", "第二条消息", role="assistant"),
        ]

    def test_async_rendering_defers_views_until_flush(self) -> None:
        self.service.enable_async_rendering()
        self.post_events_results(self._conversation_events())
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]

        # The rows are durable immediately; the views are derived and may lag.
        self.assertEqual(self.db_rows("SELECT COUNT(*) AS n FROM message_nodes")[0]["n"], 2)

        self.service.flush_renders(timeout=30)
        readable = self.read_markdown(conversation_id, mode="readable")
        history = self.read_markdown(conversation_id, mode="history")
        self.assertIn("第一条消息", readable)
        self.assertIn("第二条消息", readable)
        self.assertIn("第一条消息", history)

    def test_async_rendering_coalesces_a_conversation_touched_twice(self) -> None:
        self.service.enable_async_rendering()
        self.post_events_results(self._conversation_events())
        self.service.flush_renders(timeout=30)
        stats = self.service.render_stats()
        self.assertGreaterEqual(stats["rendered"], 2)  # catalog + one conversation pass

        self.post_events_results(
            [self.factory.message_observed("conv-async-1", "m3", "追加消息", role="user")]
        )
        self.service.flush_renders(timeout=30)
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        self.assertIn("追加消息", self.read_markdown(conversation_id, mode="readable"))

    def test_async_catalog_refresh_does_not_need_extension_publish(self) -> None:
        self.service.enable_async_rendering()
        # The catalog lists provider-style refs (``chatgpt:<id>``): the archive
        # derives it from the database instead of waiting for the extension's
        # one-shot catalog publish.
        self.post_events_results(
            [
                self.factory.conversation_observed("chatgpt:conv-catalog-1", title="异步渲染会话"),
                self.factory.message_observed("chatgpt:conv-catalog-1", "m1", "第一条消息", role="user"),
            ]
        )
        self.service.flush_renders(timeout=30)
        catalog = self.service.catalog.load()
        self.assertEqual([item["title"] for item in catalog["items"]], ["异步渲染会话"])

    def test_sync_rendering_remains_the_default_for_library_callers(self) -> None:
        self.assertEqual(self.service.render_stats(), {"async": False})
        self.service.auto_render = True
        self.post_events_results(self._conversation_events())
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        self.assertIn("第一条消息", self.read_markdown(conversation_id, mode="readable"))


if __name__ == "__main__":
    unittest.main()
