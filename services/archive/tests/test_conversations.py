"""Conversation semantics: streaming versions, aliases, edges, visibility."""

from __future__ import annotations

from cca import errors
from cca.ids import conversation_id as make_conversation_id

from tests.support import ArchiveTestBase


class StreamingVersionTests(ArchiveTestBase):
    def test_five_streaming_text_versions_one_node(self) -> None:
        texts = ["Hel", "Hello", "Hello wor", "Hello world", "Hello world!"]
        events = []
        for index, text in enumerate(texts):
            events.append(
                self.factory.message_observed(
                    "conv-synthetic-1",
                    "synthetic-m1",
                    text,
                    stream_state="streaming" if index < len(texts) - 1 else "settled",
                    sequence=index + 1,
                )
            )
        results = self.post_events_results(events)
        self.assertEqual(
            ["durable_accepted"] * 5, [result["status"] for result in results]
        )
        self.assertEqual(5, self.db_count("events"))
        self.assertEqual(1, self.db_count("message_nodes"))
        self.assertEqual(5, self.db_count("message_versions"))
        self.assertEqual(1, self.db_count("conversations"))
        versions = self.db_rows(
            "SELECT text, observed_at, raw_path FROM message_versions "
            "ORDER BY observed_at"
        )
        self.assertEqual(texts, [row["text"] for row in versions])
        node = self.db_rows("SELECT status FROM message_nodes")[0]
        self.assertEqual("settled", node["status"])
        for row in versions:
            self.assertTrue((self.root / row["raw_path"]).is_file(), row["raw_path"])

    def test_identical_text_is_not_a_new_version(self) -> None:
        first = self.factory.message_observed(
            "conv-synthetic-1", "m1", "same text", stream_state="streaming"
        )
        second = self.factory.message_observed(
            "conv-synthetic-1", "m1", "same text", stream_state="settled"
        )
        self.post_events_results([first, second])
        self.assertEqual(2, self.db_count("events"))
        self.assertEqual(1, self.db_count("message_versions"))
        node = self.db_rows("SELECT status FROM message_nodes")[0]
        self.assertEqual("settled", node["status"])
        # F-06: the content version stays deduplicated, but its latest observed
        # stream state must not remain "streaming" forever.  Raw events keep the
        # full streaming -> settled observation history.
        version = self.db_rows(
            "SELECT stream_state, observed_at FROM message_versions"
        )[0]
        self.assertEqual("settled", version["stream_state"])
        conversation = self.db_rows("SELECT id FROM conversations")[0]
        markdown = self.read_markdown(conversation["id"])
        self.assertIn("stream_state=`settled`", markdown)
        self.assertNotIn("stream_state=`streaming`", markdown)
        raw_events = [
            path.read_text(encoding="utf-8") for path in self.event_files()
        ]
        self.assertTrue(any('"stream_state":"streaming"' in raw for raw in raw_events))
        self.assertTrue(any('"stream_state":"settled"' in raw for raw in raw_events))

    def test_two_conversations_same_text_are_not_merged(self) -> None:
        event_a = self.factory.message_observed("conv-a", "m1", "identical text")
        event_b = self.factory.message_observed("conv-b", "m1", "identical text")
        self.post_events_results([event_a, event_b])
        self.assertEqual(2, self.db_count("conversations"))
        self.assertEqual(2, self.db_count("message_nodes"))
        self.assertEqual(2, self.db_count("message_versions"))
        source_keys = {
            row["source_key"]
            for row in self.db_rows("SELECT source_key FROM conversations")
        }
        self.assertEqual({"conv-a", "conv-b"}, source_keys)


class AliasMergeTests(ArchiveTestBase):
    def test_temporary_key_merges_into_stable_conversation(self) -> None:
        provisional_observation = self.factory.conversation_observed(
            "tmp-9f3a", stable=False, title="Draft conversation"
        )
        provisional_message = self.factory.message_observed(
            "tmp-9f3a", "m1", "hello from provisional", role="user", parent_key=None
        )
        stable_observation = self.factory.conversation_observed(
            "conv-synthetic-1",
            stable=True,
            title="Synthetic conversation",
            aliases=["tmp-9f3a"],
            visible_message_refs=["m1"],
        )
        late_message = self.factory.message_observed(
            "tmp-9f3a", "m2", "reply after merge", parent_key="m1"
        )
        results = self.post_events_results(
            [
                provisional_observation,
                provisional_message,
                stable_observation,
                late_message,
            ]
        )
        self.assertEqual(
            ["durable_accepted"] * 4, [result["status"] for result in results]
        )
        self.assertEqual(1, self.db_count("conversations"))
        conversation = self.db_rows("SELECT * FROM conversations")[0]
        self.assertEqual("conv-synthetic-1", conversation["source_key"])
        self.assertEqual(1, conversation["stable"])
        self.assertEqual("Synthetic conversation", conversation["title"])
        self.assertEqual(
            conversation["id"], make_conversation_id(
                conversation["scope_id"], "conv-synthetic-1"
            )
        )
        self.assertEqual(2, self.db_count("message_nodes"))
        aliases = self.db_rows("SELECT alias, conversation_id FROM conversation_aliases")
        self.assertEqual(1, len(aliases))
        self.assertEqual("tmp-9f3a", aliases[0]["alias"])
        self.assertEqual(conversation["id"], aliases[0]["conversation_id"])
        # All snapshot manifests follow the canonical conversation ID.
        self.assertEqual(2, self.db_count("snapshots"))
        for snapshot in self.db_rows("SELECT conversation_id, manifest_path FROM snapshots"):
            self.assertEqual(conversation["id"], snapshot["conversation_id"])
            self.assertIn(conversation["id"], snapshot["manifest_path"])
        # Edge between the moved message and the late message survived.
        self.assertEqual(1, self.db_count("message_edges"))
        markdown = self.read_markdown(conversation["id"])
        self.assertIn("Synthetic conversation", markdown)
        self.assertIn("hello from provisional", markdown)
        self.assertIn("reply after merge", markdown)

    def test_alias_does_not_merge_unrelated_conversation(self) -> None:
        a = self.factory.conversation_observed("tmp-aaa", stable=False, title="A")
        b = self.factory.conversation_observed("tmp-bbb", stable=False, title="B")
        a_message = self.factory.message_observed("tmp-aaa", "m1", "A text")
        b_message = self.factory.message_observed("tmp-bbb", "m1", "B text")
        stable_a = self.factory.conversation_observed(
            "conv-a", stable=True, title="A stable", aliases=["tmp-aaa"]
        )
        self.post_events_results([a, b, a_message, b_message, stable_a])
        self.assertEqual(2, self.db_count("conversations"))
        source_keys = {
            row["source_key"] for row in self.db_rows("SELECT source_key FROM conversations")
        }
        self.assertEqual({"conv-a", "tmp-bbb"}, source_keys)
        # Only A's message moved onto the stable conversation.
        node_a = self.db_rows(
            "SELECT id FROM message_nodes WHERE provider_message_key = 'm1' "
            "AND conversation_id = ?",
            (make_conversation_id(
                self.db_rows("SELECT scope_id FROM conversations LIMIT 1")[0]["scope_id"],
                "conv-a",
            ),),
        )
        self.assertEqual(1, len(node_a))

    def test_merge_preserves_all_versions(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed("tmp-123", stable=False, title="T"),
                self.factory.message_observed("tmp-123", "m1", "v1"),
                self.factory.message_observed("tmp-123", "m1", "v2"),
            ]
        )
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-stable", stable=True, title="Stable", aliases=["tmp-123"]
                )
            ]
        )
        self.assertEqual(1, self.db_count("conversations"))
        self.assertEqual(2, self.db_count("message_versions"))
        self.assertEqual(1, self.db_count("message_nodes"))
        versions = self.db_rows(
            "SELECT text FROM message_versions ORDER BY observed_at"
        )
        self.assertEqual(["v1", "v2"], [row["text"] for row in versions])

    def test_dom_live_promotion_with_evidence_is_recorded(self) -> None:
        pending_key = "chatgpt-pending:tab-m21"
        stable_key = "chatgpt:123e4567-e89b-12d3-a456-426614174000"
        pending = self.factory.conversation_observed(pending_key, stable=False, title="Draft")
        pending["source"] = "dom_live"
        pending_message = self.factory.message_observed(pending_key, "chatgpt:m1", "hello")
        pending_message["source"] = "dom_live"
        stable = self.factory.conversation_observed(
            stable_key,
            stable=True,
            title="Stable",
            aliases=[pending_key],
            visible_message_refs=["chatgpt:m1"],
        )
        stable["source"] = "dom_live"
        stable["payload"]["promotion_evidence"] = "shared_stable_message_ids"
        self.post_events_results([pending, pending_message, stable])
        self.assertEqual(1, self.db_count("conversations"))
        self.assertEqual(1, self.db_count("message_nodes"))
        rows = self.db_rows("SELECT gap_code FROM compatibility_gaps")
        self.assertFalse(any(row["gap_code"] == "alias_evidence_missing" for row in rows))

    def test_dom_live_id_upgrade_evidence_is_recorded(self) -> None:
        pending_key = "chatgpt-pending:tab-m23"
        stable_key = "chatgpt:223e4567-e89b-12d3-a456-426614174000"
        pending = self.factory.conversation_observed(pending_key, stable=False, title="Draft")
        pending["source"] = "dom_live"
        pending_message = self.factory.message_observed(
            pending_key, "chatgpt:upgraded-message", "same content"
        )
        pending_message["source"] = "dom_live"
        stable = self.factory.conversation_observed(
            stable_key,
            stable=True,
            title="Stable",
            aliases=[pending_key],
            visible_message_refs=["chatgpt:upgraded-message"],
        )
        stable["source"] = "dom_live"
        stable["payload"]["promotion_evidence"] = "stable_message_id_upgrade"
        self.post_events_results([pending, pending_message, stable])
        self.assertEqual(1, self.db_count("conversations"))
        self.assertEqual(1, self.db_count("message_nodes"))
        rows = self.db_rows("SELECT gap_code FROM compatibility_gaps")
        self.assertFalse(any(row["gap_code"] == "alias_evidence_missing" for row in rows))


class EdgeAndVisibilityTests(ArchiveTestBase):
    def test_parent_arriving_after_child_resolves_edge(self) -> None:
        child = self.factory.message_observed(
            "conv-synthetic-1", "child", "child text", parent_key="parent"
        )
        parent = self.factory.message_observed(
            "conv-synthetic-1", "parent", "parent text", parent_key=None
        )
        self.post_events_results([child, parent])
        self.assertEqual(2, self.db_count("message_nodes"))
        self.assertEqual(1, self.db_count("message_edges"))
        self.assertEqual(0, self.db_count("pending_message_edges"))
        edge = self.db_rows("SELECT * FROM message_edges")[0]
        keys = {
            row["id"]: row["provider_message_key"]
            for row in self.db_rows("SELECT id, provider_message_key FROM message_nodes")
        }
        self.assertEqual("parent", keys[edge["parent_node_id"]])
        self.assertEqual("child", keys[edge["child_node_id"]])

    def test_branch_children_are_preserved(self) -> None:
        user = self.factory.message_observed(
            "conv-synthetic-1", "u1", "question", role="user"
        )
        assistant_a = self.factory.message_observed(
            "conv-synthetic-1", "a1", "answer one", parent_key="u1"
        )
        assistant_b = self.factory.message_observed(
            "conv-synthetic-1", "a2", "answer two (regenerated)", parent_key="u1"
        )
        self.post_events_results([user, assistant_a, assistant_b])
        self.assertEqual(2, self.db_count("message_edges"))
        conversation = self.db_rows("SELECT id FROM conversations")[0]
        markdown = self.read_markdown(conversation["id"])
        self.assertIn("children (branches)", markdown)
        self.assertIn("a1", markdown)
        self.assertIn("a2", markdown)

    def test_edit_and_regenerate_keep_versions_and_branches(self) -> None:
        edited_v1 = self.factory.message_observed(
            "conv-synthetic-1", "u1", "first wording", role="user"
        )
        edited_v2 = self.factory.message_observed(
            "conv-synthetic-1", "u1", "edited wording", role="user"
        )
        answer_a = self.factory.message_observed(
            "conv-synthetic-1", "a1", "answer for first", parent_key="u1"
        )
        answer_b = self.factory.message_observed(
            "conv-synthetic-1", "a2", "answer for edited", parent_key="u1"
        )
        self.post_events_results([edited_v1, edited_v2, answer_a, answer_b])
        self.assertEqual(3, self.db_count("message_nodes"))
        self.assertEqual(4, self.db_count("message_versions"))
        self.assertEqual(2, self.db_count("message_edges"))
        texts = {
            row["text"]
            for row in self.db_rows("SELECT text FROM message_versions")
        }
        self.assertEqual(
            {"first wording", "edited wording", "answer for first", "answer for edited"},
            texts,
        )

    def test_disappeared_messages_are_marked_not_deleted(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-synthetic-1",
                    title="Synthetic conversation",
                    visible_message_refs=["m1"],
                ),
                self.factory.message_observed("conv-synthetic-1", "m1", "kept text"),
            ]
        )
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-synthetic-1",
                    title="Synthetic conversation",
                    visible_message_refs=[],
                    disappeared_message_refs=["m1"],
                )
            ]
        )
        self.assertEqual(1, self.db_count("message_nodes"))
        self.assertEqual(1, self.db_count("message_versions"))
        visibility = self.db_rows("SELECT * FROM message_visibility")
        self.assertEqual(1, len(visibility))
        self.assertEqual("disappeared", visibility[0]["status"])
        conversation = self.db_rows("SELECT id FROM conversations")[0]
        markdown = self.read_markdown(conversation["id"])
        self.assertIn("kept text", markdown)
        self.assertIn("disappeared", markdown)
        self.assertIn("Nothing was deleted locally", markdown)

    def test_title_history_is_recorded(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-synthetic-1", title="First title"
                ),
                self.factory.conversation_observed(
                    "conv-synthetic-1", title="Second title"
                ),
                self.factory.conversation_observed(
                    "conv-synthetic-1", title="Third title"
                ),
            ]
        )
        titles = [
            row["title"]
            for row in self.db_rows(
                "SELECT title FROM conversation_titles ORDER BY observed_at"
            )
        ]
        self.assertEqual(["First title", "Second title", "Third title"], titles)
        self.assertEqual("Third title", self.db_rows("SELECT title FROM conversations")[0]["title"])
        conversation = self.db_rows("SELECT id FROM conversations")[0]
        markdown = self.read_markdown(conversation["id"])
        self.assertIn("## Title history", markdown)
        self.assertIn("First title", markdown)
        self.assertIn("Third title", markdown)

    def test_merge_preserves_aliases_and_provider_timestamps(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed("tmp-alias-1", stable=False, title="Draft"),
            ]
        )
        temp_conv = self.db_rows(
            "SELECT id, scope_id FROM conversations WHERE source_key = ?",
            ("tmp-alias-1",),
        )[0]
        with self.service.db.writer() as conn:
            conn.execute(
                "INSERT INTO conversation_aliases (scope_id, alias, conversation_id, created_at) "
                "VALUES (?, ?, ?, ?)",
                (temp_conv["scope_id"], "tmp-alias-0", temp_conv["id"], "2026-11-01T09:59:00Z"),
            )
        msg = self.factory.message_observed("tmp-alias-1", "m1", "with provider time")
        msg["payload"]["provider_created_at"] = "2026-11-01T10:00:00Z"
        msg["payload"]["provider_updated_at"] = "2026-11-01T10:00:05Z"
        self.post_events_results([msg])
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-stable-merged",
                    stable=True,
                    title="Stable",
                    aliases=["tmp-alias-1"],
                )
            ]
        )
        aliases = {
            row["alias"] for row in self.db_rows("SELECT alias FROM conversation_aliases")
        }
        self.assertIn("tmp-alias-0", aliases)
        self.assertIn("tmp-alias-1", aliases)
        gaps = [row["gap_code"] for row in self.db_rows("SELECT gap_code FROM compatibility_gaps")]
        self.assertNotIn("alias_conflict", gaps)
        version = self.db_rows(
            "SELECT provider_created_at, provider_updated_at FROM message_versions"
        )[0]
        self.assertEqual("2026-11-01T10:00:00Z", version["provider_created_at"])
        self.assertEqual("2026-11-01T10:00:05Z", version["provider_updated_at"])


class UnknownConversationTests(ArchiveTestBase):
    def test_render_unknown_conversation_reports_stable_error(self) -> None:
        with self.assertRaises(errors.ArchiveError) as ctx:
            self.service.render("00000000-0000-0000-0000-000000000000")
        self.assertEqual(errors.UNKNOWN_CONVERSATION, ctx.exception.code)
