// Outbox durability tests: docs/11-M1-CONTRACT.md §4 + §6 scenarios that are
// owned by the background outbox (quota-full, worker-restart, storage failure,
// duplicate ACK idempotency, rejected quarantine, unknown-field preservation).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVmContext,
  loadExtensionModules,
  createFakeChrome,
  createOutboxStorage,
  makeEnvelope,
} from "./helpers/extension-harness.mjs";

const OUTBOX_MODULES = [
  "shared/protocol.js",
  "shared/ids.js",
  "shared/time.js",
  "background/outbox.js",
];

const NOW = 1_700_000_000_000;

async function setup(options = {}) {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, OUTBOX_MODULES);
  const fakes = createFakeChrome({ storageData: options.storageData });
  const clock = { ms: options.now ?? NOW };
  const outbox = new CCA.Outbox({
    storage: createOutboxStorage(fakes.chrome),
    now: () => clock.ms,
    random: () => (options.random !== undefined ? options.random : 0.5),
    limits: options.limits,
  });
  await outbox.load();
  return { CCA, outbox, fakes, clock };
}

async function restart(CCA, fakes, options = {}) {
  const nextChrome = createFakeChrome({ storageData: fakes.storageData });
  const clock = { ms: options.now ?? NOW };
  const outbox = new CCA.Outbox({
    storage: createOutboxStorage(nextChrome.chrome),
    now: () => clock.ms,
    random: () => 0.5,
    limits: options.limits,
  });
  await outbox.load();
  return { outbox, fakes: nextChrome, clock };
}

test("outbox: enqueue persists before ok and survives a worker restart", async () => {
  const { CCA, outbox, fakes } = await setup();
  const first = makeEnvelope();
  const second = makeEnvelope();
  const outcome = await outbox.enqueue([first, second]);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.queued, 2);
  assert.equal(outcome.pending, 2);
  assert.equal(fakes.calls.storageSet.length, 1, "state is persisted by enqueue");
  const stored = fakes.storageData["cca.outbox.v1"];
  assert.equal(stored.schema_version, 1);
  assert.equal(stored.entries.length, 2);

  const { outbox: reloaded } = await restart(CCA, fakes);
  const stats = reloaded.stats();
  assert.equal(stats.pending, 2);
  assert.equal(stats.pending_bytes > 0, true);
  assert.deepEqual(
    Array.from(reloaded.debugState().entries.map((entry) => entry.event.event_id)),
    [first.event_id, second.event_id],
  );
});

test("outbox: duplicate event_id enqueue is idempotent", async () => {
  const { outbox } = await setup();
  const event = makeEnvelope();
  const first = await outbox.enqueue([event]);
  assert.equal(first.queued, 1);
  const second = await outbox.enqueue([event]);
  assert.equal(second.ok, true);
  assert.equal(second.queued, 0);
  assert.equal(second.duplicates, 1);
  assert.equal(outbox.stats().pending, 1);
});

test("outbox: invalid envelope is rejected with an error code and quarantined", async () => {
  const { outbox } = await setup();
  const invalid = makeEnvelope({ event_id: "bad id!!", schema_version: 2 });
  const outcome = await outbox.enqueue([invalid]);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.queued, 0);
  assert.equal(outcome.rejected, 1);
  assert.equal(outbox.stats().pending, 0);
  assert.equal(outbox.stats().rejected, 1);
  const rejected = outbox.debugState().rejected;
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].error_code, "invalid_event");
  assert.equal(typeof rejected[0].event_id, "string");
});

test("outbox: oversized event is quarantined, not persisted", async () => {
  const { outbox } = await setup({ limits: { eventMaxBytes: 1200 } });
  const huge = makeEnvelope({
    payload: {
      message_key: "synthetic-m1",
      role: "assistant",
      text: "x".repeat(4000),
      content_kind: "text",
      stream_state: "settled",
      parent_key: null,
      sequence: 1,
      completeness: "visible_dom_only",
      warnings: [],
    },
  });
  const outcome = await outbox.enqueue([huge]);
  assert.equal(outcome.rejected, 1);
  assert.equal(outbox.stats().pending, 0);
  assert.equal(outbox.debugState().rejected[0].error_code, "event_too_large");
});

test("outbox: hard capacity rejects only new events and never evicts old ones", async () => {
  const { outbox, fakes } = await setup({ limits: { maxEntries: 3 } });
  const events = [makeEnvelope(), makeEnvelope(), makeEnvelope(), makeEnvelope(), makeEnvelope()];
  const first = await outbox.enqueue(events.slice(0, 2));
  assert.equal(first.queued, 2);
  assert.equal(first.capture_at_risk, false);

  const second = await outbox.enqueue(events.slice(2));
  assert.equal(second.ok, true);
  assert.equal(second.queued, 1);
  assert.equal(second.rejected, 2);
  assert.equal(outbox.stats().pending, 3);
  assert.equal(outbox.stats().rejected, 2);
  assert.deepEqual(
    Array.from(outbox.debugState().entries.map((entry) => entry.event.event_id)),
    [events[0].event_id, events[1].event_id, events[2].event_id],
  );
  assert.equal(fakes.storageData["cca.outbox.v1"].entries.length, 3);
});

test("outbox: capture_at_risk triggers at 90% and clears only at/below 80% (hysteresis)", async () => {
  const { outbox } = await setup({ limits: { maxEntries: 20 } });
  const events = Array.from({ length: 18 }, () => makeEnvelope());
  const outcome = await outbox.enqueue(events);
  assert.equal(outcome.queued, 18);
  assert.equal(outcome.capture_at_risk, true);
  assert.equal(outbox.stats().queue_used_ratio, 0.9);

  await outbox.markResults([{ event_id: events[0].event_id, status: "durable_accepted" }]);
  assert.equal(outbox.stats().queue_used_ratio, 0.85);
  assert.equal(outbox.stats().capture_at_risk, true, "between 80% and 90% the warning stays on");

  await outbox.markResults([{ event_id: events[1].event_id, status: "durable_accepted" }]);
  assert.equal(outbox.stats().queue_used_ratio, 0.8);
  assert.equal(outbox.stats().capture_at_risk, false, "at 80% hysteresis clears the warning");
});

test("outbox: storage write failure rolls back and reports storage_write_failed", async () => {
  const { outbox, fakes } = await setup();
  fakes.failWritesFor(1);
  const outcome = await outbox.enqueue([makeEnvelope()]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error_code, "storage_write_failed");
  assert.equal(outcome.capture_at_risk, false, "failed persistence must not publish risk as saved");
  assert.equal(outbox.stats().pending, 0, "nothing was persisted, so nothing is pending");
  assert.equal(outbox.stats().capture_at_risk, false);
  assert.equal(outbox.stats().last_error_code, "storage_write_failed", "volatile error is still visible");
  assert.equal(fakes.storageData["cca.outbox.v1"], undefined);

  const recovery = await outbox.enqueue([makeEnvelope()]);
  assert.equal(recovery.ok, true);
  assert.equal(recovery.queued, 1);
});

test("outbox: failed paused/risk writes never publish unpersisted state", async () => {
  const { CCA, outbox, fakes } = await setup();
  fakes.failWritesFor(1);
  assert.equal(await outbox.setPaused(true, "action_required"), false);
  assert.equal(outbox.stats().paused, false, "pause must remain at its last durable value");
  assert.equal(outbox.stats().last_error_code, "storage_write_failed");
  assert.equal(fakes.storageData["cca.outbox.v1"], undefined);

  fakes.failWritesFor(1);
  assert.equal(await outbox.setCaptureAtRisk(true), false);
  assert.equal(outbox.stats().capture_at_risk, false, "risk flag must remain at its last durable value");
  assert.equal(fakes.storageData["cca.outbox.v1"], undefined);

  // A fresh worker sees the same (unpaused, not-at-risk) durable state.
  const restarted = await restart(CCA, fakes);
  assert.equal(restarted.outbox.stats().paused, false);
  assert.equal(restarted.outbox.stats().capture_at_risk, false);
});

test("outbox: durable ACK removes entries; duplicate ACK is idempotent", async () => {
  const { outbox } = await setup();
  const events = [makeEnvelope(), makeEnvelope()];
  await outbox.enqueue(events);
  const durable = await outbox.markResults([
    { event_id: events[0].event_id, status: "durable_accepted" },
    { event_id: events[1].event_id, status: "duplicate" },
  ]);
  assert.equal(durable.ok, true);
  assert.equal(durable.durable, 1);
  assert.equal(durable.duplicate, 1);
  assert.equal(outbox.stats().pending, 0);
  assert.equal(outbox.stats().durable_total, 2);
  assert.equal(typeof outbox.stats().last_durable_at, "string");

  // A repeated ACK for already-removed entries changes nothing.
  const again = await outbox.markResults([{ event_id: events[0].event_id, status: "durable_accepted" }]);
  assert.equal(again.ok, true);
  assert.equal(again.applied, 0);
  assert.equal(outbox.stats().pending, 0);
});

test("outbox: ACK persistence failure keeps entries (never forgets unpersisted ACK)", async () => {
  const { outbox, fakes } = await setup();
  const event = makeEnvelope();
  await outbox.enqueue([event]);
  fakes.failWritesFor(1);
  const outcome = await outbox.markResults([{ event_id: event.event_id, status: "durable_accepted" }]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error_code, "storage_write_failed");
  assert.equal(outbox.stats().pending, 1, "event is retried, server dedupes by event_id");
});

test("outbox: invalid ACK moves entry to bounded quarantine", async () => {
  const { outbox } = await setup({ limits: { rejectedMax: 2 } });
  const events = [makeEnvelope(), makeEnvelope(), makeEnvelope()];
  await outbox.enqueue(events);
  const outcome = await outbox.markResults([
    { event_id: events[0].event_id, status: "invalid", error_code: "invalid_payload" },
    { event_id: events[1].event_id, status: "invalid", error_code: "invalid_payload" },
    { event_id: events[2].event_id, status: "invalid", error_code: "invalid_payload" },
  ]);
  assert.equal(outcome.quarantine_overflow, 1);
  assert.equal(outbox.stats().pending, 1, "overflowing invalid event stays in the outbox");
  assert.equal(outbox.stats().rejected, 2, "bounded quarantine holds two recoverable events");
  assert.equal(outbox.stats().rejected_total, 3, "historical rejection count remains visible");
  const rejected = outbox.debugState().rejected;
  assert.equal(rejected.length, 2, "quarantine array is bounded");
  assert.equal(rejected[0].error_code, "invalid_payload");
  assert.equal(rejected[0].event?.event_id, events[0].event_id, "full envelope retained for recovery");
});

test("outbox: quarantine exports, retries and clears full envelopes", async () => {
  const { outbox } = await setup();
  const events = [makeEnvelope(), makeEnvelope()];
  await outbox.enqueue(events);
  await outbox.markResults([
    { event_id: events[0].event_id, status: "invalid", error_code: "invalid_payload" },
    { event_id: events[1].event_id, status: "invalid", error_code: "invalid_payload" },
  ]);
  const exported = await outbox.exportRejected();
  assert.equal(exported.ok, true);
  assert.equal(exported.rejected.length, 2);
  assert.equal(exported.rejected[0].event.event_id, events[0].event_id);
  assert.equal(exported.rejected[0].event.payload.text, events[0].payload.text);

  const retried = await outbox.retryRejected();
  assert.equal(retried.ok, true);
  assert.equal(retried.moved, 2);
  assert.equal(outbox.stats().pending, 2);
  assert.equal(outbox.stats().rejected, 0);
  const state = outbox.debugState();
  assert.equal(state.entries[0].event.event_id, events[0].event_id);

  // Retry does not duplicate a live outbox entry.
  const duplicateRetry = await outbox.retryRejected();
  assert.equal(duplicateRetry.moved, 0);
  assert.equal(outbox.stats().pending, 2);

  await outbox.markResults([
    { event_id: events[0].event_id, status: "invalid", error_code: "invalid_payload" },
  ]);
  assert.equal(outbox.stats().rejected, 1);
  const cleared = await outbox.clearRejected();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, 1);
  assert.equal(outbox.stats().rejected, 0);
});

test("outbox: quarantine keeps full envelopes across a worker restart", async () => {
  const { CCA, outbox, fakes, clock } = await setup();
  const event = makeEnvelope();
  await outbox.enqueue([event]);
  await outbox.markResults([{ event_id: event.event_id, status: "invalid", error_code: "invalid_payload" }]);
  const restarted = await restart(CCA, fakes, { now: clock.ms });
  const exported = await restarted.outbox.exportRejected();
  assert.equal(exported.rejected.length, 1);
  assert.equal(exported.rejected[0].event.event_id, event.event_id);
  assert.equal(exported.rejected[0].event.payload.text, event.payload.text);
  assert.equal(restarted.outbox.stats().rejected, 1);
  assert.equal(restarted.outbox.stats().rejected_bytes > 0, true);
});

test("outbox: full queue preserves the rejected envelope or reports not_persisted", async () => {
  const { outbox } = await setup({ limits: { maxEntries: 1, rejectedMax: 1 } });
  const events = [makeEnvelope(), makeEnvelope(), makeEnvelope()];
  const outcome = await outbox.enqueue(events);
  assert.equal(outcome.queued, 1);
  assert.equal(outcome.rejected, 1);
  assert.equal(outcome.results[1].status, "quarantined");
  assert.equal(outcome.results[1].error_code, "outbox_full");
  assert.equal(outcome.results[2].status, "not_persisted", "quarantine full must not fake persistence");
  assert.equal(outcome.results[2].error_code, "quarantine_full");
  assert.equal(outbox.stats().pending, 1);
  assert.equal(outbox.stats().rejected, 1);
  assert.equal(outbox.debugState().rejected[0].event.event_id, events[1].event_id);
  assert.equal(outbox.debugState().rejected[0].error_code, "outbox_full");
});

test("outbox: retryable ACK persists exponential backoff with deterministic jitter", async () => {
  const { outbox, clock } = await setup();
  const event = makeEnvelope();
  await outbox.enqueue([event]);
  const outcome = await outbox.markResults([
    { event_id: event.event_id, status: "retryable_error", error_code: "network_error" },
  ]);
  assert.equal(outcome.retryable, 1);
  const entry = outbox.debugState().entries[0];
  assert.equal(entry.attempts, 1);
  assert.equal(entry.next_attempt_at, NOW + 5000, "attempt 1: base 5s, random=0.5 => no jitter");
  assert.equal(entry.last_error_code, "network_error");

  let batch = await outbox.takeBatch();
  assert.equal(batch.events.length, 0, "not eligible before next_attempt_at");
  clock.ms = NOW + 5001;
  batch = await outbox.takeBatch();
  assert.equal(batch.events.length, 1);

  await outbox.markResults([
    { event_id: event.event_id, status: "retryable_error", error_code: "network_error" },
  ]);
  const entry2 = outbox.debugState().entries[0];
  assert.equal(entry2.attempts, 2);
  assert.equal(entry2.next_attempt_at, NOW + 5001 + 10000, "attempt 2: 5s * 2^1");
});

test("outbox: 429 retry_after honours the delay and caps it", async () => {
  const { outbox } = await setup();
  const event = makeEnvelope();
  await outbox.enqueue([event]);
  await outbox.markResults([
    { event_id: event.event_id, status: "retryable_error", error_code: "rate_limited", retry_after_ms: 120_000 },
  ]);
  assert.equal(outbox.debugState().entries[0].next_attempt_at, NOW + 120_000);
  await outbox.markResults([
    { event_id: event.event_id, status: "retryable_error", error_code: "rate_limited", retry_after_ms: 99_999_999 },
  ]);
  assert.equal(outbox.debugState().entries[0].next_attempt_at, NOW + 600_000, "Retry-After caps at 10 minutes");
});

test("outbox: takeBatch enforces batch limits without removing entries", async () => {
  const { outbox } = await setup();
  const events = Array.from({ length: 5 }, () => makeEnvelope());
  await outbox.enqueue(events);
  const batch = await outbox.takeBatch({ maxEvents: 2 });
  assert.equal(batch.events.length, 2);
  assert.equal(batch.entries.length, 2);
  assert.equal(batch.bytes > 0, true);
  assert.equal(outbox.stats().pending, 5, "taking a batch must not remove anything");
  const again = await outbox.takeBatch({ maxEvents: 2 });
  assert.deepEqual(
    again.events.map((event) => event.event_id),
    batch.events.map((event) => event.event_id),
  );
});

test("outbox: mutations are serialized and concurrent enqueues all persist", async () => {
  const { outbox } = await setup();
  const events = Array.from({ length: 5 }, () => makeEnvelope());
  const outcomes = await Promise.all(events.map((event) => outbox.enqueue([event])));
  assert.equal(outcomes.every((outcome) => outcome.ok === true), true);
  assert.equal(outbox.stats().pending, 5);
  assert.equal(outbox.debugState().entries.length, 5);
});

test("outbox: unknown event types and extra fields are preserved verbatim", async () => {
  const { CCA, outbox, fakes } = await setup();
  const event = makeEnvelope({
    event_type: "future_event_type",
    source_revision: "rev-7",
    extra_top_level: { nested: [1, 2, 3] },
  });
  event.payload.unknown_payload_field = "kept";
  const outcome = await outbox.enqueue([event]);
  assert.equal(outcome.ok, true);
  const { outbox: reloaded } = await restart(CCA, fakes);
  const stored = reloaded.debugState().entries[0].event;
  assert.deepEqual(
    JSON.parse(JSON.stringify(stored)),
    JSON.parse(JSON.stringify(event)),
    "unknown fields are not stripped by the outbox",
  );
});

test("outbox: setPaused persists and survives restart", async () => {
  const { CCA, outbox, fakes } = await setup();
  await outbox.setPaused(true, "action_required");
  assert.equal(outbox.stats().paused, true);
  const { outbox: reloaded } = await restart(CCA, fakes);
  assert.equal(reloaded.stats().paused, true);
  await reloaded.setPaused(false, "paired");
  assert.equal(reloaded.stats().paused, false);
});

test("outbox: corrupt persisted state is quarantined instead of overwritten", async () => {
  const { outbox } = await setup({
    storageData: {
      "cca.outbox.v1": { schema_version: 999, entries: "not-an-array" },
    },
  });
  assert.equal(outbox.stats().paused, true);
  assert.equal(outbox.stats().capture_at_risk, true);
  assert.equal(outbox.stats().last_error_code, "outbox_corrupt");
  const outcome = await outbox.enqueue([makeEnvelope()]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error_code, "outbox_unavailable");
});

test("outbox: filtered takeBatch reports the next retry time", async () => {
  const { outbox } = await setup();
  const event = makeEnvelope();
  await outbox.enqueue([event]);
  await outbox.markResults([
    { event_id: event.event_id, status: "retryable_error", error_code: "network_error" },
  ]);
  const batch = await outbox.takeBatch();
  assert.equal(batch.events.length, 0);
  assert.equal(batch.next_attempt_at, NOW + 5000);
});

test("outbox: contract limits are wired as defaults", async () => {
  const { CCA } = await setup();
  assert.equal(CCA.LIMITS.outboxMaxEntries, 2000);
  assert.equal(CCA.LIMITS.outboxMaxBytes, 8 * 1024 * 1024);
  assert.equal(CCA.LIMITS.outboxRiskRatio, 0.9);
  assert.equal(CCA.LIMITS.batchMaxEvents, 50);
  assert.equal(CCA.LIMITS.batchMaxBytes, 512 * 1024);
  assert.equal(CCA.LIMITS.eventMaxBytes, 2 * 1024 * 1024);
  assert.equal(CCA.LIMITS.assetMaxBytes, 1024 * 1024 * 1024);
  assert.equal(CCA.LIMITS.retryBaseMs, 5000);
  assert.equal(CCA.LIMITS.retryCapMs, 5 * 60 * 1000);
  assert.equal(CCA.LIMITS.retryAfterCapMs, 10 * 60 * 1000);
});

test("outbox: storage read failure at load marks the outbox unavailable (no fake success)", async () => {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, OUTBOX_MODULES);
  const outbox = new CCA.Outbox({
    storage: {
      get: async () => {
        throw new Error("simulated storage read failure");
      },
      set: async () => undefined,
    },
    now: () => NOW,
    random: () => 0.5,
  });
  await outbox.load();
  assert.equal(outbox.stats().paused, true);
  assert.equal(outbox.stats().capture_at_risk, true);
  assert.equal(outbox.stats().last_error_code, "outbox_unavailable");
  const outcome = await outbox.enqueue([makeEnvelope()]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error_code, "outbox_unavailable");
});
