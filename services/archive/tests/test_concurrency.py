"""Concurrent writers: no duplicate logical data, no lost events."""

from __future__ import annotations

import threading
import time

from cca.service import ArchiveService

from tests.support import ArchiveTestBase, HttpClient, random_event_id


class ConcurrencyTests(ArchiveTestBase):
    def test_two_threads_post_distinct_events_no_loss(self) -> None:
        barrier = threading.Barrier(2)
        results: list[dict] = []
        errors: list[BaseException] = []
        lock = threading.Lock()

        def worker(thread_index: int) -> None:
            client = HttpClient(self.port)
            events = [
                self.factory.message_observed(
                    "conv-concurrent",
                    f"t{thread_index}-m{index}",
                    f"text {thread_index}-{index}",
                )
                for index in range(15)
            ]
            try:
                barrier.wait(timeout=15)
                response = client.post_json(
                    "/v1/events",
                    {"schema_version": 1, "events": events},
                    token=self.token,
                )
                with lock:
                    results.append(
                        {"status": response.status, "body": response.json()}
                    )
            except BaseException as exc:  # noqa: BLE001 - surfaced in the test
                with lock:
                    errors.append(exc)

        threads = [
            threading.Thread(target=worker, args=(index,)) for index in range(2)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=60)
        self.assertEqual([], errors)
        self.assertEqual(2, len(results))
        for result in results:
            self.assertEqual(200, result["status"])
            statuses = {item["status"] for item in result["body"]["results"]}
            self.assertEqual({"durable_accepted"}, statuses)
        self.assertEqual(30, self.db_count("events"))
        self.assertEqual(30, self.db_count("message_nodes"))
        self.assertEqual(30, self.db_count("message_versions"))
        self.assertEqual(1, self.db_count("conversations"))
        report = self.service.verify()
        self.assertTrue(report["ok"], report["errors"])

    def test_conflicting_payloads_same_event_id_never_overwrite_raw(self) -> None:
        """F-02 regression: the raw first-write is serialized with the index.

        Without the outer BEGIN IMMEDIATE lock both requests can observe "raw
        missing" before either writes; the slower/later write then replaces the
        accepted raw object and ``cca verify`` reports raw_hash_mismatch.  The
        slow raw writer below makes that window deterministic if it reappears.
        """
        event_a = self.factory.message_observed(
            "conv-f02", "m1", "race payload A", event_id="EVTF02SERIAL000000000001"
        )
        event_b = self.factory.message_observed(
            "conv-f02", "m1", "race payload B", event_id="EVTF02SERIAL000000000001"
        )
        original = self.service.ingest.raw.write_event_bytes
        active = 0
        max_active = 0
        active_lock = threading.Lock()
        start = threading.Barrier(2)

        def slow_write(*args, **kwargs):
            nonlocal active, max_active
            with active_lock:
                active += 1
                max_active = max(max_active, active)
            try:
                time.sleep(0.15)
                return original(*args, **kwargs)
            finally:
                with active_lock:
                    active -= 1

        self.service.ingest.raw.write_event_bytes = slow_write  # type: ignore[method-assign]
        outcomes: list[tuple[str, str]] = []
        lock = threading.Lock()

        def worker(event: dict) -> None:
            start.wait(timeout=15)
            result = self.service.ingest.ingest_event(event)
            with lock:
                outcomes.append((result.status, event["payload"]["text"]))

        threads = [
            threading.Thread(target=worker, args=(event,))
            for event in (event_a, event_b)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)

        self.assertEqual(2, len(outcomes), outcomes)
        accepted = [text for status, text in outcomes if status == "durable_accepted"]
        conflicts = [text for status, text in outcomes if status == "invalid"]
        self.assertEqual(1, len(accepted), outcomes)
        self.assertEqual(1, len(conflicts), outcomes)
        # Both requests must not be inside the raw write at the same time.
        self.assertEqual(1, max_active, "raw writes were not serialized")
        raw_files = self.event_files()
        self.assertEqual(1, len(raw_files))
        raw_text = raw_files[0].read_text(encoding="utf-8")
        self.assertIn(accepted[0], raw_text)
        self.assertNotIn(conflicts[0], raw_text)
        report = self.service.verify()
        self.assertTrue(report["ok"], report["errors"])

    def test_two_service_instances_serialize_conflicting_event_id(self) -> None:
        """The guarantee comes from SQLite's BEGIN IMMEDIATE, not one RLock."""
        second = ArchiveService(self.root)
        self.addCleanup(second.close)
        event_a = self.factory.message_observed(
            "conv-cross", "m1", "cross-instance A", event_id="EVTCROSSINSTANCE000000001"
        )
        event_b = self.factory.message_observed(
            "conv-cross", "m1", "cross-instance B", event_id="EVTCROSSINSTANCE000000001"
        )
        start = threading.Barrier(2)
        outcomes: list[tuple[str, str]] = []
        lock = threading.Lock()

        def worker(service, event) -> None:
            start.wait(timeout=15)
            result = service.ingest.ingest_event(event)
            with lock:
                outcomes.append((result.status, event["payload"]["text"]))

        threads = [
            threading.Thread(target=worker, args=(self.service, event_a)),
            threading.Thread(target=worker, args=(second, event_b)),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertEqual(2, len(outcomes), outcomes)
        self.assertEqual(
            sorted(status for status, _ in outcomes),
            ["durable_accepted", "invalid"],
        )
        accepted = [text for status, text in outcomes if status == "durable_accepted"][0]
        raw_text = self.event_files()[0].read_text(encoding="utf-8")
        self.assertIn(accepted, raw_text)
        self.assertTrue(self.service.verify()["ok"])

    def test_two_threads_same_event_id_one_durable_one_duplicate(self) -> None:
        event = self.factory.message_observed("conv-race", "m1", "race text")
        barrier = threading.Barrier(2)
        statuses: list[str] = []
        lock = threading.Lock()

        def worker() -> None:
            client = HttpClient(self.port)
            barrier.wait(timeout=15)
            response = client.post_json(
                "/v1/events",
                {"schema_version": 1, "events": [event]},
                token=self.token,
            )
            with lock:
                statuses.append(response.json()["results"][0]["status"])

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=60)
        self.assertEqual(2, len(statuses), statuses)
        self.assertEqual(
            sorted(["durable_accepted", "duplicate"]), sorted(statuses)
        )
        self.assertEqual(1, self.db_count("events"))
        self.assertEqual(1, self.db_count("message_nodes"))
        self.assertEqual(1, self.db_count("message_versions"))
        self.assertEqual(1, len(self.event_files()))
        report = self.service.verify()
        self.assertTrue(report["ok"], report["errors"])

    def test_two_threads_same_node_different_text_versions(self) -> None:
        barrier = threading.Barrier(2)
        texts = ["thread-a text", "thread-b text"]
        statuses: list[str] = []
        lock = threading.Lock()

        def worker(text: str) -> None:
            client = HttpClient(self.port)
            event = self.factory.message_observed("conv-versions", "m1", text)
            barrier.wait(timeout=15)
            response = client.post_json(
                "/v1/events",
                {"schema_version": 1, "events": [event]},
                token=self.token,
            )
            with lock:
                statuses.append(response.json()["results"][0]["status"])

        threads = [
            threading.Thread(target=worker, args=(text,)) for text in texts
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=60)
        self.assertEqual(["durable_accepted", "durable_accepted"], sorted(statuses))
        self.assertEqual(1, self.db_count("message_nodes"))
        self.assertEqual(2, self.db_count("message_versions"))
        stored = {
            row["text"] for row in self.db_rows("SELECT text FROM message_versions")
        }
        self.assertEqual(set(texts), stored)

    def test_random_ids_are_unique_enough(self) -> None:
        ids = {random_event_id() for _ in range(500)}
        self.assertEqual(500, len(ids))
