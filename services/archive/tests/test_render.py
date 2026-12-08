"""Markdown renderer: completeness, determinism and injection safety."""

from __future__ import annotations

import hashlib

from cca import errors

from tests.support import ArchiveTestBase

MALICIOUS_TEXT = "\n".join(
    [
        '<script>alert("x")</script>',
        '<img src=x onerror=alert(1)>',
        "# Heading injected",
        "- list item injected",
        "1. ordered injected",
        "A | B | C",
        "[link](javascript:alert(2))",
        "*emphasis* and _emph_ and `code` and ~~strike~~",
        "<iframe src=javascript:alert(3)></iframe>",
        "normal - dash and under_score and conv-smoke-1 and visible_dom_only",
    ]
)


class RenderTests(ArchiveTestBase):
    def _build_malicious_conversation(self) -> str:
        conversation = self.factory.conversation_observed(
            "conv-smoke-1",
            title='Injected <script>alert("t")</script> # heading',
            visible_message_refs=["m1"],
        )
        message = self.factory.message_observed(
            "conv-smoke-1", "m1", MALICIOUS_TEXT, role="assistant"
        )
        asset = self.factory.asset_referenced(
            "conv-smoke-1",
            "m1",
            "asset-1",
            display_name='<img onerror=x>.txt',
            mime_hint="text/plain<script>",
            byte_size_hint=11,
        )
        self.post_events_results([conversation, message, asset])
        return self.db_rows("SELECT id FROM conversations")[0]["id"]

    def test_render_escapes_malicious_html_and_markdown(self) -> None:
        conversation_id = self._build_malicious_conversation()
        markdown = self.read_markdown(conversation_id)
        for forbidden in (
            "<script",
            "<img",
            "<iframe",
            "<svg",
            "](javascript:",
            "](http",
            "<a href",
            "| B |",
        ):
            self.assertNotIn(forbidden, markdown, forbidden)
        # Raw HTML is entity-escaped, not dropped.
        self.assertIn("&lt;script&gt;", markdown)
        self.assertIn("&lt;img", markdown)
        # Markdown structure cannot be injected from message text.
        self.assertNotIn("\n# Heading injected", markdown)
        self.assertNotIn("\n- list item injected", markdown)
        self.assertNotIn("\n1. ordered injected", markdown)
        self.assertNotIn("\n=== ", markdown)
        # Links/emphasis/backticks are neutralized.
        self.assertIn("\\[link\\]", markdown)
        self.assertNotIn("](javascript", markdown)
        self.assertIn("\\*emphasis\\*", markdown)
        # ...but ordinary prose stays readable (no per-character escape noise).
        self.assertIn(
            "normal - dash and under_score and conv-smoke-1 and visible_dom_only",
            markdown,
        )
        self.assertNotIn("visible\\_dom\\_only", markdown)
        self.assertNotIn("conv\\-smoke\\-1", markdown)

    def test_http_ingest_auto_renders_both_views(self) -> None:
        self.service.auto_render = True
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-auto-render-1",
                    title="Auto render",
                    visible_message_refs=["m1"],
                ),
                self.factory.message_observed(
                    "conv-auto-render-1", "m1", "auto-rendered body", role="user"
                ),
            ]
        )
        conversation = self.db_rows("SELECT id, scope_id FROM conversations")[0]
        readable = (
            self.service.root.root
            / "views"
            / "markdown"
            / conversation["scope_id"]
            / f"{conversation['id']}.md"
        )
        history = (
            self.service.root.root
            / "views"
            / "markdown-history"
            / conversation["scope_id"]
            / f"{conversation['id']}.md"
        )
        self.assertTrue(readable.is_file())
        self.assertTrue(history.is_file())
        self.assertIn("auto-rendered body", readable.read_text("utf-8"))

    def test_render_preserves_evidence_versions_edges_and_assets(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-synthetic-1",
                    title="Synthetic conversation",
                    visible_message_refs=["u1"],
                    disappeared_message_refs=["gone-1"],
                ),
                self.factory.message_observed(
                    "conv-synthetic-1", "u1", "question", role="user", sequence=1
                ),
                self.factory.message_observed(
                    "conv-synthetic-1",
                    "a1",
                    "first streaming",
                    parent_key="u1",
                    stream_state="streaming",
                    sequence=1,
                ),
                self.factory.message_observed(
                    "conv-synthetic-1",
                    "a1",
                    "final answer",
                    parent_key="u1",
                    stream_state="settled",
                    sequence=2,
                ),
                self.factory.asset_referenced(
                    "conv-synthetic-1", "a1", "asset-1", byte_size_hint=11
                ),
                self.factory.envelope(
                    "future_event_v9",
                    "conv-synthetic-1",
                    "a1",
                    {"unknown": True},
                ),
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        markdown = self.read_markdown(conversation_id)
        required = [
            "visible_dom_only",
            "## Coverage and warnings",
            "## Title history",
            "## Messages",
            "role=user",
            "role=assistant",
            "stream_state=`streaming`",
            "stream_state=`settled`",
            "versions: 2",
            "first streaming",
            "final answer",
            "parent: `u1`",  # readable code span, no escape backslashes
            "## Assets",
            "referenced only != backed up",
            "NOT backed up",
            "unknown event type(s) were persisted raw and not projected",
            "disappeared",
            "## Snapshot observations",
        ]
        for fragment in required:
            self.assertIn(fragment, markdown, fragment)
        self.assertNotIn("parent: `u\\1`", markdown)
        self.assertNotIn("conv\\-synthetic\\-1", markdown)

    def test_render_is_deterministic(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-synthetic-1", title="Deterministic"
                ),
                self.factory.message_observed("conv-synthetic-1", "m1", "text"),
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        scope_id = self.db_rows("SELECT scope_id FROM conversations")[0]["scope_id"]
        first = self.read_markdown(conversation_id, mode="readable")
        path = self.root / "views" / "markdown" / scope_id / f"{conversation_id}.md"
        first_bytes = path.read_bytes()
        self.service.render()
        second_bytes = path.read_bytes()
        self.assertEqual(first_bytes, second_bytes)
        self.assertEqual(first.encode("utf-8"), first_bytes)

    def test_render_single_conversation_only(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed("conv-a", title="A"),
                self.factory.message_observed("conv-a", "m1", "text a"),
                self.factory.conversation_observed("conv-b", title="B"),
                self.factory.message_observed("conv-b", "m1", "text b"),
            ]
        )
        rendered_all = self.service.render()
        self.assertEqual(2, len(rendered_all))
        rows = self.db_rows("SELECT id, source_key FROM conversations")
        target = next(row for row in rows if row["source_key"] == "conv-a")
        rendered_one = self.service.render(target["id"])
        self.assertEqual(1, len(rendered_one))
        self.assertIn("text a", self.read_markdown(target["id"]))

    def test_verified_asset_render_shows_blob_hash(self) -> None:
        self.post_events_results(
            [
                self.factory.message_observed(
                    "conv-synthetic-1", "m1", "hello world"
                ),
                self.factory.asset_referenced(
                    "conv-synthetic-1", "m1", "asset-1", byte_size_hint=11
                ),
            ]
        )
        asset_ref_id = self.db_rows("SELECT id FROM asset_refs")[0]["id"]
        upload = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}", b"hello world",
            token=self.token,
        )
        self.assertEqual(200, upload.status)
        digest = hashlib.sha256(b"hello world").hexdigest()
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        markdown = self.read_markdown(conversation_id)
        self.assertIn("verified_blob", markdown)
        self.assertIn(digest, markdown)
        self.assertNotIn("referenced only != backed up", markdown)

    def test_readable_renders_all_nodes_and_latest_settled_version(self) -> None:
        messages = [
            self.factory.message_observed(
                "conv-readable", "u1", "old question", role="user", sequence=1
            ),
            self.factory.message_observed(
                "conv-readable", "a1", "old answer", role="assistant", sequence=2
            ),
            self.factory.message_observed(
                "conv-readable", "u2", "current question", role="user", sequence=3
            ),
            self.factory.message_observed(
                "conv-readable", "a2", "draft answer", role="assistant",
                stream_state="streaming", sequence=4,
            ),
            self.factory.message_observed(
                "conv-readable", "a2", "final answer", role="assistant",
                stream_state="settled", sequence=5,
            ),
        ]
        # The newest snapshot only rendered the last two messages: the readable
        # view must still show the whole archived conversation.
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-readable",
                    title="Readable",
                    visible_message_refs=["u2", "a2"],
                ),
                *messages,
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        readable = self.read_markdown(conversation_id, mode="readable")
        for text in ("old question", "old answer", "current question", "final answer"):
            self.assertIn(text, readable, text)
        # One node -> one rendered message: the streaming draft is superseded by
        # the settled version of the same node.
        self.assertNotIn("draft answer", readable)
        # Header counts every archived logical node, not the snapshot-visible ones.
        self.assertIn("阅读版：完整对话（按本地归档渲染），共 4 条逻辑消息", readable)
        self.assertNotIn("可见逻辑消息", readable)
        self.assertNotIn("未展开", readable)
        # Multi-version nodes keep their note.
        self.assertIn(
            "1 个节点有多个版本；本视图每条只显示最近完成版本，"
            "完整版本树请用 `--mode history`。",
            readable,
        )
        self.assertNotIn("stream_state=", readable)
        self.assertNotIn("u1", readable)
        self.assertNotIn("a1", readable)
        positions = [
            readable.index(text)
            for text in ("old question", "old answer", "current question", "final answer")
        ]
        self.assertEqual(sorted(positions), positions)

    def test_readable_orders_nodes_by_sequence_then_first_seen(self) -> None:
        # Events may arrive out of conversation order (DOM scans, history API
        # backfill): the provider sequence defines the readable order.
        self.post_events_results(
            [
                self.factory.conversation_observed("conv-order", title="Order"),
                self.factory.message_observed(
                    "conv-order", "a1", "second message", role="assistant",
                    sequence=2,
                ),
                self.factory.message_observed(
                    "conv-order", "u2", "third message", role="user", sequence=3
                ),
                self.factory.message_observed(
                    "conv-order", "u1", "first message", role="user", sequence=1
                ),
                self.factory.message_observed(
                    "conv-order", "x1", "unordered message", role="assistant"
                ),
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        readable = self.read_markdown(conversation_id, mode="readable")
        self.assertIn("共 4 条逻辑消息", readable)
        positions = [
            readable.index(text)
            for text in (
                "first message",
                "second message",
                "third message",
                "unordered message",
            )
        ]
        self.assertEqual(sorted(positions), positions)
        # Nodes without a sequence fall back to first-observation order, after
        # the sequenced nodes.
        self.assertLess(readable.index("third message"), readable.index("unordered message"))

    def test_readable_marks_streaming_only_and_branch_uncertainty(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-readable", title="Readable", visible_message_refs=["m1"]
                ),
                self.factory.message_observed(
                    "conv-readable", "m1", "only draft", role="assistant",
                    stream_state="streaming",
                ),
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        readable = self.read_markdown(conversation_id, mode="readable")
        self.assertIn("only draft", readable)
        self.assertIn("未完成", readable)
        self.assertIn("不能证明网页当前选中分支", readable)

    def test_readable_marks_dom_sourced_messages(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-source", title="Source", visible_message_refs=["m1", "m2"]
                ),
                self.factory.message_observed(
                    "conv-source",
                    "m1",
                    "网页捕获到的助手回答内容。",
                    role="assistant",
                    sequence=1,
                ),
                self.factory.message_observed(
                    "conv-source",
                    "m2",
                    "提供方历史接口返回的用户消息内容。",
                    role="user",
                    sequence=2,
                    completeness="provider_history_api",
                ),
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        readable = self.read_markdown(conversation_id, mode="readable")
        self.assertIn("## ChatGPT · ⚠️ DOM 捕获", readable)
        self.assertIn("## 用户", readable)
        self.assertNotIn("## 用户 · ⚠️ DOM 捕获", readable)
        self.assertEqual(1, readable.count("⚠️ DOM 捕获"))
        self.assertIn("网页捕获到的助手回答内容。", readable)
        self.assertIn("提供方历史接口返回的用户消息内容。", readable)

    def test_readable_shows_provider_send_time_and_capture_time_fallback(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-stamp", title="Stamp", visible_message_refs=["m1", "m2"]
                ),
                self.factory.message_observed(
                    "conv-stamp",
                    "m1",
                    "后端原文消息。",
                    role="assistant",
                    sequence=1,
                    completeness="provider_history_api",
                    at="2026-11-01T03:00:00.000Z",
                    provider_created_at="2026-10-27T08:15:42.779Z",
                ),
                self.factory.message_observed(
                    "conv-stamp",
                    "m2",
                    "只有网页捕获的消息。",
                    role="user",
                    sequence=2,
                    at="2026-11-01T03:00:05.000Z",
                ),
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        readable = self.read_markdown(conversation_id, mode="readable")
        self.assertIn("_发送时间：2026-10-27T08:15:42.779Z_", readable)
        self.assertIn("抓取时间：2026-11-01T03:00:05.000Z", readable)
        self.assertIn("发送时间未知", readable)

    def test_readable_renders_archived_structure_blocks(self) -> None:
        message = self.factory.message_observed(
            "conv-structure", "m1", "fallback text", role="assistant"
        )
        message["payload"]["structure"] = [
            {"kind": "paragraph", "text": "A paragraph."},
            {"kind": "heading", "level": 2, "text": "Section"},
            {"kind": "quote", "text": "Quoted line"},
            {"kind": "list", "ordered": False, "items": ["one", "two"]},
            {"kind": "table", "rows": [["A", "B"], ["1", "2"]]},
            {"kind": "code", "language": "python", "text": "print('x')\n"},
            {"kind": "math", "text": "x^2"},
            {"kind": "unsupported", "component": "canvas"},
        ]
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-structure", title="Structure", visible_message_refs=["m1"]
                ),
                message,
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        readable = self.read_markdown(conversation_id, mode="readable")
        self.assertIn("A paragraph.", readable)
        self.assertIn("### Section", readable)
        self.assertIn("> Quoted line", readable)
        self.assertIn("- one", readable)
        self.assertIn("| A | B |", readable)
        self.assertIn("```python", readable)
        self.assertIn("print('x')", readable)
        self.assertIn("$$", readable)
        self.assertIn("未支持富组件：canvas", readable)

    def test_readable_asset_placeholder_and_verified_link(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-assets", title="Assets", visible_message_refs=["m1"]
                ),
                self.factory.message_observed("conv-assets", "m1", "attachment answer"),
                self.factory.asset_referenced(
                    "conv-assets", "m1", "asset-ref", display_name="notes.txt",
                    mime_hint="text/plain", byte_size_hint=11,
                ),
            ]
        )
        conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
        readable = self.read_markdown(conversation_id, mode="readable")
        self.assertIn("notes.txt", readable)
        self.assertIn("仅引用，未备份", readable)
        self.assertNotIn("](../../../blobs/", readable)

        asset_ref_id = self.db_rows("SELECT id FROM asset_refs")[0]["id"]
        upload = self.client.post(
            f"/v1/assets?asset_ref_id={asset_ref_id}", b"hello world",
            token=self.token,
        )
        self.assertEqual(200, upload.status)
        readable = self.read_markdown(conversation_id, mode="readable")
        self.assertIn("已验证备份", readable)
        self.assertIn("../../attachments/", readable)
        self.assertIn("notes.txt", readable)
        self.assertNotIn("仅引用，未备份", readable)
