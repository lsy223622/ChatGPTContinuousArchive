"""Message order reconstruction from archived snapshot visibility lists."""

from __future__ import annotations

from cca.ingest.order import reorder_conversation

from tests.support import ArchiveTestBase

CONVERSATION = "conv-order-1"


class OrderTests(ArchiveTestBase):
    def _ordered_keys(self) -> list[str]:
        rows = self.db_rows(
            "SELECT provider_message_key FROM message_nodes "
            "WHERE conversation_id = (SELECT id FROM conversations) "
            "ORDER BY (sequence IS NULL), sequence, first_seen_at, provider_message_key"
        )
        return [row["provider_message_key"] for row in rows]

    def _sequences(self) -> dict[str, int]:
        rows = self.db_rows(
            "SELECT provider_message_key, sequence FROM message_nodes "
            "WHERE conversation_id = (SELECT id FROM conversations)"
        )
        return {row["provider_message_key"]: row["sequence"] for row in rows}

    def _message(self, key: str, text: str, *, role: str = "assistant", **kwargs):
        return self.factory.message_observed(CONVERSATION, key, text, role=role, **kwargs)

    def test_provider_history_order_wins_over_dom_revision_counter(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    CONVERSATION,
                    visible_message_refs=["m1", "m2", "m3", "m4"],
                    completeness="provider_history_api",
                    at="2026-10-27T10:00:00.000Z",
                ),
                self._message("m1", "first", role="user", sequence=1),
                self._message("m2", "second", sequence=2),
                self._message("m3", "third", role="user", sequence=3),
                self._message("m4", "fourth", sequence=4),
            ]
        )
        self.assertEqual(self._ordered_keys(), ["m1", "m2", "m3", "m4"])

        # A later live-DOM update reuses sequence as a revision counter; it must
        # not move the message to the top of the conversation.
        self.post_events_results([self._message("m3", "third (stream edit)", role="user", sequence=2)])
        self.assertEqual(self._ordered_keys(), ["m1", "m2", "m3", "m4"])
        self.assertEqual(self._sequences()["m3"], 3)

    def test_interpolates_nodes_missing_from_the_visibility_list(self) -> None:
        # The provider list misses m2, but a later DOM window shows m1,m2,m3,
        # which is enough to place m2 between m1 and m3.  m4 never shows up in
        # any list, so it stays after the ordered block.
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    CONVERSATION,
                    visible_message_refs=["m1", "m3"],
                    completeness="provider_history_api",
                    at="2026-10-27T10:00:00.000Z",
                ),
                self._message("m1", "one", role="user", **{"at": "2026-10-27T10:00:00.000Z"}),
                self._message("m3", "three", role="user", **{"at": "2026-10-27T10:02:00.000Z"}),
                self._message("m4", "four", **{"at": "2026-10-27T10:03:00.000Z"}),
                self.factory.conversation_observed(
                    CONVERSATION,
                    visible_message_refs=["m1", "m2", "m3"],
                    at="2026-10-27T10:05:00.000Z",
                ),
                self._message("m2", "two", **{"at": "2026-10-27T10:01:00.000Z"}),
            ]
        )
        self.assertEqual(self._ordered_keys(), ["m1", "m2", "m3", "m4"])

    def test_nodes_without_visibility_evidence_follow_first_observation(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    CONVERSATION,
                    visible_message_refs=["m1", "m2"],
                    completeness="provider_history_api",
                    at="2026-10-27T10:00:00.000Z",
                ),
                self._message("m1", "one", role="user", **{"at": "2026-10-27T10:00:00.000Z"}),
                self._message("m2", "two", **{"at": "2026-10-27T10:00:00.000Z"}),
                self._message("branch", "edited away", role="user", **{"at": "2026-10-27T10:05:00.000Z"}),
            ]
        )
        self.assertEqual(self._ordered_keys(), ["m1", "m2", "branch"])

    def test_dom_window_orders_its_own_messages(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    CONVERSATION,
                    visible_message_refs=["m2", "m3"],
                    at="2026-10-27T10:05:00.000Z",
                ),
                self._message("m1", "one", role="user", sequence=1, **{"at": "2026-10-27T10:00:00.000Z"}),
                self._message("m2", "two", sequence=2, **{"at": "2026-10-27T10:05:00.000Z"}),
                self._message("m3", "three", sequence=3, **{"at": "2026-10-27T10:05:00.000Z"}),
            ]
        )
        self.assertEqual(self._ordered_keys(), ["m1", "m2", "m3"])

    def test_reorder_repairs_existing_sequences(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    CONVERSATION,
                    visible_message_refs=["m1", "m2"],
                    completeness="provider_history_api",
                    at="2026-10-27T10:00:00.000Z",
                ),
                self._message("m1", "one", role="user", sequence=1),
                self._message("m2", "two", sequence=2),
            ]
        )
        # Simulate the historical bug: sequence fields swapped by a DOM capture.
        with self.service.db.writer() as conn:
            conn.execute("UPDATE message_nodes SET sequence = 2 WHERE provider_message_key = 'm1'")
            conn.execute("UPDATE message_nodes SET sequence = 1 WHERE provider_message_key = 'm2'")
        self.assertEqual(self._ordered_keys(), ["m2", "m1"])

        with self.service.db.writer() as conn:
            conversation_id = self.db_rows("SELECT id FROM conversations")[0]["id"]
            changed = reorder_conversation(conn, self.service.root, conversation_id)
        self.assertTrue(changed)
        self.assertEqual(self._ordered_keys(), ["m1", "m2"])
