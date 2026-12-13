// Background service worker tests: MV3 wiring, message API, pairing, alarms,
// badge, persistence/restart. No network: fetch is a local double.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVmContext,
  loadExtensionModules,
  createFakeChrome,
  createFakeFetch,
  fakeResponse,
  flushAsync,
  makeEnvelope,
  BACKGROUND_MODULES,
} from "./helpers/extension-harness.mjs";

const NOW = 1_700_000_000_000;
const TOKEN = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"; // 43 chars, synthetic

function defaultFetchHandler(call) {
  if (call.url.endsWith("/v1/pair")) {
    return fakeResponse(200, {
      token: TOKEN,
      token_id: "token-id-1",
      scope: { id: "scope-uuid-1", label: "local-profile-1" },
      server_time: "2023-11-14T22:13:20.000Z",
    });
  }
  if (call.url.endsWith("/v1/events")) {
    return fakeResponse(200, {
      schema_version: 1,
      server_time: "2023-11-14T22:13:20.000Z",
      results: (call.body?.events ?? []).map((event) => ({
        event_id: event.event_id,
        status: "durable_accepted",
        warnings: [],
      })),
    });
  }
  return fakeResponse(404, { error: { code: "unknown_route" } });
}

async function setup(options = {}) {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const fakes = createFakeChrome({ storageData: options.storageData });
  const clock = { ms: NOW };
  const fetchDouble = createFakeFetch((call) => {
    if (options.fetchHandler) {
      const result = options.fetchHandler(call);
      if (result !== undefined && result !== null) return result;
    }
    return defaultFetchHandler(call);
  });
  const service = new CCA.BackgroundService({
    chrome: fakes.chrome,
    fetch: fetchDouble.fetch,
    now: () => clock.ms,
    random: () => 0.5,
  });
  await service.start();
  return { CCA, context, service, fakes, clock, calls: fetchDouble.calls };
}

test("service-worker: start seeds defaults, registers one alarm and sets the badge", async () => {
  const { service, fakes, calls } = await setup();
  const status = await service.getStatus();
  assert.equal(status.paired, false);
  assert.equal(status.auth_state, "unpaired");
  assert.equal(status.capture_enabled, false);
  assert.equal(status.pending, 0);
  assert.equal(status.queue_limit, 2000);
  const config = fakes.storageData["cca.config.v1"];
  assert.equal(config.schema_version, 1);
  assert.equal(config.server_url, "http://127.0.0.1:8765");
  assert.equal(config.token, null);
  assert.equal(config.account_scope, "local-profile-1");
  assert.equal(fakes.calls.alarmsCreate.length, 2);
  assert.equal(fakes.calls.alarmsCreate[0].name, "cca.flush");
  assert.equal(fakes.calls.alarmsCreate[0].info.periodInMinutes, 1);
  assert.equal(fakes.calls.alarmsCreate[1].name, "cca.history.tick");
  assert.equal(fakes.badge.text, "off");
});

test("service-worker: start() is idempotent", async () => {
  const { service, fakes } = await setup();
  await service.start();
  await service.start();
  assert.equal(fakes.calls.alarmsCreate.length, 2);
});

test("service-worker: cca.events enqueues and reports queue state (unpaired = keep locally)", async () => {
  const { service, fakes } = await setup();
  const response = await service.handleMessage({
    type: "cca.events",
    events: [makeEnvelope(), makeEnvelope()],
  });
  assert.equal(response.ok, true);
  assert.equal(response.queued, 2);
  assert.equal(response.rejected, 0);
  assert.equal(response.capture_at_risk, false);
  const status = await service.getStatus();
  assert.equal(status.pending, 2);
  assert.equal(status.pending_bytes > 0, true);
  assert.equal(status.paired, false);
  assert.equal(fakes.storageData["cca.outbox.v1"].entries.length, 2);
  assert.equal(fakes.badge.text, "off");
});

test("service-worker: cca.events validates the content-script contract", async () => {
  const { service } = await setup();
  const notArray = await service.handleMessage({ type: "cca.events", events: "nope" });
  assert.equal(notArray.ok, false);
  assert.equal(notArray.error_code, "invalid_request");
  const tooMany = Array.from({ length: 51 }, () => makeEnvelope());
  const overLimit = await service.handleMessage({ type: "cca.events", events: tooMany });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.error_code, "too_many_events");
  assert.equal(overLimit.max_events, 50);

  const invalid = await service.handleMessage({
    type: "cca.events",
    events: [makeEnvelope({ event_id: "bad id!!" })],
  });
  assert.equal(invalid.ok, true);
  assert.equal(invalid.queued, 0);
  assert.equal(invalid.rejected, 1);
});

test("service-worker: cca.status is a whitelist that never contains the token", async () => {
  const { service } = await setup();
  await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  const response = await service.handleMessage({ type: "cca.status" });
  assert.equal(response.ok, true);
  const serialized = JSON.stringify(response);
  assert.equal(serialized.includes(TOKEN), false);
  assert.equal(serialized.includes("token"), false);
  const expectedKeys = [
    "paired",
    "server_url",
    "client_name",
    "account_scope",
    "capture_enabled",
    "pending",
    "pending_bytes",
    "rejected",
    "rejected_bytes",
    "capture_at_risk",
    "paused",
    "last_durable_at",
    "last_error_code",
    "last_flush_at",
    "auth_state",
    "queue_limit",
    "queue_used_ratio",
    "needs_attention",
    "risk_reasons",
    "content_pending_events",
    "security_state",
    "security_error_code",
    "adapter",
  ];
  assert.deepEqual(Object.keys(response.status).sort(), expectedKeys.sort());
});

test("service-worker: start restricts storage.local to trusted contexts", async () => {
  const { fakes } = await setup();
  assert.deepEqual(fakes.calls.storageAccessLevel, [
    { accessLevel: "TRUSTED_CONTEXTS" },
  ]);
});

test("service-worker: content senders cannot run admin commands", async () => {
  const { service } = await setup();
  const contentSender = { tab: { id: 7 }, url: "http://127.0.0.1:8098/?tab=x" };
  for (const type of ["cca.pair", "cca.set_capture", "cca.flush", "cca.status", "cca.quarantine.clear", "cca.history.start", "cca.history.full_scan"]) {
    const response = await service.handleMessage({ type }, contentSender);
    assert.equal(response.ok, false, type);
    assert.equal(response.error_code, "forbidden_sender", type);
  }
  const allowed = await service.handleMessage(
    { type: "cca.content.config" },
    contentSender,
  );
  assert.equal(allowed.ok, true);
  assert.deepEqual(Object.keys(allowed.config).sort(), ["account_scope", "capture_enabled"]);
  assert.equal(JSON.stringify(allowed).includes(TOKEN), false);
});

test("service-worker: content projection is safe and extension senders keep admin access", async () => {
  const { service } = await setup();
  const contentSender = { tab: { id: 7 }, url: "http://127.0.0.1:8098/?tab=x" };
  const content = await service.handleMessage({ type: "cca.content.config" }, contentSender);
  assert.equal(content.ok, true);
  assert.equal(content.config.capture_enabled, false);
  assert.equal(content.config.account_scope, "local-profile-1");
  assert.deepEqual(Object.keys(content.config).sort(), ["account_scope", "capture_enabled"]);
  const extension = await service.handleMessage(
    { type: "cca.content.config" },
    { url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup/popup.html" },
  );
  assert.equal(extension.ok, true);
  const unknown = await service.handleMessage(
    { type: "cca.content.config" },
    { url: "https://example.invalid/" },
  );
  assert.equal(unknown.error_code, "forbidden_sender");
});

test("service-worker: quarantined events are explicitly not archived", async () => {
  const { service } = await setup();
  const event = makeEnvelope();
  await service.handleMessage({ type: "cca.events", events: [event] }, { url: "chrome-extension://test/popup.html" });
  await service.outbox.markResults([
    { event_id: event.event_id, status: "invalid", error_code: "invalid_payload" },
  ]);
  const response = await service.handleMessage({ type: "cca.status" });
  assert.equal(response.status.pending, 0);
  assert.equal(response.status.rejected, 1);
  assert.equal(response.status.needs_attention, true);
  assert.ok(response.status.risk_reasons.includes("quarantined_not_archived"));
  assert.equal(response.status.capture_at_risk, false, "capacity risk is independent of quarantine");

  const exported = await service.handleMessage({ type: "cca.quarantine.export" });
  assert.equal(exported.rejected[0].event.event_id, event.event_id);
  const cleared = await service.handleMessage({ type: "cca.quarantine.clear" });
  assert.equal(cleared.cleared, 1);
  const after = await service.handleMessage({ type: "cca.status" });
  assert.equal(after.status.rejected, 0);
  assert.equal(after.status.needs_attention, false);
});

test("service-worker: content pending risk is visible and clears", async () => {
  const { service } = await setup();
  const contentSender = { tab: { id: 7 }, url: "http://127.0.0.1:8098/?tab=x" };
  const risk = await service.handleMessage(
    { type: "cca.capture.risk", at_risk: true, reason: "enqueue_failed", pending_events: 2 },
    contentSender,
  );
  assert.equal(risk.ok, true);
  const status = await service.handleMessage({ type: "cca.status" });
  assert.equal(status.status.content_pending_events, 2);
  assert.equal(status.status.needs_attention, true);
  assert.ok(status.status.risk_reasons.includes("content_pending_not_persisted"));
  await service.handleMessage(
    { type: "cca.capture.risk", at_risk: false, reason: "", pending_events: 0 },
    contentSender,
  );
  const cleared = await service.handleMessage({ type: "cca.status" });
  assert.equal(cleared.status.content_pending_events, 0);
  assert.equal(cleared.status.needs_attention, false);
});

test("service-worker: storage isolation failure fails closed and can be retried", async () => {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const fakes = createFakeChrome({
    storageData: {
      "cca.config.v1": {
        schema_version: 1,
        server_url: "http://127.0.0.1:8765",
        token: TOKEN,
        token_id: "token-id-1",
        account_scope: "local-profile-1",
        capture_enabled: true,
        paired_at: "2023-11-14T22:13:20.000Z",
        client_name: "test",
      },
    },
  });
  const originalSetAccessLevel = fakes.chrome.storage.local.setAccessLevel;
  delete fakes.chrome.storage.local.setAccessLevel;
  const fetchDouble = createFakeFetch((call) => defaultFetchHandler(call));
  const service = new CCA.BackgroundService({
    chrome: fakes.chrome,
    fetch: fetchDouble.fetch,
    now: () => NOW,
    random: () => 0.5,
  });
  await service.start();
  const status = await service.getStatus();
  assert.equal(status.security_state, "blocked");
  assert.equal(status.paired, false);
  assert.equal(fakes.storageData["cca.config.v1"].token, null, "token is removed from content-readable storage");
  const pair = await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  assert.equal(pair.error_code, "storage_isolation_unavailable");
  const flush = await service.handleMessage({ type: "cca.flush" });
  assert.equal(flush.flush.error_code, "storage_isolation_unavailable");
  const capture = await service.handleMessage({ type: "cca.set_capture", enabled: true });
  assert.equal(capture.error_code, "storage_isolation_unavailable");

  // Explicit retry succeeds once the platform API is available again.
  fakes.chrome.storage.local.setAccessLevel = originalSetAccessLevel;
  const retried = await service.handleMessage({ type: "cca.security.retry" });
  assert.equal(retried.ok, true);
  assert.equal(retried.re_pair_required, true);
  assert.equal((await service.getStatus()).security_state, "ok");
});

test("service-worker: throwing storage access-level API also fails closed", async () => {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const fakes = createFakeChrome({
    storageData: {
      "cca.config.v1": {
        schema_version: 1,
        server_url: "http://127.0.0.1:8765",
        token: TOKEN,
        token_id: "token-id-1",
        account_scope: "local-profile-1",
        capture_enabled: true,
        paired_at: "2023-11-14T22:13:20.000Z",
        client_name: "test",
      },
    },
  });
  fakes.chrome.storage.local.setAccessLevel = () => {
    throw new Error("synthetic access-level rejection");
  };
  const fetchDouble = createFakeFetch((call) => defaultFetchHandler(call));
  const service = new CCA.BackgroundService({
    chrome: fakes.chrome,
    fetch: fetchDouble.fetch,
    now: () => NOW,
    random: () => 0.5,
  });
  await service.start();
  const status = await service.getStatus();
  assert.equal(status.security_state, "blocked");
  assert.equal(status.security_error_code, "storage_isolation_unavailable");
  assert.equal(fakes.storageData["cca.config.v1"].token, null);
});

test("service-worker: pairing persists config and never returns the token", async () => {
  const { service, fakes, calls } = await setup();
  const response = await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  assert.equal(response.ok, true);
  assert.equal(response.paired, true);
  assert.equal(response.account_scope, "local-profile-1");
  assert.equal(JSON.stringify(response).includes(TOKEN), false);
  const pairCall = calls.find((call) => call.url.endsWith("/v1/pair"));
  assert.equal(pairCall.body.pairing_code, "ABCD-EFGH");
  assert.equal(typeof pairCall.body.client_name, "string");
  const stored = fakes.storageData["cca.config.v1"];
  assert.equal(stored.token, TOKEN);
  assert.equal(stored.token_id, "token-id-1");
  assert.equal(stored.paired_at, "2023-11-14T22:13:20.000Z");
  const status = await service.getStatus();
  assert.equal(status.paired, true);
  assert.equal(status.auth_state, "paired");
  assert.equal(fakes.badge.text, "");
});

test("service-worker: pairing error statuses map to explicit error codes", async () => {
  const cases = [
    [400, "invalid_request"],
    [401, "invalid_pairing_code"],
    [409, "pairing_code_used"],
    [429, "too_many_attempts"],
  ];
  for (const [httpStatus, expectedCode] of cases) {
    const { service, fakes } = await setup({
      fetchHandler: (call) =>
        call.url.endsWith("/v1/pair") ? fakeResponse(httpStatus, { error: { code: "x" } }) : null,
    });
    const response = await service.handleMessage({
      type: "cca.pair",
      server_url: "http://127.0.0.1:8765",
      pairing_code: "ABCD-EFGH",
    });
    assert.equal(response.ok, false);
    assert.equal(response.error_code, expectedCode, `HTTP ${httpStatus}`);
    assert.equal(fakes.storageData["cca.config.v1"].token, null);
  }

  const { service, calls } = await setup();
  const nonLoopback = await service.handleMessage({
    type: "cca.pair",
    server_url: "https://example.com",
    pairing_code: "ABCD-EFGH",
  });
  assert.equal(nonLoopback.error_code, "invalid_server_url");
  assert.equal(calls.length, 0);
  const emptyCode = await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "   ",
  });
  assert.equal(emptyCode.error_code, "invalid_pairing_code");
});

test("service-worker: set_capture persists and returns the new state", async () => {
  const { service, fakes } = await setup();
  const enabled = await service.handleMessage({ type: "cca.set_capture", enabled: true });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.capture_enabled, true);
  assert.equal(fakes.storageData["cca.config.v1"].capture_enabled, true);
  const status = await service.getStatus();
  assert.equal(status.capture_enabled, true);
});

test("service-worker: cca.flush delivers queued events after pairing", async () => {
  const { service, fakes } = await setup();
  // Content may observe while unpaired (daemon down / not configured yet).
  await service.handleMessage({ type: "cca.events", events: [makeEnvelope(), makeEnvelope()] });
  assert.equal((await service.getStatus()).pending, 2);
  await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  const response = await service.handleMessage({ type: "cca.flush" });
  assert.equal(response.ok, true);
  assert.equal(response.flush.durable, 2);
  const status = await service.getStatus();
  assert.equal(status.pending, 0);
  assert.equal(status.last_durable_at, "2023-11-14T22:13:20.000Z");
  assert.equal(fakes.badge.text, "");
});

test("service-worker: 401 on events surfaces action_required and keeps the queue", async () => {
  const { service, fakes } = await setup({
    fetchHandler: (call) => (call.url.endsWith("/v1/events") ? fakeResponse(401, {}) : null),
  });
  await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  await service.handleMessage({ type: "cca.events", events: [makeEnvelope()] });
  const flush = await service.handleMessage({ type: "cca.flush" });
  assert.equal(flush.flush.stopped, true);
  assert.equal(flush.flush.error_code, "action_required");
  const status = await service.getStatus();
  assert.equal(status.pending, 1);
  assert.equal(status.auth_state, "action_required");
  assert.equal(status.paused, true);
  assert.equal(fakes.badge.text, "off");

  // Re-pairing clears action_required and resumes delivery.
  await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  const status2 = await service.getStatus();
  assert.equal(status2.auth_state, "paired");
  assert.equal(status2.paused, false);
});

test("service-worker: cca.capture.risk sets the at-risk badge and status flag", async () => {
  const { service, fakes } = await setup();
  const response = await service.handleMessage({
    type: "cca.capture.risk",
    at_risk: true,
    paused: true,
    reason: "outbox_at_risk",
    error_code: "capture_at_risk",
  });
  assert.equal(response.ok, true);
  assert.equal(response.capture_at_risk, true);
  const status = await service.getStatus();
  assert.equal(status.capture_at_risk, true);
  assert.equal(fakes.badge.text, "!");
  assert.equal(fakes.storageData["cca.outbox.v1"].capture_at_risk, true);
});

test("service-worker: pending count drives the badge text", async () => {
  const failing = await setup({
    fetchHandler: (call) => (call.url.endsWith("/v1/events") ? fakeResponse(503, {}) : null),
  });
  await failing.service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  await failing.service.handleMessage({ type: "cca.events", events: [makeEnvelope(), makeEnvelope()] });
  for (let i = 0; i < 20 && failing.fakes.badge.text !== "2"; i++) await flushAsync();
  assert.equal(failing.fakes.badge.text, "2");
});

test("service-worker: unknown messages are rejected with an error code", async () => {
  const { service } = await setup();
  const unknown = await service.handleMessage({ type: "cca.nope" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error_code, "unknown_message_type");
  const missing = await service.handleMessage({});
  assert.equal(missing.ok, false);
  assert.equal(missing.error_code, "invalid_request");
});

test("service-worker: alarms trigger an opportunistic flush", async () => {
  let eventsRequests = 0;
  const { service, fakes, calls, clock } = await setup({
    fetchHandler: (call) => {
      if (!call.url.endsWith("/v1/events")) return null;
      eventsRequests += 1;
      if (eventsRequests === 1) return fakeResponse(503, {});
      return null;
    },
  });
  await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  await service.handleMessage({ type: "cca.events", events: [makeEnvelope()] });
  for (let i = 0; i < 20 && eventsRequests === 0; i++) await flushAsync();
  const before = calls.filter((call) => call.url.endsWith("/v1/events")).length;
  assert.equal(before, 1, "first flush failed and kept the event");
  assert.equal((await service.getStatus()).pending, 1);

  clock.ms += 5001; // past the persisted retry backoff
  fakes.fireAlarm("cca.flush");
  for (let i = 0; i < 20 && (await service.getStatus()).pending > 0; i++) await flushAsync();
  const after = calls.filter((call) => call.url.endsWith("/v1/events")).length;
  assert.equal(after, 2, "alarm flush retried the pending event");
  assert.equal((await service.getStatus()).pending, 0);
});

test("service-worker: start only enables auto sync; full scan is its own action", async () => {
  const { service } = await setup();
  await service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  await service.handleMessage({ type: "cca.set_capture", enabled: true });
  for (let i = 0; i < 20; i++) await flushAsync();
  const extensionSender = { url: "chrome-extension://test/popup.html" };

  const beforeStart = await service.handleMessage({ type: "cca.history.status" }, extensionSender);
  assert.equal(beforeStart.status.enabled, false, "pairing and DOM capture must not enable history");
  const started = await service.handleMessage({ type: "cca.history.start" }, extensionSender);
  assert.equal(started.ok, true);
  assert.equal(started.status.phase, "idle");
  assert.equal(started.status.full_scan_pending, false);

  const scan = await service.handleMessage({ type: "cca.history.full_scan" }, extensionSender);
  assert.equal(scan.ok, true);
  assert.equal(scan.status.phase, "discover");
  assert.equal(scan.status.full_scan_pending, true);
});

test("service-worker: state survives a worker restart (copy of storageData)", async () => {
  const first = await setup();
  await first.service.handleMessage({
    type: "cca.pair",
    server_url: "http://127.0.0.1:8765",
    pairing_code: "ABCD-EFGH",
  });
  await first.service.handleMessage({ type: "cca.set_capture", enabled: true });

  // Simulate a browser/worker restart: copy the persisted object into a new VM
  // and fake chrome instance.
  const persisted = JSON.parse(JSON.stringify(first.fakes.storageData));
  const second = await setup({
    storageData: persisted,
    fetchHandler: (call) => (call.url.endsWith("/v1/events") ? fakeResponse(503, {}) : null),
  });
  await second.service.handleMessage({ type: "cca.events", events: [makeEnvelope()] });
  for (let i = 0; i < 20 && (await second.service.getStatus()).pending === 0; i++) await flushAsync();
  const beforeRestart = await second.service.getStatus();
  assert.equal(beforeRestart.pending, 1);

  const persistedAgain = JSON.parse(JSON.stringify(second.fakes.storageData));
  const third = await setup({
    storageData: persistedAgain,
    fetchHandler: (call) => (call.url.endsWith("/v1/events") ? fakeResponse(503, {}) : null),
  });
  const afterRestart = await third.service.getStatus();
  assert.equal(afterRestart.paired, true);
  assert.equal(afterRestart.capture_enabled, true);
  assert.equal(afterRestart.pending, 1, "outbox entries survive a worker restart");
  assert.equal(afterRestart.account_scope, "local-profile-1");
  assert.equal(JSON.stringify(afterRestart).includes(TOKEN), false);
});

const CONVERSATION_ID = "123e4567-e89b-42d3-a456-426614174000";
const extensionSender = { url: "chrome-extension://test/popup.html" };
const contentSender = { tab: { id: 7 }, url: "http://127.0.0.1:8098/?tab=x" };

function pairedStorage() {
  return {
    "cca.config.v1": {
      schema_version: 1,
      server_url: "http://127.0.0.1:8765",
      token: TOKEN,
      token_id: "token-id-1",
      account_scope: "local-profile-1",
      capture_enabled: true,
      paired_at: "2023-11-14T22:13:20.000Z",
      client_name: "test",
    },
  };
}

// Objects created inside the vm context have a different realm prototype, so
// compare their plain JSON shape instead of using deepStrictEqual directly.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("service-worker: per-conversation sync is extension-only and validated", async () => {
  const { service } = await setup();
  const denied = await service.handleMessage(
    { type: "cca.history.sync", conversationId: CONVERSATION_ID },
    contentSender,
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.error_code, "forbidden_sender");

  for (const conversationId of [undefined, "", 42, "x".repeat(129)]) {
    const invalid = await service.handleMessage(
      { type: "cca.history.sync", conversationId },
      extensionSender,
    );
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error_code, "invalid_request", String(conversationId));
  }

  const saved = service.history;
  service.history = null;
  const unavailable = await service.handleMessage(
    { type: "cca.history.sync", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  service.history = saved;
  assert.deepEqual(plain(unavailable), { ok: false, reason: "history_unavailable" });
});

test("service-worker: cca.history.sync delegates to the history engine", async () => {
  const { service } = await setup();
  const synced = [];
  service.history.syncNow = async (conversationId) => {
    synced.push(conversationId);
    return { ok: true, conversationId, title: "Synthetic chat", queued: true };
  };
  const response = await service.handleMessage(
    { type: "cca.history.sync", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  assert.deepEqual(synced, [CONVERSATION_ID]);
  assert.deepEqual(response, {
    ok: true,
    conversationId: CONVERSATION_ID,
    title: "Synthetic chat",
    queued: true,
  });
});

test("service-worker: full thread capture is extension-only and validated", async () => {
  const { service } = await setup();
  const denied = await service.handleMessage(
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID },
    contentSender,
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.error_code, "forbidden_sender");

  for (const conversationId of [42, "", "x".repeat(129)]) {
    const invalid = await service.handleMessage(
      { type: "cca.history.full_capture", conversationId },
      extensionSender,
    );
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error_code, "invalid_request", String(conversationId));
  }

  const noTabs = await service.handleMessage({ type: "cca.history.full_capture" }, extensionSender);
  assert.deepEqual(plain(noTabs), {
    ok: false,
    error_code: "tabs_unavailable",
    conversationId: null,
  });
});

test("service-worker: full thread capture reuses the open tab and syncs before scrolling", async () => {
  const { service, fakes } = await setup();
  const scripted = [];
  const createdTabs = [];
  const observed = [];
  const queried = [];
  fakes.chrome.tabs = {
    sendMessage: async (tabId, message) => {
      assert.equal(tabId, 5);
      assert.equal(message.conversationId, CONVERSATION_ID);
      observed.push(scripted.length);
      const images = scripted.length === 3 ? ["middle-image"] : [];
      return { ok: true, messages: ["one"], images, saved: images };
    },
    query: async (queryInfo) => {
      queried.push(queryInfo);
      if (queryInfo.active === true) {
        return [{ id: 1, url: `https://chatgpt.com/c/${CONVERSATION_ID}` }];
      }
      return [{ id: 5, url: `https://chatgpt.com/c/${CONVERSATION_ID}`, status: "complete" }];
    },
    get: async (tabId) => ({ id: tabId, status: "complete" }),
    create: async (properties) => {
      createdTabs.push(properties);
      return { id: 99 };
    },
  };
  fakes.chrome.scripting = {
    executeScript: async (details) => {
      scripted.push(details);
      if (details.args.length === 2) {
        const top = [0, 600, 1200, 1200][scripted.length - 2];
        return [{ result: { top, height: 2000, bottom: top === 1200, percent: top / 12 } }];
      }
      return [{ result: { atTop: true, scrolled: true, rounds: 4, height: 1234 } }];
    },
  };
  const synced = [];
  service.history.syncNow = async (conversationId) => {
    synced.push(conversationId);
    return { ok: true, conversationId, title: "Synthetic chat", queued: false };
  };

  const response = await service.handleMessage(
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  assert.deepEqual(plain(response), {
    ok: true,
    conversationId: CONVERSATION_ID,
    reason: null,
    scroll: { scrolled: true, rounds: 4, height: 1234 },
    sync: { ok: true, conversationId: CONVERSATION_ID, title: "Synthetic chat", queued: false },
  });
  assert.deepEqual(synced, [CONVERSATION_ID]);
  assert.deepEqual(createdTabs, [], "an already open conversation tab is reused");
  assert.deepEqual(observed, [2, 3, 4, 5], "every window is archived before moving");
  const progress = await service.getFullCaptureStatus();
  assert.equal(progress.phase, "completed");
  assert.equal(progress.percent, 100);
  assert.equal(progress.savedImages, 1);
  assert.equal(scripted.length, 5);
  assert.deepEqual(plain(scripted[0].target), { tabId: 5 });
  assert.deepEqual(plain(scripted[0].args.slice(1)), [CONVERSATION_ID, null]);
  assert.equal(typeof scripted[0].func, "function");
  assert.deepEqual(plain(queried), [{}], "only conversation tabs are listed, the active tab is untouched");
});

test("service-worker: full thread reconnects to a tab left open across an extension reload", async () => {
  const { service, fakes } = await setup();
  let injected = false;
  let windows = 0;
  const url = `https://chatgpt.com/c/${CONVERSATION_ID}`;
  fakes.chrome.tabs = {
    query: async () => [{ id: 5, url }],
    get: async () => ({ id: 5, url, status: "complete" }),
    sendMessage: async () => {
      if (!injected) throw new Error("Could not establish connection. Receiving end does not exist.");
      windows += 1;
      return { ok: true, messages: ["one"], images: [], saved: [] };
    },
  };
  fakes.chrome.scripting = {
    executeScript: async (details) => {
      assert.equal(details.target.tabId, 5);
      if (details.files) {
        assert.deepEqual(plain(details.files), ["content.js"]);
        assert.equal(injected, false, "only reconnect once");
        injected = true;
        return [];
      }
      return [{ result: details.args.length === 3
        ? { atTop: true, scrolled: false, rounds: 1, height: 800 }
        : { top: 0, height: 800, bottom: true } }];
    },
  };
  service.history.syncNow = async () => ({ ok: true, queued: false });
  const response = await service.handleMessage(
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  assert.equal(response.ok, true, response.reason);
  assert.equal(windows, 2);
  assert.equal((await service.getFullCaptureStatus()).phase, "completed");
});

test("service-worker: scheduled captures pause while hidden and reuse their own window", async () => {
  const { service, fakes, context } = await setup();
  context.setTimeout = resolve => resolve();
  fakes.chrome.storage.session = fakes.chrome.storage.local;
  service.config.capture_enabled = true;
  service.config.token = "SYNTHETIC";
  const url = `https://chatgpt.com/c/${CONVERSATION_ID}`;
  const tabActions = [];
  let windows = 0;
  let hidden = true;
  const tab = {id:9, windowId:21, active:true, url, status:"complete"};
  fakes.chrome.windows = {create: async properties => {
    tabActions.push(plain(properties));
    return {tabs:[tab]};
  }};
  fakes.chrome.tabs = {
    query: async () => [{ id: 1, url, active: true }],
    update: async (id, changes) => { tabActions.push(id); return Object.assign(tab,changes); },
    get: async () => tab,
    remove: async (id) => { tabActions.push(id); },
    sendMessage: async (id) => {
      assert.equal(id, 9);
      windows += 1;
      const messages = windows < 3 ? ["chatgpt:first"] : ["chatgpt:last"];
      return { ok: true, messages, images: ["inline"], saved: ["inline"] };
    },
  };
  fakes.chrome.scripting = {
    executeScript: async ({ target, args }) => {
      assert.equal(target.tabId, 9);
      if (!args) {
        assert.equal((await service.getFullCaptureStatus()).phase, "waiting_visible");
        hidden = false;
        return [{result:false}];
      }
      if (hidden) return [{result:{reason:"capture_hidden"}}];
      if (args.length === 3) {
        assert.equal(args[2], "first");
        return [{ result: { atTop: true, scrolled: true, rounds: 1, height: 800 } }];
      }
      return [{ result: { top: 0, height: 800, bottom: true } }];
    },
  };
  service.history.syncNow = async () => { assert.fail("provider detail is already synced"); };
  const reason = await service.captureScheduledPage({
    id: CONVERSATION_ID, firstVisibleMessageId: "first", lastVisibleMessageId: "last",
  }, () => null);
  assert.equal(reason, null);
  assert.deepEqual(tabActions, [{ url, type:"popup", focused:true, width:1040, height:880 }]);
  const progress = await service.getFullCaptureStatus();
  assert.equal(progress.phase, "completed");
  assert.equal(windows, 3, "the first stable bottom is provisional until the final message is seen");
  assert.equal(progress.savedImages, 1);
  assert.equal(await service.captureScheduledPage({id:"another",firstVisibleMessageId:"first"}, () => null), null);
  assert.equal(tab.url, "https://chatgpt.com/c/another");
  tab.url = "https://chatgpt.com/g/g-project/c/another";
  await service.closeScanWindow();
  assert.deepEqual(tabActions.slice(1), [9,9]);
  await service.openScanWindow(fakes.chrome.tabs, "another");
  tab.url = "https://chatgpt.com/c/user-navigation";
  await service.closeScanWindow();
  assert.equal(tabActions.length,4);
});

test("service-worker: full thread waits for the visible transcript to really reach the top", async () => {
  const { service, context, fakes } = await setup();
  fakes.chrome.tabs = {
    sendMessage: async () => ({ ok: true, messages: [], images: [], saved: [] }),
    query: async () => [{id: 1, url: `https://chatgpt.com/c/${CONVERSATION_ID}`}],
    get: async () => ({status: "complete"}),
  };
  const host = {
    scrollTop: 42000, scrollHeight: 69000, clientHeight: 800,
    getBoundingClientRect: () => ({top: 50}),
    scrollTo: ({top}) => {
      writes += 1;
      if (writes >= 4 && !blocked) host.scrollTop = top;
      if (top > 0) olderPageLoaded = true;
    },
  };
  let writes = 0;
  let blocked = false;
  let olderPageLoaded = false;
  const turn = {
    closest: () => host,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({top: 80, bottom: 100, height: 20}),
    getAttribute: (name) => name === "data-turn-key"
      ? (olderPageLoaded ? "synthetic-first-turn" : "synthetic-partial-top") : null,
    querySelector: () => null,
  };
  context.document = {
    querySelectorAll: () => [
      {clientHeight: 0, querySelectorAll: () => { throw new Error("hidden copy"); }},
      {clientHeight: 800, closest: () => null, querySelectorAll: () => [turn]},
    ],
  };
  context.location = {pathname: `/c/${CONVERSATION_ID}`};
  let pageTime = 0;
  context.Date = class extends Date { static now() { return pageTime; } };
  context.setTimeout = (resolve, delay) => { pageTime += delay; resolve(); };
  fakes.chrome.scripting = {
    executeScript: async ({func, args}) => args.length === 2
      ? [{result: { top: 0, height: 69000, bottom: true }}]
      : [{result: await func(...args)}],
  };
  service.history.syncNow = async () => ({ok: true, queued: false, firstVisibleMessageId: "synthetic-first-turn"});
  const request = {type: "cca.history.full_capture", conversationId: CONVERSATION_ID};
  const completed = await service.handleMessage(request, extensionSender);
  assert.equal(completed.ok, true);
  assert.equal(host.scrollTop, 0);
  assert.equal(writes, 6);
  assert.equal(olderPageLoaded, true);

  blocked = true;
  host.scrollTop = 42000;
  const incomplete = await service.handleMessage(request, extensionSender);
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.reason, "top_not_reached");

  blocked = false;
  service.history.syncNow = async () => ({ok: true, queued: false});
  const unverified = await service.handleMessage(request, extensionSender);
  assert.equal(unverified.reason, "top_unverified");
  assert.equal(host.scrollTop, 0);
});

test("service-worker: top search keeps paging while older batches are still making progress", async () => {
  const { service, context, fakes } = await setup();
  let pageTime = 0;
  let nudged = false;
  const host = {
    scrollTop: 70000, clientHeight: 800,
    get scrollHeight() { return 76000 + pageTime; },
    getBoundingClientRect: () => ({ top: 50 }),
    scrollTo({ top }) { this.scrollTop = top; if (top > 0) nudged = true; },
  };
  const turn = {
    closest: () => host,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 80, bottom: 100, height: 20 }),
    getAttribute: (name) => name === "data-turn-key"
      ? (nudged && pageTime >= 50_000 ? "real-first" : `batch-${Math.floor(pageTime / 5_000)}`) : null,
    querySelector: () => null,
  };
  context.document = { querySelectorAll: () => [{clientHeight: 800, closest: () => null, querySelectorAll: () => [turn]}] };
  context.location = { pathname: `/c/${CONVERSATION_ID}` };
  context.Date = class extends Date { static now() { return pageTime; } };
  context.setTimeout = (resolve, delay) => { pageTime += delay; resolve(); };
  fakes.chrome.scripting = { executeScript: async ({ func, args }) => [{ result: await func(...args) }] };

  const result = await service.scrollConversationToTop(1, CONVERSATION_ID, "real-first");
  assert.equal(result.ok, true);
  assert.equal(host.scrollTop, 0);
  assert.ok(nudged);

  // A virtualized turn can retain its wrapper ID while older pages mount.
  pageTime = 0;
  turn.getAttribute = name => name === "data-turn-key" ? "wrapper" : null;
  turn.querySelector = selector => selector === "[data-user-message-bubble]" ? {
    closest: () => ({getAttribute: () => pageTime >= 45_000 ? "real-first,related" : "partial"}),
  } : null;
  const modern = await service.scrollConversationToTop(1, CONVERSATION_ID, "real-first");
  assert.equal(modern.ok, true);
  assert.ok(pageTime >= 45_000);
});

test("service-worker: older pages still count as progress when scroll anchoring moves away from zero", async () => {
  const { service, context, fakes } = await setup();
  let elapsed = 0;
  let batch = 0;
  const host = {
    scrollTop: 1000, scrollHeight: 9000, clientHeight: 800,
    getBoundingClientRect: () => ({top: 50}),
    scrollTo({top}) { this.scrollTop = top; },
  };
  const turn = {
    closest: () => host,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({top: 80, bottom: 100, height: 20}),
    getAttribute: name => name === "data-turn-key" ? (batch === 4 ? "first" : `batch-${batch}`) : null,
    querySelector: () => null,
  };
  context.document = { querySelectorAll: () => [{clientHeight: 800, closest: () => null, querySelectorAll: () => [turn]}] };
  context.location = { pathname: `/c/${CONVERSATION_ID}` };
  context.Date = class extends Date { static now() { return elapsed; } };
  context.setTimeout = (resolve, delay) => {
    elapsed += delay;
    if (batch < 4) {
      if (Math.floor(elapsed / 10_000) > batch) { batch++; host.scrollHeight += 1200; }
      host.scrollTop = 1200;
    }
    resolve();
  };
  fakes.chrome.scripting = { executeScript: async ({func, args}) => [{ result: await func(...args) }] };
  const result = await service.scrollConversationToTop(1, CONVERSATION_ID, "first");
  assert.equal(result.ok, true);
  assert.equal(host.scrollTop, 0);
});

test("service-worker: a long captured reply advances only as far as the next lazy image", async () => {
  const { service, context, fakes } = await setup();
  const offsets = [];
  const host = {
    scrollTop: 0, clientHeight: 800, scrollHeight: 6000,
    getBoundingClientRect: () => ({top: 0}),
    scrollTo({top}) { offsets.push(top); this.scrollTop = Math.min(top, 5200); },
  };
  const turn = {
    dataset: {turnKey: "user"}, closest: () => host,
    getBoundingClientRect: () => ({top: -host.scrollTop, height: 6000, bottom: 6000 - host.scrollTop}),
    querySelectorAll: () => [{dataset: {dilMessageId: "reply"}}],
  };
  const image = {
    getBoundingClientRect: () => ({width: 100, height: 100, top: 2600 - host.scrollTop, bottom: 2700 - host.scrollTop}),
    querySelector: () => ({complete: true, naturalWidth: 100}),
  };
  context.HTMLImageElement = class {};
  context.document = {querySelectorAll: () => [{
    clientHeight: 800, closest: () => null, querySelector: () => turn,
    querySelectorAll: selector => selector === "[data-turn-key]" ? [turn] : [image],
  }]};
  context.location = {pathname: `/c/${CONVERSATION_ID}`};
  context.setTimeout = resolve => resolve();
  fakes.chrome.scripting = {executeScript: async ({func,args}) => [{result: await func(...args)}]};
  fakes.chrome.tabs = {sendMessage: async () => ({
    ok: true, messages: offsets.length ? ["chatgpt:user","chatgpt:reply"] : ["chatgpt:user"],
  })};
  const reason = await service.sweepFullThread(1, CONVERSATION_ID, "reply", service.config.account_scope, () => null);
  assert.equal(reason, null);
  assert.deepEqual(offsets.slice(0,3), [600, 2400, 5800]);
  const sweep = () => service.sweepFullThread(1, CONVERSATION_ID, "reply", service.config.account_scope,
    () => null, ["chatgpt:middle"]);
  assert.equal(await sweep(), "media_message_missing");
  fakes.chrome.tabs.sendMessage = async () => ({ok: true, messages: ["chatgpt:middle", "chatgpt:reply"]});
  assert.equal(await sweep(), null);
});

test("service-worker: full thread capture opens the conversation tab when needed", async () => {
  const { service, fakes } = await setup();
  const createdTabs = [];
  fakes.chrome.tabs = {
    sendMessage: async () => ({ ok: true, messages: [], images: [], saved: [] }),
    query: async () => [],
    get: async () => ({ id: 42, status: "complete" }),
  };
  fakes.chrome.windows = {
    create: async (properties) => {
      createdTabs.push(properties);
      return {tabs:[{id:42,windowId:17}]};
    },
  };
  fakes.chrome.scripting = {
    executeScript: async ({args}) => [{ result: args.length === 2 ? { top: 0, height: 900, bottom: true } : { atTop: true, scrolled: true, rounds: 2, height: 900 } }],
  };
  const synced = [];
  service.history.syncNow = async (conversationId) => {
    synced.push(conversationId);
    return { ok: true, conversationId, title: "Synthetic chat", queued: false };
  };
  const response = await service.handleMessage(
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  assert.equal(response.ok, true);
  assert.equal(response.conversationId, CONVERSATION_ID);
  assert.deepEqual(plain(createdTabs), [
    { url: `https://chatgpt.com/c/${CONVERSATION_ID}`, type:"popup", focused:true, width:1040, height:880 },
  ]);
  assert.deepEqual(synced, [CONVERSATION_ID]);
});

test("service-worker: full thread capture can derive the conversation from the active tab", async () => {
  const { service, fakes } = await setup();
  fakes.chrome.tabs = {
    sendMessage: async () => ({ ok: true, messages: [], images: [], saved: [] }),
    query: async () => [{ id: 1, url: `https://chatgpt.com/c/${CONVERSATION_ID}`, status: "complete" }],
    get: async (tabId) => ({ id: tabId, status: "complete" }),
  };
  fakes.chrome.scripting = {
    executeScript: async ({args}) => [{ result: args.length === 2 ? { top: 0, height: 500, bottom: true } : { atTop: true, scrolled: true, rounds: 1, height: 500 } }],
  };
  const synced = [];
  service.history.syncNow = async (conversationId) => {
    synced.push(conversationId);
    return { ok: true, conversationId, title: "Synthetic chat", queued: false };
  };

  const derived = await service.handleMessage({ type: "cca.history.full_capture" }, extensionSender);
  assert.equal(derived.ok, true);
  assert.equal(derived.conversationId, CONVERSATION_ID);
  assert.deepEqual(synced, [CONVERSATION_ID]);

  fakes.chrome.tabs.query = async () => [{ id: 1, url: "https://chatgpt.com/" }];
  const noConversation = await service.handleMessage(
    { type: "cca.history.full_capture" },
    extensionSender,
  );
  assert.deepEqual(plain(noConversation), {
    ok: false,
    conversationId: null,
    reason: "not_chatgpt_tab",
  });
});

test("service-worker: full thread capture reports scripting and indexing failures", async () => {
  const { service, fakes } = await setup();
  fakes.chrome.tabs = {
    sendMessage: async () => ({ ok: true, messages: [], images: [], saved: [] }),
    query: async () => [{ id: 5, url: `https://chatgpt.com/c/${CONVERSATION_ID}`, status: "complete" }],
    get: async () => ({ id: 5, status: "complete" }),
  };

  const noScripting = await service.handleMessage(
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  assert.equal(noScripting.ok, false);
  assert.equal(noScripting.reason, "execute_failed");
  assert.equal(noScripting.conversationId, CONVERSATION_ID);

  fakes.chrome.scripting = {
    executeScript: async () => {
      throw new Error("cannot access contents of the page");
    },
  };
  const refused = await service.handleMessage(
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  assert.equal(refused.reason, "execute_failed");

  fakes.chrome.scripting = {
    executeScript: async ({args}) => [{ result: args.length === 2 ? { top: 0, height: 500, bottom: true } : { atTop: true, scrolled: false, rounds: 3, height: 500 } }],
  };
  service.history.syncNow = async (conversationId) => ({
    ok: false,
    conversationId,
    title: null,
    queued: false,
    reason: "not_discovered",
  });
  const notIndexed = await service.handleMessage(
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID },
    extensionSender,
  );
  assert.equal(notIndexed.ok, false);
  assert.equal(notIndexed.reason, "history_pending");
  assert.deepEqual(plain(notIndexed.scroll), { scrolled: false, rounds: 3, height: 500 });
});

test("service-worker: durable dom_live observations request a provider re-capture", async () => {
  const { service } = await setup();
  const requested = [];
  service.history.requestRealtimeSync = (conversationId) => {
    requested.push(conversationId);
  };
  const observed = await service.handleMessage(
    {
      type: "cca.events",
      events: [
        makeEnvelope({
          source: "dom_live",
          event_type: "message_observed",
          conversation_ref: `chatgpt:${CONVERSATION_ID}`,
        }),
        makeEnvelope({
          source: "dom_live",
          event_type: "message_observed",
          conversation_ref: `chatgpt:${CONVERSATION_ID}`,
        }),
        makeEnvelope({
          source: "history_api",
          event_type: "message_observed",
          conversation_ref: `chatgpt:${CONVERSATION_ID}`,
        }),
        makeEnvelope({
          source: "synthetic_dom",
          event_type: "message_observed",
          conversation_ref: "conv-synthetic-1",
        }),
      ],
    },
    extensionSender,
  );
  assert.equal(observed.ok, true);
  assert.equal(observed.queued, 4);
  assert.deepEqual(requested, [CONVERSATION_ID], "provider captures are deduped per batch");

  requested.length = 0;
  service.history.requestRealtimeSync = () => {
    throw new Error("provider must not break the ACK");
  };
  const stillQueued = await service.handleMessage(
    {
      type: "cca.events",
      events: [
        makeEnvelope({
          source: "dom_live",
          event_type: "message_observed",
          conversation_ref: `chatgpt:${CONVERSATION_ID}`,
        }),
      ],
    },
    extensionSender,
  );
  assert.equal(stillQueued.ok, true);
  assert.equal(stillQueued.queued, 1, "a failing provider re-sync must not reject the durable event");
});

test("service-worker: asset uploads use the chunked session endpoints", async () => {
  const { service, calls } = await setup({
    storageData: pairedStorage(),
    fetchHandler: (call) => {
      if (call.url.endsWith("/v1/assets/sessions") && call.method === "POST") {
        return fakeResponse(200, {
          session_id: "session-1",
          chunk_size: 3,
          max_bytes: 1024,
          received_bytes: 0,
          schema_version: 1,
        });
      }
      if (call.url.endsWith("/chunks?index=0")) {
        return fakeResponse(200, {
          session_id: "session-1",
          received_bytes: 3,
          next_index: 1,
          schema_version: 1,
        });
      }
      if (call.url.endsWith("/v1/assets/sessions/session-1/complete")) {
        return fakeResponse(200, { session_id: "session-1", status: "stored", schema_version: 1 });
      }
      if (call.url.endsWith("/v1/assets/sessions/session-1") && call.method === "DELETE") {
        return fakeResponse(200, { ok: true });
      }
      return undefined;
    },
  });
  const env = service.history.env;

  const created = await env.createAssetUpload("asset-ref-1", 7, "image/png");
  assert.deepEqual(plain(created), { ok: true, sessionId: "session-1", chunkSize: 3, error: null });
  const createCall = calls.find(
    (call) => call.method === "POST" && call.url.endsWith("/v1/assets/sessions"),
  );
  assert.equal(createCall.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(createCall.body, {
    asset_ref_id: "asset-ref-1",
    size_bytes: 7,
    mime_type: "image/png",
  });

  const chunk = await env.uploadAssetChunk(
    "asset-ref-1",
    "session-1",
    0,
    new Uint8Array([1, 2, 3]).buffer,
  );
  assert.deepEqual(plain(chunk), { ok: true, receivedBytes: 3, nextIndex: 1, error: null });
  const chunkCall = calls.find((call) => call.url.endsWith("/chunks?index=0"));
  assert.equal(chunkCall.method, "POST");
  assert.equal(chunkCall.headers["Content-Type"], "application/octet-stream");
  assert.equal(chunkCall.body.byteLength, 3);

  const completed = await env.completeAssetUpload("asset-ref-1", "session-1");
  assert.deepEqual(plain(completed), { ok: true, status: "stored", error: null });

  await env.abandonAssetUpload("asset-ref-1", "session-1");
  const abandonCall = calls.find((call) => call.method === "DELETE");
  assert.equal(abandonCall.url.endsWith("/v1/assets/sessions/session-1"), true);
});

test("service-worker: asset session HTTP errors map to explicit codes", async () => {
  const { service } = await setup({
    storageData: pairedStorage(),
    fetchHandler: (call) => {
      if (call.url.endsWith("/v1/assets/sessions")) {
        return fakeResponse(413, { error: { code: "asset_too_large", message: "too big" } });
      }
      return undefined;
    },
  });
  const env = service.history.env;
  const created = await env.createAssetUpload("asset-ref-1", 99, null);
  assert.deepEqual(plain(created), {
    ok: false,
    sessionId: null,
    chunkSize: 0,
    error: "asset_too_large",
  });

});

test("service-worker serializes inline image batches across concurrent messages", async () => {
  const { service } = await setup();
  service.config.token = "synthetic-token";
  service.config.capture_enabled = true;
  service.sender.flush = async () => ({});
  let active = 0;
  let maximum = 0;
  let captured = 0;
  service.history.captureInlineImage = async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setImmediate(resolve));
    captured += 1;
    active -= 1;
    return true;
  };
  const message = {
    scope: service.config.account_scope,
    items: [
      { key: "chatgpt:synthetic:inline:0123456789abcdef",
        url: "https://images.openai.com/static-rsc-1/synthetic" },
      { key: "chatgpt:synthetic:inline:0123456789abcdee",
        url: "https://images.openai.com/static-rsc-1/synthetic-two" },
    ],
  };
  await Promise.all([service.handleInlineImages(message), service.handleInlineImages(message)]);
  assert.equal(captured, 4);
  assert.equal(maximum, 1);
});
