// Sender tests: docs/11-M1-CONTRACT.md 搂2.3/搂4 + 搂6 (daemon-outage, 401, 429,
// 413 batch halving, duplicate ACK, malformed response, single-flight, ACK
// persistence failure). Everything offline with a fake fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVmContext,
  loadExtensionModules,
  createFakeChrome,
  createOutboxStorage,
  createFakeFetch,
  fakeResponse,
  flushAsync,
  makeEnvelope,
} from "./helpers/extension-harness.mjs";

const SENDER_MODULES = [
  "shared/protocol.js",
  "shared/ids.js",
  "shared/time.js",
  "background/outbox.js",
  "background/sender.js",
];

const NOW = 1_700_000_000_000;
const TOKEN = "test-token-0123456789abcdefghijklmnopqrstuvwxyz";

function baseConfig(overrides = {}) {
  return {
    schema_version: 1,
    server_url: "http://127.0.0.1:8765",
    token: TOKEN,
    token_id: "token-1",
    account_scope: "local-profile-1",
    capture_enabled: true,
    paired_at: "2026-10-20T00:00:00.000Z",
    client_name: "sender-test",
    ...overrides,
  };
}

function resultsForCall(call, status = "durable_accepted", extra = {}) {
  return fakeResponse(200, {
    schema_version: 1,
    server_time: "2026-10-20T00:00:00.000Z",
    results: (call.body?.events ?? []).map((event) => ({
      event_id: event.event_id,
      status,
      error_code: extra.error_code,
      warnings: [],
    })),
  });
}

async function setup(options = {}) {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, SENDER_MODULES);
  const fakes = createFakeChrome({ storageData: options.storageData });
  const clock = { ms: NOW };
  const outbox = new CCA.Outbox({
    storage: createOutboxStorage(fakes.chrome),
    now: () => clock.ms,
    random: () => 0.5,
    limits: options.limits,
  });
  await outbox.load();
  let config = options.config === undefined ? baseConfig() : options.config;
  const fetchDouble = options.fetch ?? createFakeFetch(() => resultsForCall({ body: { events: [] } }));
  const statuses = [];
  const sender = new CCA.Sender({
    outbox,
    getConfig: () => config,
    fetch: fetchDouble.fetch,
    now: () => clock.ms,
    random: () => 0.5,
    timeoutMs: options.timeoutMs ?? 8000,
    maxEvents: options.maxEvents,
    maxBytes: options.maxBytes,
    setStatus: (status) => statuses.push(status),
  });
  return {
    CCA,
    outbox,
    sender,
    fakes,
    clock,
    calls: fetchDouble.calls,
    statuses,
    setConfig(next) {
      config = next;
    },
  };
}

test("sender: POST /v1/events with bearer auth and a batch-capable body", async () => {
  const { outbox, sender, calls } = await setup({
    fetch: createFakeFetch((call) => resultsForCall(call)),
  });
  const events = [makeEnvelope(), makeEnvelope()];
  await outbox.enqueue(events);
  const summary = await sender.flush();
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, "http://127.0.0.1:8765/v1/events");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(call.headers["Content-Type"], "application/json");
  assert.equal(call.init.credentials, "omit");
  assert.equal(call.init.cache, "no-store");
  assert.equal(call.init.redirect, "error");
  assert.equal(call.body.schema_version, 1);
  assert.equal(call.body.extension_version, "0.1.0");
  assert.deepEqual(
    Array.from(call.body.events.map((event) => event.event_id)),
    [events[0].event_id, events[1].event_id],
  );
  assert.equal(summary.sent, 2);
  assert.equal(summary.durable, 2);
  assert.equal(summary.http_status, 200);
  assert.equal(outbox.stats().pending, 0);
});

test("sender: durable/duplicate ACKs clear entries, invalid moves to quarantine", async () => {
  const { CCA, outbox, sender } = await setup({
    fetch: createFakeFetch((call) => {
      const events = call.body.events;
      const results = events.map((event, index) => {
        if (index === 0) return { event_id: event.event_id, status: "durable_accepted", warnings: [] };
        if (index === 1) return { event_id: event.event_id, status: "duplicate", warnings: [] };
        return { event_id: event.event_id, status: "invalid", error_code: "invalid_payload" };
      });
      return fakeResponse(200, { schema_version: 1, server_time: "x", results });
    }),
  });
  const events = [makeEnvelope(), makeEnvelope(), makeEnvelope()];
  await outbox.enqueue(events);
  const summary = await sender.flush();
  assert.equal(summary.durable, 1);
  assert.equal(summary.duplicate, 1);
  assert.equal(summary.invalid, 1);
  assert.equal(outbox.stats().pending, 0);
  assert.equal(outbox.stats().rejected, 1);
  assert.equal(outbox.stats().invalid_total, 1);
  const state = outbox.debugState();
  assert.equal(state.rejected[0].event_id, events[2].event_id);
  assert.equal(state.rejected[0].error_code, "invalid_payload");
  void CCA;
});

test("sender: missing/unknown per-event results are retryable, never cleared", async () => {
  const { outbox, sender } = await setup({
    fetch: createFakeFetch(() => fakeResponse(200, { schema_version: 1, results: [] })),
  });
  await outbox.enqueue([makeEnvelope(), makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.retryable, 2);
  assert.equal(summary.durable, 0);
  assert.equal(outbox.stats().pending, 2);
  const entries = outbox.debugState().entries;
  assert.equal(entries[0].last_error_code, "missing_result");
  assert.equal(entries[0].next_attempt_at, NOW + 5000);

  // Unknown status is treated as retryable as well.
  const { outbox: outbox2, sender: sender2 } = await setup({
    fetch: createFakeFetch((call) =>
      fakeResponse(200, {
        schema_version: 1,
        results: call.body.events.map((event) => ({ event_id: event.event_id, status: "weird_status" })),
      }),
    ),
  });
  await outbox2.enqueue([makeEnvelope()]);
  const summary2 = await sender2.flush();
  assert.equal(summary2.retryable, 1);
  assert.equal(outbox2.stats().pending, 1);
  assert.equal(outbox2.debugState().entries[0].last_error_code, "unknown_result_status");
});

test("sender: malformed 200 response is retryable and keeps events", async () => {
  const { outbox, sender } = await setup({
    fetch: createFakeFetch(() => fakeResponse(200, "<html>not json</html>")),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.retryable, 1);
  assert.equal(summary.error_code, "malformed_response");
  assert.equal(outbox.stats().pending, 1);
  assert.equal(outbox.debugState().entries[0].last_error_code, "malformed_response");
});

test("sender: network failure keeps events; a later flush succeeds (daemon outage)", async () => {
  let online = false;
  const { outbox, sender, clock, calls } = await setup({
    fetch: createFakeFetch((call) => {
      if (!online) throw new Error("ECONNREFUSED");
      return resultsForCall(call);
    }),
  });
  await outbox.enqueue([makeEnvelope(), makeEnvelope(), makeEnvelope()]);
  const offline = await sender.flush();
  assert.equal(offline.retryable, 3);
  assert.equal(offline.error_code, "network_error");
  assert.equal(outbox.stats().pending, 3, "no early ACK while the daemon is down");
  assert.equal(outbox.debugState().entries[0].attempts, 1);

  // Backoff has not elapsed: opportunistic flushes make no request.
  await sender.flush();
  assert.equal(calls.length, 1);

  online = true;
  clock.ms = NOW + 5001;
  const recovered = await sender.flush();
  assert.equal(recovered.durable, 3);
  assert.equal(outbox.stats().pending, 0);
});

test("sender: 401 stops with action_required and keeps every event", async () => {
  let fail = true;
  const { outbox, sender, calls, fakes, statuses } = await setup({
    fetch: createFakeFetch((call) => {
      if (fail) return fakeResponse(401, { error: { code: "unauthorized" } });
      return resultsForCall(call);
    }),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.stopped, true);
  assert.equal(summary.error_code, "action_required");
  assert.equal(summary.http_status, 401);
  assert.equal(outbox.stats().pending, 1);
  assert.equal(outbox.stats().paused, true);
  assert.equal(fakes.storageData["cca.outbox.v1"].paused, true);
  assert.equal(sender.getStatus().auth_state, "action_required");
  assert.equal(statuses.at(-1).auth_state, "action_required");

  // Stopped: no new requests until the user re-pairs.
  await sender.flush();
  assert.equal(calls.length, 1);

  fail = false;
  await sender.notifyPaired();
  assert.equal(sender.getStatus().stopped, false);
  assert.equal(outbox.stats().paused, false);
  const recovered = await sender.flush();
  assert.equal(recovered.durable, 1);
  assert.equal(outbox.stats().pending, 0);
});

test("sender: 403 also stops capture delivery", async () => {
  const { outbox, sender } = await setup({
    fetch: createFakeFetch(() => fakeResponse(403, { error: { code: "forbidden" } })),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.stopped, true);
  assert.equal(sender.getStatus().auth_state, "action_required");
  assert.equal(outbox.stats().pending, 1);
});

test("sender: 429 honours Retry-After (capped) and does not clear events", async () => {
  let rateLimited = true;
  const { outbox, sender, calls, clock } = await setup({
    fetch: createFakeFetch((call) => {
      if (rateLimited) return fakeResponse(429, { error: { code: "too_many" } }, { "Retry-After": "120" });
      return resultsForCall(call);
    }),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.http_status, 429);
  assert.equal(summary.retryable, 1);
  assert.equal(outbox.stats().pending, 1);
  assert.equal(outbox.debugState().entries[0].next_attempt_at, NOW + 120_000);

  // Not eligible yet -> no request is made.
  await sender.flush();
  assert.equal(calls.length, 1);

  clock.ms = NOW + 120_001;
  rateLimited = false;
  const recovered = await sender.flush();
  assert.equal(calls.length, 2);
  assert.equal(recovered.durable, 1);
  assert.equal(outbox.stats().pending, 0);
});

test("sender: 429 Retry-After above the 10 minute cap is clamped", async () => {
  const { outbox, sender } = await setup({
    fetch: createFakeFetch(() => fakeResponse(429, {}, { "Retry-After": "999999" })),
  });
  await outbox.enqueue([makeEnvelope()]);
  await sender.flush();
  assert.equal(outbox.debugState().entries[0].next_attempt_at, NOW + 600_000);
});

test("sender: non-numeric Retry-After falls back to the 60s default", async () => {
  const { outbox, sender } = await setup({
    fetch: createFakeFetch(() => fakeResponse(429, {}, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" })),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.http_status, 429);
  assert.equal(outbox.debugState().entries[0].next_attempt_at, NOW + 60_000);
});

test("sender: 413 halves the batch and retries once", async () => {
  const events = Array.from({ length: 8 }, () => makeEnvelope());
  let requestCount = 0;
  const { outbox, sender, calls } = await setup({
    fetch: createFakeFetch((call) => {
      requestCount += 1;
      if (requestCount === 1) return fakeResponse(413, { error: { code: "payload_too_large" } });
      return resultsForCall(call);
    }),
  });
  await outbox.enqueue(events);
  const summary = await sender.flush();
  // First request is rejected as too large; the halved retry succeeds, then the
  // same drain loop sends the remaining events as one more batch.
  assert.equal(calls.length, 3);
  assert.equal(calls[0].body.events.length, 8);
  assert.equal(calls[1].body.events.length, 4, "second request is halved");
  assert.equal(calls[2].body.events.length, 4, "remaining events are not left behind");
  assert.equal(summary.durable, 8);
  assert.equal(outbox.stats().pending, 0);
});

test("sender: 413 on a single event keeps it as a visible retryable error", async () => {
  const { outbox, sender, calls } = await setup({
    fetch: createFakeFetch(() => fakeResponse(413, {})),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(calls.length, 1);
  assert.equal(summary.retryable, 1);
  assert.equal(outbox.stats().pending, 1);
  assert.equal(outbox.debugState().entries[0].last_error_code, "payload_too_large");
});

test("sender: 5xx responses are retryable with backoff", async () => {
  const { outbox, sender, clock } = await setup({
    fetch: createFakeFetch(() => fakeResponse(503, { error: { code: "storage_busy" } })),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.http_status, 503);
  assert.equal(summary.retryable, 1);
  assert.equal(outbox.stats().pending, 1);
  assert.equal(outbox.debugState().entries[0].last_error_code, "http_503");
  clock.ms += 5001;
  await sender.flush();
  assert.equal(outbox.debugState().entries[0].attempts, 2);
});

test("sender: request timeout aborts the fetch and keeps events", async () => {
  const { outbox, sender } = await setup({
    timeoutMs: 30,
    fetch: createFakeFetch(
      (call) =>
        new Promise((resolve, reject) => {
          const signal = call.init.signal;
          if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          }
        }),
    ),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.error_code, "timeout");
  assert.equal(summary.retryable, 1);
  assert.equal(outbox.stats().pending, 1);
});

test("sender: an unfinished ACK body times out and the retained event can be resent", async () => {
  let stalled = true;
  const { sender, outbox, clock } = await setup({
    timeoutMs: 30,
    fetch: createFakeFetch((call) => {
      if (!stalled) return resultsForCall(call);
      return {
        status: 200,
        text: () => new Promise((resolve, reject) => {
          const rescue = setTimeout(() => resolve("{}"), 250);
          call.init.signal.addEventListener("abort", () => {
            clearTimeout(rescue);
            reject(new Error("aborted"));
          }, { once: true });
        }),
      };
    }),
  });
  await outbox.enqueue([makeEnvelope()]);
  assert.equal((await sender.flush()).error_code, "timeout");
  assert.equal(outbox.stats().pending, 1);
  stalled = false;
  clock.ms += 60000;
  assert.equal((await sender.flush()).durable, 1);
});

test("sender: concurrent flushes are single-flight", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { outbox, sender, calls } = await setup({
    fetch: createFakeFetch(async (call) => {
      await gate;
      return resultsForCall(call);
    }),
  });
  await outbox.enqueue([makeEnvelope(), makeEnvelope()]);
  const first = sender.flush();
  const second = sender.flush();
  assert.equal(first, second, "both callers share the in-flight promise");
  // let the async flush reach the fetch
  for (let i = 0; i < 10 && calls.length === 0; i++) await flushAsync();
  assert.equal(calls.length, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.durable, 2);
  assert.equal(b.durable, 2);
  assert.equal(calls.length, 1);
  assert.equal(outbox.stats().pending, 0);
});

test("sender: events enqueued during an in-flight flush are drained by the same call", async () => {
  // Regression: previously an enqueue that landed while a batch was on the wire
  // was only sent on the next alarm (up to a minute later), because flush()
  // returned the in-flight promise without a queued wake-up.
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let callCount = 0;
  const { outbox, sender, calls } = await setup({
    fetch: createFakeFetch(async (call) => {
      callCount += 1;
      if (callCount === 1) await gate;
      return resultsForCall(call);
    }),
  });
  await outbox.enqueue([makeEnvelope()]);
  const flushing = sender.flush();
  for (let i = 0; i < 10 && calls.length === 0; i++) await flushAsync();
  assert.equal(calls.length, 1, "first batch is in flight");
  assert.equal(outbox.stats().pending, 1);

  await outbox.enqueue([makeEnvelope()]);
  assert.equal(outbox.stats().pending, 2);
  release();
  const summary = await flushing;
  assert.equal(calls.length, 2, "the queued event must be sent before flush() resolves");
  assert.equal(summary.attempted, 2);
  assert.equal(summary.durable, 2);
  assert.equal(outbox.stats().pending, 0);
});

test("sender: ACK persistence failure surfaces storage_write_failed and keeps events", async () => {
  const { outbox, sender, fakes } = await setup({
    fetch: createFakeFetch((call) => resultsForCall(call)),
  });
  await outbox.enqueue([makeEnvelope()]);
  fakes.failWritesFor(1);
  const summary = await sender.flush();
  assert.equal(summary.error_code, "storage_write_failed");
  assert.equal(outbox.stats().pending, 1);
});

test("sender: unpaired config does not touch the network", async () => {
  const { outbox, sender, calls } = await setup({
    config: baseConfig({ token: null }),
    fetch: createFakeFetch((call) => resultsForCall(call)),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.error_code, "unpaired");
  assert.equal(calls.length, 0);
  assert.equal(outbox.stats().pending, 1);
  assert.equal(sender.getStatus().auth_state, "unpaired");
});

test("sender: non-loopback server_url is refused before fetch", async () => {
  const { outbox, sender, calls } = await setup({
    config: baseConfig({ server_url: "http://evil.example.com:8765" }),
    fetch: createFakeFetch((call) => resultsForCall(call)),
  });
  await outbox.enqueue([makeEnvelope()]);
  const summary = await sender.flush();
  assert.equal(summary.error_code, "invalid_server_url");
  assert.equal(summary.stopped, true);
  assert.equal(calls.length, 0);
  assert.equal(outbox.stats().pending, 1);
});

test("sender: batch limits are respected (50 events / 512 KiB contract, overrides for test)", async () => {
  const { outbox, sender, calls } = await setup({
    maxEvents: 2,
    fetch: createFakeFetch((call) => resultsForCall(call)),
  });
  await outbox.enqueue([makeEnvelope(), makeEnvelope(), makeEnvelope()]);
  // One flush drains all immediately-sendable events in batch-sized requests.
  await sender.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.events.length, 2);
  assert.equal(calls[1].body.events.length, 1);
  assert.equal(outbox.stats().pending, 0);
});
