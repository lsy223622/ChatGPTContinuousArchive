// Security-focused history tests: credential isolation for download URLs,
// redirect policy and Retry-After parsing. All URLs are synthetic; no real
// network request is made.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BACKGROUND_MODULES,
  createFakeChrome,
  createVmContext,
  fakeResponse,
  flushAsync,
  loadExtensionModules,
} from "./helpers/extension-harness.mjs";

const NOW = 1_700_000_000_000;
const AUTH = { authorization: "Bearer SYNTHETIC-SECRET", "chatgpt-account-id": "acct-synthetic" };

function responseWithBytes(status, body, headers, bytes) {
  const response = fakeResponse(status, body, headers);
  response.arrayBuffer = async () => bytes ?? new Uint8Array([1, 2, 3, 4]).buffer;
  return response;
}

function setup(handler, extraEnv = {}) {
  const context = createVmContext({ crypto: globalThis.crypto, atob: globalThis.atob });
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const { chrome } = createFakeChrome();
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init, headers: init.headers ?? {} });
    return handler(url, init, calls);
  };
  let uploaded = null;
  const sync = new CCA.HistoryApiSync({
    chrome,
    fetch,
    sleep: async () => {},
    accountScope: "local-profile-1",
    enqueue: async () => ({ ok: true, queued: 1, duplicates: 0, rejected: 0 }),
    lookupAsset: async () => ({ asset_ref_id: "ref-synthetic", status: "referenced_only" }),
    uploadAsset: async (_ref, bytes, mime, sha256) => {
      uploaded = { bytes: new Uint8Array(bytes), mime, sha256 };
      return true;
    },
    now: () => NOW,
    ...extraEnv,
  });
  sync.auth = { headers: { ...AUTH }, updatedAt: new Date(NOW).toISOString() };
  return { CCA, sync, calls, uploaded: () => uploaded };
}

test("history publishes the account email as display metadata without sending credentials", async () => {
  const published = [];
  const { sync } = setup(() => fakeResponse(200, {}), {
    publishCatalog: async (...args) => { published.push(args); return true; },
  });
  const claims = Buffer.from(JSON.stringify({
    "https://api.openai.com/profile": { email: "viewer@example.invalid" },
  })).toString("base64url");
  const headers = { ...AUTH, authorization: "Bearer synthetic." + claims + ".signature" };
  await sync.onAuth(headers);
  await sync.onAuth(headers);
  assert.equal(published.length, 1);
  assert.deepEqual(published[0].slice(1), [false, sync.accountScope, "viewer@example.invalid"]);
  assert.equal(JSON.stringify(published).includes(headers.authorization), false);
  await sync.onAuth({ ...headers, "chatgpt-account-id": "second-account" });
  assert.equal(published.length, 2);
  assert.notEqual(published[0][2], published[1][2]);
});

function assetState(downloadUrl) {
  return {
    historyOptIn: true,
    phase: "capture",
    items: {},
    assetTasks: {
      key1: {
        assetKey: "key1",
        providerFileId: "file-synthetic",
        mimeType: "image/png",
        displayName: "synthetic.png",
        status: "queued",
        attempts: 0,
      },
    },
    fullDiscoveryDone: true,
    discoveredCount: 1,
    doneCount: 0,
    failedCount: 0,
    lastActionAt: null,
    lastDiscoveryAt: null,
    nextDiscoveryAt: null,
    lastSuccessAt: null,
    lastError: null,
    pausedReason: null,
    resumeAt: null,
    pendingFullScan: false,
    consecutive429: 0,
    total429: 0,
    last429At: null,
    last429Endpoint: null,
    lastRetryAfterRaw: null,
    day: "2023-11-14",
    usedToday: 0,
    sessionCaptures: 0,
    downloadUrl,
  };
}

async function runAsset(testCase, downloadResponse) {
  const { CCA, sync, calls, uploaded } = setup((url, init) => {
    if (url.includes("/file-synthetic/download")) {
      return fakeResponse(200, { download_url: testCase.downloadUrl, mime_type: "image/png" });
    }
    return downloadResponse(url, init, calls);
  });
  const state = assetState(testCase.downloadUrl);
  const result = await sync.processAsset(state);
  return { CCA, sync, calls, uploaded, state, result };
}

test("download target: same-origin backend API may carry auth", async () => {
  const result = await runAsset(
    { downloadUrl: "https://chatgpt.com/backend-api/files/f/content" },
    () => responseWithBytes(200, "", {}, new Uint8Array([5]).buffer),
  );
  assert.equal(result.calls[1].headers.authorization, AUTH.authorization);
  assert.equal(result.uploaded().bytes.length, 1);
});

test("download target: signed cross-origin URL never carries auth", async () => {
  const result = await runAsset(
    { downloadUrl: "https://files.oaiusercontent.com/signed/blob?x=1" },
    () => responseWithBytes(200, "", {}, new Uint8Array([9, 9]).buffer),
  );
  const target = result.CCA.resolveDownloadTarget(
    "https://files.oaiusercontent.com/signed/blob?x=1",
  );
  assert.equal(target.authenticated, false);
  assert.equal(result.calls[1].headers.authorization, undefined);
  assert.equal(result.uploaded().bytes.length, 2);
});

test("download target: same-origin redirect to cross-origin drops auth", async () => {
  const result = await runAsset(
    { downloadUrl: "https://chatgpt.com/backend-api/files/redirect/start" },
    (url, init) => {
      if (url.includes("/backend-api/files/redirect/start")) {
        return responseWithBytes(302, "", { location: "https://files.oaiusercontent.com/final" });
      }
      assert.equal(init.headers.authorization, undefined);
      return responseWithBytes(200, "", {}, new Uint8Array([7]).buffer);
    },
  );
  assert.equal(result.calls[1].headers.authorization, AUTH.authorization);
  assert.equal(result.calls[2].headers.authorization, undefined);
});

test("download target: insecure or malformed URLs are rejected before fetching", async () => {
  for (const downloadUrl of ["http://chatgpt.com/backend-api/files/x", "javascript:alert(1)", "not a url::"]) {
    const result = await runAsset(
      { downloadUrl },
      () => {
        throw new Error("must not fetch an untrusted URL");
      },
    );
    assert.equal(result.calls.length, 1, `${downloadUrl} should only fetch API metadata`);
    assert.equal(result.state.assetTasks.key1.status, "queued");
    assert.equal(result.state.assetTasks.key1.attempts, 1);
  }
});

test("download target: 401 pauses for user auth instead of retrying", async () => {
  const result = await runAsset(
    { downloadUrl: "https://chatgpt.com/backend-api/files/protected" },
    () => responseWithBytes(401, "", {}, undefined),
  );
  assert.equal(result.state.pausedReason, "auth_required");
  assert.equal(result.state.lastError, "auth_required");
  assert.equal(result.state.assetTasks.key1.status, "queued");
  assert.equal(result.state.assetTasks.key1.attempts, 0);
});

test("download target: 403 fails only that attachment, not the whole sync", async () => {
  const result = await runAsset(
    { downloadUrl: "https://chatgpt.com/backend-api/files/forbidden" },
    () => responseWithBytes(403, "", {}, undefined),
  );
  assert.equal(result.state.pausedReason, null);
  assert.equal(result.state.phase === "paused", false);
  assert.equal(result.state.assetTasks.key1.status, "failed");
  assert.equal(result.state.assetTasks.key1.attempts, 1);
  assert.equal(result.state.assetTasks.key1.lastError, "file_access_denied");
});

test("attachment lookup separates sign-in, access denied, missing files and throttling", async () => {
  const expectations = [
    [401, "queued", "file_auth_required", 0, "auth_required"],
    [403, "failed", "file_access_denied", 1, null],
    [404, "failed", "file_not_found", 1, null],
    [410, "failed", "file_gone", 1, null],
    [429, "queued", "rate_limited", 0, "rate_limited"],
  ];
  for (const [http, status, reason, attempts, pause] of expectations) {
    const { sync, calls } = setup(() => fakeResponse(http, {}, { "retry-after": "600" }));
    const state = assetState(null);
    sync.state = state;
    await sync.processAsset(state);
    assert.equal(calls.length, 1);
    assert.equal(state.assetTasks.key1.status, status, `HTTP ${http}`);
    assert.equal(state.assetTasks.key1.lastError, reason);
    assert.equal(state.assetTasks.key1.attempts, attempts);
    assert.equal(state.pausedReason, pause);
    if (http === 429) assert.ok(state.resumeAt >= NOW + 600_000);
  }
});

test("signed URL rejection is retried with a newly requested URL", async () => {
  const clock = { ms: NOW };
  let lookups = 0;
  const { sync, uploaded } = setup((url) => {
    if (url.endsWith("/file-synthetic/download")) {
      return fakeResponse(200, { download_url: `https://files.oaiusercontent.com/signed/${++lookups}` });
    }
    return responseWithBytes(url.endsWith("/1") ? 403 : 200, "", {});
  }, { now: () => clock.ms });
  const state = assetState(null);
  sync.state = state;
  await sync.processAsset(state);
  assert.equal(state.assetTasks.key1.lastError, "download_link_http_403");
  assert.equal(state.pausedReason, null);
  clock.ms = state.assetTasks.key1.notBefore;
  await sync.processAsset(state);
  assert.equal(lookups, 2);
  assert.equal(state.assetTasks.key1.status, "done");
  assert.ok(uploaded());
});

test("download target: interruption is retried after the persisted backoff", async () => {
  let fail = true;
  const clock = { ms: NOW };
  const { CCA, sync, state } = (() => {
    const built = setup((url) => {
      if (url.includes("/file-synthetic/download")) {
        return fakeResponse(200, {
          download_url: "https://files.oaiusercontent.com/signed/retry",
          mime_type: "image/png",
        });
      }
      if (fail) throw new Error("synthetic network interruption");
      return responseWithBytes(200, "", {}, new Uint8Array([3]).buffer);
    }, { now: () => clock.ms });
    return { ...built, state: assetState("https://files.oaiusercontent.com/signed/retry") };
  })();
  await sync.processAsset(state);
  assert.equal(state.assetTasks.key1.attempts, 1);
  assert.equal(state.assetTasks.key1.status, "queued");
  assert.equal(state.assetTasks.key1.lastError, "asset_transfer_failed");
  // A transient failure is backed off and persisted, not retried in a tight loop.
  assert.equal(state.assetTasks.key1.notBefore, NOW + 15 * 60_000);
  assert.equal(await sync.processAsset(state), false, "the notBefore window is respected");
  fail = false;
  clock.ms = NOW + 15 * 60_000;
  await sync.processAsset(state);
  assert.equal(state.assetTasks.key1.status, "done");
  assert.equal(state.assetTasks.key1.lastError, null);
  assert.equal(typeof CCA.resolveDownloadTarget, "function");
});

test("history discovery publishes ordered catalog; full scan is complete, incremental is not", async () => {
  const published = [];
  const { sync } = setup(
    (url) => {
      if (url.includes("/backend-api/conversations?") && !url.includes("is_archived=true") && url.includes("exclude_conversation_origin=tpp") && url.includes("offset=0")) {
        return fakeResponse(200, {
          items: [
            { id: "conv-one", title: "Synthetic one", update_time: 1700000000 },
            { id: "conv-two", title: "Synthetic two", update_time: 1699999999 },
          ],
          total: 2,
        });
      }
      return fakeResponse(200, { items: [], total: 0 });
    },
    {
      publishCatalog: async (items, complete, accountScope) => {
        published.push({ items, complete, accountScope });
      },
    },
  );
  const state = assetState(null);
  state.items = {};
  state.fullDiscoveryDone = false;
  state.pendingFullScan = true;
  const first = await sync.discover(state);
  assert.equal(first.ok, true);
  assert.equal(state.pendingFullScan, false);
  assert.equal(state.fullDiscoveryDone, true);
  assert.equal(published.length, 1);
  assert.equal(published[0].complete, true);
  assert.equal(published[0].accountScope, "local-profile-1");
  assert.equal(
    JSON.stringify(published[0].items.map((item) => item.conversation_ref)),
    JSON.stringify(["chatgpt:conv-one", "chatgpt:conv-two"]),
  );
  assert.equal(
    JSON.stringify(published[0].items.map((item) => item.title)),
    JSON.stringify(["Synthetic one", "Synthetic two"]),
  );

  // A routine incremental check publishes an incomplete catalog and only asks
  // for the first page of the normal + tpp lists.
  const second = await sync.discover(state);
  assert.equal(second.ok, true);
  assert.equal(published.length, 2);
  assert.equal(published[1].complete, false);
});

test("history state from another account root is reset before reuse", async () => {
  const context = createVmContext({ crypto: globalThis.crypto });
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const { chrome } = createFakeChrome({
    storageData: {
      "cca.history.v1": {
        historyOptIn: true,
        phase: "idle",
        accountScope: "acct-old",
        fullDiscoveryDone: true,
        items: {
          "old-conversation": { id: "old-conversation", status: "done", attempts: 0, updateTime: "1" },
        },
        assetTasks: {},
      },
    },
  });
  const sync = new CCA.HistoryApiSync({
    chrome,
    fetch: async () => fakeResponse(200, {}),
    accountScope: "acct-new",
    enqueue: async () => ({ ok: true, queued: 0, duplicates: 0, rejected: 0 }),
    now: () => NOW,
  });
  const status = await sync.status();
  assert.equal(status.discovered, 0);
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.accountScope, "acct-new");
  assert.equal(stored.items["old-conversation"], undefined);
});

test("history auth derives a stable opaque account scope and notifies content", async () => {
  const context = createVmContext({ crypto: globalThis.crypto });
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const { chrome } = createFakeChrome();
  const scopes = [];
  const sync = new CCA.HistoryApiSync({
    chrome,
    fetch: async () => fakeResponse(200, {}),
    accountScope: "local-profile-1",
    enqueue: async () => ({ ok: true, queued: 0, duplicates: 0, rejected: 0 }),
    setAccountScope: (scope) => scopes.push(scope),
    now: () => NOW,
  });
  const auth = await sync.onAuth({
    authorization: "Bearer synthetic",
    "chatgpt-account-id": "account/raw identifier",
  });
  assert.equal(auth.ok, true);
  assert.equal(scopes.length, 1);
  assert.match(scopes[0], /^acct-[0-9a-f]{24}$/);
  assert.equal(scopes[0].includes("account/raw"), false);
  await sync.onAuth({
    authorization: "Bearer synthetic-2",
    "chatgpt-account-id": "account/raw identifier",
  });
  assert.equal(scopes.length, 1, "same account does not churn the scope");
});

test("captured conversations keep the discovery updateTime, not the detail drift", async () => {
  const { chrome } = createFakeChrome({
    storageData: {
      "cca.history.auth.v1": { headers: { ...AUTH }, updatedAt: new Date(NOW).toISOString() },
      "cca.history.v1": {
        historyOptIn: true,
        phase: "capture",
        fullDiscoveryDone: true,
        items: {
          conv1: { id: "conv1", updateTime: "1790000000", status: "queued", attempts: 0 },
        },
        assetTasks: {},
        discoveredCount: 1,
        doneCount: 0,
        failedCount: 0,
        lastActionAt: null,
        lastDiscoveryAt: NOW,
        lastSuccessAt: null,
        lastError: null,
        pausedReason: null,
        resumeAt: null,
        day: new Date(NOW).toISOString().slice(0, 10),
        usedToday: 0,
        sessionCaptures: 0,
      },
    },
  });
  const context = createVmContext({ crypto: globalThis.crypto });
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const sync = new CCA.HistoryApiSync({
    chrome,
    fetch: async () => fakeResponse(200, {
      update_time: 1790000001,
      messages: [{
        id: "m1",
        author: { role: "user" },
        content: { content_type: "text", parts: ["synthetic"] },
        create_time: 1790000000,
        recipient: "all",
      }],
    }),
    accountScope: "local-profile-1",
    enqueue: async () => ({ ok: true, queued: 1, duplicates: 0, rejected: 0 }),
    now: () => NOW,
  });
  const result = await sync.tick();
  assert.equal(result.ok, true);
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.items.conv1.status, "done");
  assert.equal(stored.items.conv1.updateTime, "1790000000");
});

test("asset tasks honour the same minimum action interval as history details", async () => {
  const { chrome } = createFakeChrome({
    storageData: {
      "cca.history.auth.v1": { headers: { ...AUTH }, updatedAt: new Date(NOW).toISOString() },
      "cca.history.v1": {
        historyOptIn: true,
        phase: "capture",
        items: {},
        assetTasks: {
          key1: {
            assetKey: "key1",
            providerFileId: "",
            mimeType: "image/png",
            displayName: "synthetic.png",
            status: "queued",
            attempts: 0,
          },
        },
        lastActionAt: NOW - 30_000,
        discoveredCount: 0,
        doneCount: 0,
        failedCount: 0,
      },
    },
  });
  let lookups = 0;
  const context = createVmContext({ crypto: globalThis.crypto });
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const sync = new CCA.HistoryApiSync({
    chrome,
    fetch: async () => fakeResponse(200, {}),
    accountScope: "local-profile-1",
    enqueue: async () => ({ ok: true, queued: 0, duplicates: 0, rejected: 0 }),
    lookupAsset: async () => {
      lookups += 1;
      return { asset_ref_id: "ref-synthetic", status: "referenced_only" };
    },
    uploadAsset: async () => true,
    now: () => NOW,
  });
  const first = await sync.tick();
  assert.equal(first.skipped, "interval");
  assert.equal(lookups, 0);
  sync.state.lastActionAt = NOW - 61_000;
  const second = await sync.tick();
  assert.equal(second.asset, true);
  assert.equal(lookups, 1);
  const third = await sync.tick();
  assert.equal(third.skipped, "interval");
  assert.equal(lookups, 1);
});

test("retry-after: persisted future resume survives worker construction", async () => {
  const context = createVmContext({ crypto: globalThis.crypto });
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const { chrome } = createFakeChrome({
    storageData: {
      "cca.history.v1": {
        historyOptIn: true,
        phase: "paused",
        pausedReason: "rate_limited",
        resumeAt: NOW + 2 * 60 * 60_000,
        items: {},
        assetTasks: {},
        discoveredCount: 0,
      },
    },
  });
  const sync = new CCA.HistoryApiSync({
    chrome,
    fetch: async () => fakeResponse(200, {}),
    accountScope: "local-profile-1",
    enqueue: async () => ({ ok: true, queued: 0, duplicates: 0, rejected: 0 }),
    now: () => NOW,
  });
  const auto = await sync.autoStart();
  const status = await sync.status();
  assert.equal(auto.skipped, "rate_limited");
  assert.equal(status.rate_limited_until, new Date(NOW + 2 * 60 * 60_000).toISOString());
});

test("retry-after: seconds, HTTP-date and invalid values are parsed safely", () => {
  const { CCA } = setup(() => fakeResponse(200, {}));
  assert.equal(CCA.parseRetryAfterMs("7200", NOW), 7_200_000);
  assert.equal(
    CCA.parseRetryAfterMs(new Date(NOW + 3 * 60 * 60_000).toUTCString(), NOW),
    3 * 60 * 60_000,
  );
  assert.equal(CCA.parseRetryAfterMs(null, NOW), 5 * 60_000);
  assert.equal(CCA.parseRetryAfterMs("not-a-date", NOW), 5 * 60_000);
  assert.equal(CCA.parseRetryAfterMs("0", NOW), 30_000);
  assert.equal(CCA.parseRetryAfterMs(new Date(NOW - 60_000).toUTCString(), NOW), 30_000);
});

// ---------------------------------------------------------------------------
// Scheduling regressions: worker restarts, Start vs full scan, 429 backoff.
// ---------------------------------------------------------------------------

function persistedHistoryState(overrides = {}) {
  return {
    historyOptIn: true,
    phase: "idle",
    items: {
      conv1: {
        id: "conv1",
        updateTime: "1700000000",
        capturedUpdateTime: "1700000001",
        status: "done",
        attempts: 0,
      },
    },
    assetTasks: {},
    fullDiscoveryDone: true,
    catalogInitialized: true,
    accountScope: "local-profile-1",
    discoveredCount: 1,
    doneCount: 1,
    failedCount: 0,
    lastActionAt: NOW - 90_000,
    lastDiscoveryAt: NOW - 60_000,
    nextDiscoveryAt: NOW + 60 * 60_000,
    lastSuccessAt: new Date(NOW - 60_000).toISOString(),
    lastError: null,
    pausedReason: null,
    resumeAt: null,
    pendingFullScan: false,
    consecutive429: 0,
    total429: 0,
    last429At: null,
    last429Endpoint: null,
    lastRetryAfterRaw: null,
    day: new Date(NOW).toISOString().slice(0, 10),
    usedToday: 1,
    sessionCaptures: 1,
    ...overrides,
  };
}

function persistedSetup(options = {}) {
  const clock = options.clock ?? { ms: NOW };
  const state = options.state ?? persistedHistoryState();
  const { chrome } = createFakeChrome({
    storageData: {
      "cca.history.auth.v1": { headers: { ...AUTH }, updatedAt: new Date(NOW).toISOString() },
      "cca.history.v1": state,
    },
  });
  const context = createVmContext({ crypto: globalThis.crypto });
  const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    return options.handler
      ? options.handler(url, init, calls)
      : fakeResponse(200, { items: [], total: 0 });
  };
  const published = [];
  const sync = new CCA.HistoryApiSync({
    chrome,
    fetch,
    sleep: async () => {},
    accountScope: "local-profile-1",
    enqueue: async () => ({ ok: true, queued: 0, duplicates: 0, rejected: 0 }),
    publishCatalog: (items, complete, accountScope) => {
      published.push({ items, complete, accountScope });
    },
    capturePage: options.capturePage,
    now: () => clock.ms,
    random: options.random ?? (() => 0.5),
  });
  return { CCA, sync, chrome, calls, published, clock };
}

test("old automatically enabled state requires explicit consent and retains its queue", async () => {
  const { sync, chrome, calls } = persistedSetup({
    state: persistedHistoryState({ historyOptIn: undefined, enabled: true, nextDiscoveryAt: 0 }),
  });
  await sync.autoStart();
  await sync.tick();
  assert.equal((await sync.status()).enabled, false);
  assert.equal(calls.length, 0);
  await sync.start();
  const saved = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(saved.items.conv1.status, "done");
  const restarted = persistedSetup({ state: saved });
  await restarted.sync.autoStart();
  assert.equal((await restarted.sync.status()).enabled, true);
});

test("worker restart while idle does not bypass the discovery interval", async () => {
  const { sync, calls } = persistedSetup();
  const auto = await sync.autoStart();
  assert.equal(auto.ok, true);
  assert.equal(auto.status.phase, "idle");
  const tick = await sync.tick();
  assert.equal(tick.skipped, "idle");
  assert.equal(calls.length, 0, "a worker restart in idle must not issue discovery requests");
});

test("history start enables automatic scanning without forcing a discovery", async () => {
  const state = persistedHistoryState({
    historyOptIn: false,
    phase: "paused",
    pausedReason: "user",
    nextDiscoveryAt: NOW + 60 * 60_000,
  });
  const { sync, calls, chrome } = persistedSetup({ state });
  const started = await sync.start();
  assert.equal(started.ok, true);
  assert.equal(started.status.phase, "idle");
  assert.equal(calls.length, 0);
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.fullDiscoveryDone, true);
  assert.equal(stored.pendingFullScan, false);
  const tick = await sync.tick();
  assert.equal(tick.skipped, "idle");
  assert.equal(calls.length, 0);
});

test("history full scan is an explicit action that pages every list variant", async () => {
  const state = persistedHistoryState({
    historyOptIn: false,
    phase: "paused",
    pausedReason: "user",
  });
  const { sync, calls, published, chrome } = persistedSetup({
    state,
    handler: (url) => {
      if (url.includes("/backend-api/conversations?") && url.includes("offset=0")) {
        return fakeResponse(200, {
          items: [{ id: "conv1", title: "Synthetic", update_time: 1700000100 }],
          total: 1,
        });
      }
      return fakeResponse(200, { items: [], total: 0 });
    },
  });
  const scan = await sync.fullScan();
  assert.equal(scan.ok, true);
  assert.equal(scan.status.phase, "discover");
  assert.equal(scan.status.full_scan_pending, true);
  const tick = await sync.tick();
  assert.equal(tick.ok, true);
  assert.equal(tick.phase, "capture");
  assert.equal(calls.length, 4, "full scan asks normal+tpp, archived+active");
  assert.ok(calls.some((call) => call.url.includes("is_archived=true")));
  assert.equal(published.length, 1);
  assert.equal(published[0].complete, true);
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.pendingFullScan, false);
  assert.equal(stored.fullDiscoveryDone, true);
  assert.equal(stored.nextDiscoveryAt, NOW + 4 * 60 * 60_000);
});

test("history reports the retry of a deferred page separately from its next catalog check", async () => {
  const state = persistedHistoryState({ phase: "idle" });
  const due = NOW + 30 * 60_000;
  state.items.conv1.pageCapture = { status: "queued", attempts: 1, notBefore: due, reason: "top_not_reached" };
  const { sync, clock, calls } = persistedSetup({ state });
  const waiting = await sync.status("conv1");
  assert.equal(waiting.pages_queued, 1);
  assert.equal(waiting.next_retry_at, new Date(due).toISOString());
  assert.equal(waiting.capture_retry_at, waiting.next_retry_at);
  assert.notEqual(waiting.next_retry_at, waiting.next_discovery_at);
  assert.equal((await sync.status("another")).capture_retry_at, null);
  await sync.tick();
  assert.equal(calls.length, 0);
  clock.ms = due;
  assert.equal((await sync.status("conv1")).next_retry_at, null);
});

test("full and incremental scans share a durable page queue while only full refreshes unchanged conversations", async () => {
  for (const full of [false, true]) {
    const starts = [];
    const state = persistedHistoryState({ nextDiscoveryAt: NOW - 1 });
    state.assetTasks.key1 = { ...assetState(null).assetTasks.key1, status: "failed", attempts: 1, lastError: "file_not_found" };
    const unchanged = { id: "conv1", title: "Unchanged", update_time: Number(state.items.conv1.updateTime) };
    const added = { id: "new-chat", title: "New", update_time: Number(unchanged.update_time) + 60 };
    const { CCA, sync, chrome, clock, calls } = persistedSetup({
      state,
      handler: (url) => url.includes("conversations?") ? fakeResponse(200, { items: [unchanged, added], total: 2 }) :
        fakeResponse(200, {
          title: "Synthetic chat", update_time: added.update_time,
          current_node: "one", mapping: { one: { id: "one", message: {
            id: "message-first", author: { role: "assistant" }, content: { content_type: "text", parts: ["Synthetic\n\n<AsyncImage query=\"example\"/>"] },
          } } },
        }),
      capturePage: async (item) => { assert.deepEqual([...item.mediaMessageRefs], ["chatgpt:message-first"]); starts.push([item.id, item.firstVisibleMessageId]); return null; },
    });
    if (full) await sync.fullScan();
    else assert.equal((await sync.tick()).phase, "discover");
    await sync.tick();
    assert.equal((await sync.status()).assets_failed, full ? 0 : 1);
    const interval = full ? 30_000 : 60_000;
    clock.ms += interval;
    assert.equal((await sync.tick()).captured, "new-chat");
    assert.equal((await sync.status()).pages_queued, 1);
    assert.equal((await sync.tick()).skipped, "interval");
    const restarted = new CCA.HistoryApiSync(sync.env);
    clock.ms += interval;
    assert.equal((await restarted.tick()).captured_page, "new-chat");
    assert.deepEqual(starts, [["new-chat", "message-first"]]);
    clock.ms += interval;
    const next = await restarted.tick();
    if (full) {
      assert.equal(next.captured, "conv1");
      assert.equal((await restarted.status()).full_scan_active, true);
      clock.ms += interval;
      assert.equal((await restarted.tick()).captured_page, "conv1");
      clock.ms += interval;
      await restarted.tick();
      assert.equal((await restarted.status()).full_scan_active, false);
    } else {
      assert.equal(next.phase, "idle");
      assert.equal(calls.some(({ url }) => url.includes("/conversation/conv1?")), false);
    }
    const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
    assert.equal(stored.items["new-chat"].pageCapture.status, "done");
    const beforeReopen = calls.length;
    clock.ms += 60_000;
    await restarted.queueRealtimeSync("new-chat");
    assert.equal(calls.length, beforeReopen + 1);
    assert.equal((await restarted.status()).pages_queued, 0, "reopening an unchanged chat preserves its verified page");
  }
});

test("incremental discovery uses two first-page requests and schedules a jittered check", async () => {
  const state = persistedHistoryState({ nextDiscoveryAt: NOW - 1 });
  const { sync, calls, published, chrome } = persistedSetup({
    state,
    handler: () =>
      fakeResponse(200, {
        items: [{ id: "conv1", title: "Synthetic", update_time: 1700000100 }],
        total: 1,
      }),
  });
  const idle = await sync.tick();
  assert.equal(idle.phase, "discover");
  assert.equal(calls.length, 0);
  const checked = await sync.tick();
  assert.equal(checked.phase, "capture");
  assert.equal(calls.length, 2);
  assert.equal(calls.every((call) => !call.url.includes("is_archived=true")), true);
  assert.equal(published.length, 1);
  assert.equal(published[0].complete, false);
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.lastDiscoveryAt, NOW);
  assert.equal(stored.nextDiscoveryAt, NOW + 4 * 60 * 60_000);
  assert.equal(stored.items.conv1.status, "queued", "a newer provider revision is queued");
});

test("discovery does not refetch a conversation the last capture already covered", async () => {
  let listUpdateTime = 1700000001;
  const { sync } = setup((url) => {
    if (
      url.includes("/backend-api/conversations?")
      && url.includes("exclude_conversation_origin=tpp")
      && !url.includes("is_archived=true")
    ) {
      return fakeResponse(200, {
        items: [{ id: "conv1", update_time: listUpdateTime }],
        total: 1,
      });
    }
    return fakeResponse(200, { items: [], total: 0 });
  });
  const state = assetState(null);
  state.items = {
    conv1: {
      id: "conv1",
      updateTime: "1700000000",
      capturedUpdateTime: "1700000001",
      status: "done",
      attempts: 0,
    },
  };
  state.pendingFullScan = false;
  await sync.discover(state);
  assert.equal(state.items.conv1.status, "done", "timestamp already covered by the capture");
  assert.equal(state.items.conv1.updateTime, "1700000001");

  listUpdateTime = 1700000600;
  await sync.discover(state);
  assert.equal(state.items.conv1.status, "queued", "a genuinely newer revision is captured");
  assert.equal(state.items.conv1.capturedUpdateTime, "1700000001");
});

test("429 backoff escalates with each consecutive failure", async () => {
  const clock = { ms: NOW };
  const { sync } = persistedSetup({
    clock,
    state: persistedHistoryState({ phase: "discover", nextDiscoveryAt: null, items: {} }),
    handler: () => fakeResponse(429, {}, {}),
    random: () => 0.5,
  });
  const first = await sync.tick();
  assert.equal(first.error_code, "rate_limited");
  const status1 = await sync.status();
  assert.equal(status1.consecutive_429, 1);
  assert.equal(status1.last_429_endpoint, "list");
  const expected1 = NOW + Math.round(5 * 60_000 * 1.075);
  assert.equal(Date.parse(status1.rate_limited_until), expected1);

  clock.ms = expected1 + 1;
  const resumed = await sync.tick();
  assert.equal(resumed.phase, "discover");
  const second = await sync.tick();
  assert.equal(second.error_code, "rate_limited");
  const status2 = await sync.status();
  assert.equal(status2.consecutive_429, 2);
  assert.equal(status2.total_429, 2);
  const expected2 = clock.ms + Math.round(10 * 60_000 * 1.075);
  assert.equal(Date.parse(status2.rate_limited_until), expected2);
});

test("429 backoff never shortens a server Retry-After", async () => {
  const clock = { ms: NOW };
  const { sync } = persistedSetup({
    clock,
    state: persistedHistoryState({ phase: "discover", nextDiscoveryAt: null, items: {} }),
    handler: () => fakeResponse(429, {}, { "retry-after": "1800" }),
    random: () => 0,
  });
  await sync.tick();
  const status = await sync.status();
  assert.equal(status.last_retry_after, "1800");
  assert.equal(status.last_429_endpoint, "list");
  assert.equal(Date.parse(status.rate_limited_until), NOW + 1_800_000);
});

// ---------------------------------------------------------------------------
// Attachment transfer: single-shot vs. chunked (1 GiB ceiling), backoff and
// the manual syncNow recovery path.
// ---------------------------------------------------------------------------

const MIB = 1024 * 1024;

/** Parse the Range header the chunked path must send; fails loudly otherwise. */
function parseRangeHeader(init) {
  const headers = init.headers ?? {};
  const value = headers.range ?? headers.Range;
  const match = /^bytes=(\d+)-(\d+)$/.exec(typeof value === "string" ? value : "");
  assert.ok(match, `expected a Range header, saw ${JSON.stringify(value)}`);
  return { start: Number(match[1]), end: Number(match[2]) };
}

/** Fake chunked-upload env methods recording every call the sync makes. */
function installChunkedEnv(overrides = {}) {
  const createCalls = [];
  const chunkCalls = [];
  const completions = [];
  const abandons = [];
  const env = {
    createAssetUpload: async (assetRefId, sizeBytes, mimeType) => {
      createCalls.push({ assetRefId, sizeBytes, mimeType });
      return { ok: true, sessionId: "session-1", chunkSize: 16 * MIB, error: null };
    },
    uploadAssetChunk: async (assetRefId, sessionId, index, bytes) => {
      chunkCalls.push({ assetRefId, sessionId, index, length: bytes.byteLength });
      if (overrides.failChunkIndex === index) {
        return { ok: false, receivedBytes: 0, nextIndex: index, error: "chunk_rejected" };
      }
      return { ok: true, receivedBytes: bytes.byteLength, nextIndex: index + 1, error: null };
    },
    completeAssetUpload: async (assetRefId, sessionId) => {
      completions.push({ assetRefId, sessionId });
      if (overrides.failComplete === true) {
        return { ok: false, status: null, error: "complete_rejected" };
      }
      return { ok: true, status: "verified_blob", error: null };
    },
    abandonAssetUpload: async (assetRefId, sessionId) => {
      abandons.push({ assetRefId, sessionId });
    },
  };
  return { env, createCalls, chunkCalls, completions, abandons };
}

/** Run one processAsset() pass with the given download-info metadata. */
async function runAssetTransfer(metadata, downloadResponse, chunkOverrides = {}) {
  const chunked = installChunkedEnv(chunkOverrides);
  const uploadedCalls = [];
  const { sync, calls } = setup(
    (url, init) => {
      if (url.includes("/file-synthetic/download")) return fakeResponse(200, metadata);
      return downloadResponse(url, init);
    },
    {
      ...chunked.env,
      uploadAsset: async (assetRefId, bytes, mime, sha256) => {
        uploadedCalls.push({ assetRefId, length: bytes.byteLength, mime, sha256 });
        return true;
      },
    },
  );
  const state = assetState(metadata.download_url);
  const result = await sync.processAsset(state);
  return { sync, calls, uploadedCalls, state, result, ...chunked };
}

test("asset transfer: >32 MiB files stream through a chunked upload session", async () => {
  const sizeBytes = 40 * MIB;
  const fullChunk = new ArrayBuffer(16 * MIB);
  const tailChunk = new ArrayBuffer(8 * MIB);
  const transfer = await runAssetTransfer(
    {
      download_url: "https://files.oaiusercontent.com/signed/large",
      mime_type: "application/pdf",
      file_size_bytes: sizeBytes,
    },
    (url, init) => {
      const { start, end } = parseRangeHeader(init);
      assert.equal(init.headers.authorization, undefined, "signed host never gets auth");
      const body = start >= 32 * MIB ? tailChunk : fullChunk;
      assert.equal(body.byteLength, end - start + 1);
      return responseWithBytes(206, "", {}, body);
    },
  );
  const task = transfer.state.assetTasks.key1;
  assert.equal(transfer.result, true);
  assert.equal(task.status, "done");
  assert.equal(task.lastError, null);
  assert.equal(transfer.state.lastError, null);
  assert.deepEqual(transfer.createCalls, [
    { assetRefId: "ref-synthetic", sizeBytes, mimeType: "application/pdf" },
  ]);
  assert.deepEqual(transfer.chunkCalls.map((call) => call.index), [0, 1, 2]);
  assert.deepEqual(
    transfer.chunkCalls.map((call) => call.length),
    [16 * MIB, 16 * MIB, 8 * MIB],
  );
  assert.equal(transfer.chunkCalls.every((call) => call.sessionId === "session-1"), true);
  assert.equal(transfer.completions.length, 1);
  assert.equal(transfer.abandons.length, 0);
  assert.equal(transfer.uploadedCalls.length, 0, "single-shot upload is not used");
  assert.deepEqual(
    transfer.calls
      .filter((call) => call.init.headers && call.init.headers.range)
      .map((call) => call.init.headers.range),
    ["bytes=0-16777215", "bytes=16777216-33554431", "bytes=33554432-41943039"],
  );
});

test("asset transfer: the 1 GiB ceiling is accepted chunk by chunk", async () => {
  const sizeBytes = 1024 * MIB;
  const fullChunk = new ArrayBuffer(16 * MIB);
  const transfer = await runAssetTransfer(
    {
      download_url: "https://files.oaiusercontent.com/signed/huge",
      mime_type: "video/mp4",
      file_size_bytes: sizeBytes,
    },
    (url, init) => {
      const { start, end } = parseRangeHeader(init);
      assert.equal(end - start + 1, 16 * MIB);
      return responseWithBytes(206, "", {}, fullChunk);
    },
  );
  assert.equal(transfer.state.assetTasks.key1.status, "done");
  assert.equal(transfer.createCalls[0].sizeBytes, 1024 * MIB);
  assert.equal(transfer.chunkCalls.length, 64);
  assert.equal(transfer.chunkCalls[63].index, 63);
  assert.equal(transfer.completions.length, 1);
  assert.equal(transfer.calls.length, 65, "one metadata call plus 64 Range requests");
});

test("asset transfer: >1 GiB files fail with asset_too_large and are never downloaded", async () => {
  const transfer = await runAssetTransfer(
    {
      download_url: "https://files.oaiusercontent.com/signed/too-big",
      mime_type: "video/mp4",
      file_size_bytes: 1024 * MIB + 1,
    },
    () => {
      throw new Error("must not download a file above the ceiling");
    },
  );
  const task = transfer.state.assetTasks.key1;
  assert.equal(task.status, "failed");
  assert.equal(task.lastError, "asset_too_large");
  assert.equal(task.attempts, 1);
  assert.equal(task.notBefore, null);
  assert.equal(transfer.state.lastError, "asset_too_large");
  assert.equal(transfer.createCalls.length, 0);
  assert.equal(transfer.calls.length, 1);
});

test("asset transfer: a signed URL that ignores Range fails without buffering", async () => {
  const transfer = await runAssetTransfer(
    {
      download_url: "https://files.oaiusercontent.com/signed/no-range",
      mime_type: "video/mp4",
      file_size_bytes: 40 * MIB,
    },
    () => responseWithBytes(200, "", {}, new Uint8Array([1, 2, 3, 4]).buffer),
  );
  const task = transfer.state.assetTasks.key1;
  assert.equal(task.status, "queued");
  assert.equal(task.lastError, "range_not_supported");
  assert.equal(task.attempts, 1);
  assert.equal(task.notBefore, NOW + 15 * 60_000);
  assert.equal(transfer.abandons.length, 1);
  assert.equal(transfer.completions.length, 0);
});

test("asset transfer: a rejected chunk abandons the session and backs off", async () => {
  const sizeBytes = 40 * MIB;
  const fullChunk = new ArrayBuffer(16 * MIB);
  const tailChunk = new ArrayBuffer(8 * MIB);
  const transfer = await runAssetTransfer(
    {
      download_url: "https://files.oaiusercontent.com/signed/chunk-failure",
      mime_type: "video/mp4",
      file_size_bytes: sizeBytes,
    },
    (url, init) => {
      const { start } = parseRangeHeader(init);
      return responseWithBytes(206, "", {}, start >= 32 * MIB ? tailChunk : fullChunk);
    },
    { failChunkIndex: 1 },
  );
  const task = transfer.state.assetTasks.key1;
  assert.equal(task.status, "queued");
  assert.equal(task.lastError, "chunk_rejected");
  assert.equal(task.attempts, 1);
  assert.equal(task.notBefore, NOW + 15 * 60_000);
  assert.equal(transfer.abandons.length, 1);
  assert.equal(transfer.completions.length, 0);
});

test("asset transfer: files within the single-shot limit keep the direct upload path", async () => {
  const transfer = await runAssetTransfer(
    {
      download_url: "https://chatgpt.com/backend-api/files/small/content",
      mime_type: "image/png",
      file_size_bytes: 2 * MIB,
    },
    () => responseWithBytes(200, "", {}, new Uint8Array([1, 2, 3]).buffer),
  );
  const task = transfer.state.assetTasks.key1;
  assert.equal(task.status, "done");
  assert.equal(transfer.uploadedCalls.length, 1);
  assert.equal(transfer.uploadedCalls[0].assetRefId, "ref-synthetic");
  assert.equal(transfer.uploadedCalls[0].length, 3);
  assert.equal(transfer.uploadedCalls[0].mime, "image/png");
  assert.match(transfer.uploadedCalls[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(transfer.createCalls.length, 0);
  assert.equal(transfer.chunkCalls.length, 0);
});

test("discovery requeues a failed conversation when the provider reports a new revision", async () => {
  const { sync } = setup((url) => {
    if (url.includes("/backend-api/conversations?") && url.includes("order=updated")) {
      return fakeResponse(200, {
        items: [{ id: "conv1", title: "Renamed synthetic", update_time: 1700000900 }],
        total: 1,
      });
    }
    return fakeResponse(200, { items: [], total: 0 });
  });
  const state = assetState(null);
  state.pendingFullScan = false;
  state.items = {
    conv1: {
      id: "conv1",
      updateTime: "1700000000",
      capturedUpdateTime: "1700000001",
      status: "failed",
      attempts: 3,
      title: "Old synthetic",
      lastError: "http_500",
      notBefore: NOW + 60 * 60_000,
    },
  };
  state.discoveredCount = 1;
  state.doneCount = 0;
  state.failedCount = 1;
  await sync.discover(state);
  const item = state.items.conv1;
  assert.equal(item.status, "queued");
  assert.equal(item.attempts, 0);
  assert.equal(item.lastError, null);
  assert.equal(item.notBefore, null);
  assert.equal(item.title, "Renamed synthetic");
  assert.equal(item.updateTime, "1700000900");
});

test("capture failures back off, fail after three strikes, and syncNow recovers", async () => {
  const clock = { ms: NOW };
  let failDetail = true;
  const detail = {
    update_time: 1700000500,
    title: "Synthetic retry",
    messages: [
      {
        id: "m1",
        author: { role: "user" },
        content: { content_type: "text", parts: ["synthetic"] },
        create_time: 1700000400,
        recipient: "all",
      },
    ],
  };
  const state = persistedHistoryState({
    phase: "capture",
    items: {
      conv1: {
        id: "conv1",
        updateTime: "1700000000",
        capturedUpdateTime: null,
        status: "queued",
        attempts: 0,
        title: "Synthetic retry",
        lastError: null,
        notBefore: null,
      },
    },
    doneCount: 0,
  });
  const { sync, chrome } = persistedSetup({
    clock,
    state,
    handler: (url) => {
      if (url.includes("/backend-api/conversations/conv1")) {
        return failDetail ? fakeResponse(500, {}) : fakeResponse(200, detail);
      }
      return fakeResponse(200, { items: [], total: 0 });
    },
  });
  const readItem = async () => {
    const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
    return stored.items.conv1;
  };

  const first = await sync.tick();
  assert.equal(first.error_code, "http_500");
  let item = await readItem();
  assert.equal(item.status, "queued");
  assert.equal(item.attempts, 1);
  assert.equal(item.lastError, "http_500", "the failure reason is persisted");
  assert.equal(item.notBefore, NOW + 30 * 60_000);

  sync.state.lastActionAt = clock.ms - 61_000;
  const waiting = await sync.tick();
  assert.equal(waiting.skipped, "not_before", "backoff is not bypassed by a tick");

  clock.ms = item.notBefore;
  const second = await sync.tick();
  assert.equal(second.error_code, "http_500");
  item = await readItem();
  assert.equal(item.attempts, 2);
  assert.equal(item.notBefore, clock.ms + 60 * 60_000);

  clock.ms = item.notBefore;
  const third = await sync.tick();
  assert.equal(third.error_code, "http_500");
  item = await readItem();
  assert.equal(item.status, "failed");
  assert.equal(item.attempts, 3);
  assert.equal(item.notBefore, null);
  assert.equal(item.lastError, "http_500");
  const status = await sync.status();
  assert.equal(status.failed, 1);
  assert.equal(status.failedItems.length, 1);
  assert.equal(status.failedItems[0].id, "conv1");
  assert.equal(status.failedItems[0].lastError, "http_500");
  assert.equal(status.failedItems[0].attempts, 3);

  failDetail = false;
  const recovered = await sync.syncNow("conv1");
  assert.equal(recovered.ok, true);
  assert.equal(recovered.conversationId, "conv1");
  assert.equal(recovered.queued, false);
  item = await readItem();
  assert.equal(item.status, "done");
  assert.equal(item.lastError, null);

  const missing = await sync.syncNow("absent-conversation");
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "not_discovered");
});

test("syncNow clears a session-budget pause and retries failed attachments", async () => {
  const state = persistedHistoryState({
    phase: "paused",
    pausedReason: "session_budget",
    resumeAt: NOW + 60_000,
    sessionCaptures: 10,
    doneCount: 0,
    failedCount: 1,
    items: {
      conv1: {
        id: "conv1",
        updateTime: "1700000000",
        capturedUpdateTime: null,
        status: "failed",
        attempts: 3,
        title: "Synthetic retry",
        lastError: "http_500",
        notBefore: null,
      },
    },
    assetTasks: {
      "asset-a": {
        assetKey: "asset-a",
        providerFileId: "file-a",
        mimeType: "image/png",
        displayName: null,
        status: "failed",
        attempts: 4,
        conversationId: "conv1",
        lastError: "upload_failed",
        notBefore: null,
      },
    },
  });
  const { sync } = persistedSetup({
    state,
    handler: (url) => {
      if (url.includes("/backend-api/conversations/conv1")) {
        return fakeResponse(200, {
          update_time: 1700000500,
          title: "Synthetic retry",
          messages: [
            {
              id: "m1",
              author: { role: "user" },
              content: { content_type: "text", parts: ["synthetic"] },
              create_time: 1700000400,
              recipient: "all",
            },
          ],
        });
      }
      return fakeResponse(200, { items: [], total: 0 });
    },
  });
  const result = await sync.syncNow("conv1");
  assert.equal(result.ok, true);
  assert.equal(sync.state.pausedReason, null);
  assert.equal(sync.state.sessionCaptures, 1, "the pause counter restarted, then captured once");
  assert.equal(sync.state.items.conv1.status, "done");
  assert.equal(sync.state.assetTasks["asset-a"].status, "queued");
  assert.equal(sync.state.assetTasks["asset-a"].lastError, null);
});

test("requestRealtimeSync queues a known conversation and throttles repeats for 60s", async () => {
  const clock = { ms: NOW };
  let detailRequests = 0;
  const state = persistedHistoryState({
    phase: "idle",
    lastActionAt: NOW - 90_000,
    items: {
      conv1: {
        id: "conv1",
        updateTime: "1700000000",
        capturedUpdateTime: "1700000001",
        status: "done",
        attempts: 0,
        title: "Synthetic live",
        lastError: null,
        notBefore: null,
      },
    },
  });
  const { sync, chrome } = persistedSetup({
    clock,
    state,
    handler: (url) => {
      if (url.includes("/backend-api/conversations/conv1")) {
        detailRequests += 1;
        return fakeResponse(200, { update_time: 1700000500, title: "Synthetic live", messages: [] });
      }
      return fakeResponse(200, { items: [], total: 0 });
    },
  });
  const readState = async () => (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];

  sync.requestRealtimeSync("conv1");
  await flushAsync();
  await flushAsync();
  assert.equal(detailRequests, 1, "an idle engine captures the newly observed conversation");
  let stored = await readState();
  assert.equal(stored.lastRealtimeRequestAt.conv1, NOW);
  assert.equal(stored.items.conv1.status, "done");

  sync.requestRealtimeSync("conv1");
  await flushAsync();
  await flushAsync();
  assert.equal(detailRequests, 1, "a repeat live sync inside 60s is throttled");
  stored = await readState();
  assert.equal(stored.lastRealtimeRequestAt.conv1, NOW, "the throttle window is not extended by repeats");

  clock.ms = NOW + 61_000;
  sync.requestRealtimeSync("conv1");
  await flushAsync();
  await flushAsync();
  assert.equal(detailRequests, 2, "the next live sync after 60s is allowed again");
});

test("requestRealtimeSync keeps a rate-limit pause and the session budget", async () => {
  const clock = { ms: NOW };
  const state = persistedHistoryState({
    phase: "paused",
    pausedReason: "rate_limited",
    resumeAt: NOW + 10 * 60_000,
    lastActionAt: NOW - 90_000,
    sessionCaptures: 3,
    items: {
      conv1: {
        id: "conv1",
        updateTime: "1700000000",
        capturedUpdateTime: "1700000001",
        status: "failed",
        attempts: 3,
        title: "Synthetic retry",
        lastError: "http_500",
        notBefore: NOW + 30 * 60_000,
      },
    },
  });
  const { sync, chrome, calls } = persistedSetup({
    clock,
    state,
    handler: () => fakeResponse(200, { items: [], total: 0 }),
  });
  sync.requestRealtimeSync("conv1");
  await flushAsync();
  await flushAsync();
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.phase, "paused");
  assert.equal(stored.pausedReason, "rate_limited");
  assert.equal(stored.resumeAt, NOW + 10 * 60_000);
  assert.equal(stored.sessionCaptures, 3);
  assert.equal(calls.length, 0, "an active Retry-After window blocks provider traffic");
  assert.equal(stored.items.conv1.status, "queued");
  assert.equal(stored.items.conv1.attempts, 3, "the live hook keeps the failure history");
  assert.equal(stored.items.conv1.lastError, "http_500");
  assert.equal(stored.items.conv1.notBefore, null, "only the retry gate is cleared");
  assert.equal(stored.lastRealtimeRequestAt.conv1, NOW);
});

test("requestRealtimeSync respects an explicit pause and ignores unknown conversations", async () => {
  const state = persistedHistoryState({
    historyOptIn: false,
    phase: "paused",
    pausedReason: "user",
  });
  const { sync, chrome } = persistedSetup({ state });
  sync.requestRealtimeSync("conv1");
  await flushAsync();
  await flushAsync();
  let stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.phase, "paused");
  assert.equal(stored.pausedReason, "user");
  assert.equal(stored.lastRealtimeRequestAt.conv1, NOW);
  assert.equal(stored.items.conv1.status, "queued");

  const fresh = persistedSetup();
  fresh.sync.requestRealtimeSync("absent-conversation");
  await flushAsync();
  await flushAsync();
  stored = (await fresh.chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(
    stored.lastRealtimeRequestAt?.["absent-conversation"],
    undefined,
    "unknown conversations are ignored silently",
  );
  assert.equal(stored.items.conv1.status, "done");
});

test("requestRealtimeSync is ignored while sign-in is required", async () => {
  const state = persistedHistoryState({
    phase: "paused",
    pausedReason: "auth_required",
    resumeAt: null,
  });
  const { sync, chrome } = persistedSetup({ state });
  sync.requestRealtimeSync("conv1");
  await flushAsync();
  await flushAsync();
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.pausedReason, "auth_required");
  assert.equal(stored.lastRealtimeRequestAt?.conv1, undefined);
  assert.equal(stored.items.conv1.status, "done");
});

test("plain-text conversations do not queue background pageCapture", async () => {
  const clock = { ms: NOW };
  const added = { id: "plain-chat", title: "Plain chat", update_time: 1700000200 };
  const pageCalls = [];
  const { sync, chrome } = persistedSetup({
    clock,
    state: persistedHistoryState({
      phase: "discover",
      nextDiscoveryAt: NOW - 1,
    }),
    handler: (url) => url.includes("/conversations?")
      ? fakeResponse(200, { items: [added], total: 1 })
      : fakeResponse(200, {
          title: "Plain chat", update_time: added.update_time,
          current_node: "one", mapping: { one: { id: "one", message: {
            id: "msg-plain", author: { role: "assistant" }, content: { content_type: "text", parts: ["Just markdown text."] },
          } } },
        }),
    capturePage: async (item) => { pageCalls.push(item.id); return null; },
  });
  await sync.tick();
  clock.ms += 60_000;
  assert.equal((await sync.tick()).captured, "plain-chat");
  assert.equal((await sync.status()).pages_queued, 0);
  clock.ms += 60_000;
  assert.equal((await sync.tick()).phase, "idle");
  assert.deepEqual(pageCalls, []);
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.items["plain-chat"].pageCapture, undefined);
});

test("requestRealtimeSync auto-registers unknown valid UUID conversations when enabled", async () => {
  const uuid = "68a1b2c3-d4e5-4f78-9012-3456789abcde";
  const { sync, chrome, calls } = persistedSetup({
    handler: (url) => {
      if (url.includes(`/conversations/${uuid}`)) {
        return fakeResponse(200, {
          title: "Brand new live thread",
          update_time: 1700000500,
          current_node: "n1",
          mapping: {
            n1: {
              id: "n1",
              message: {
                id: "m1",
                author: { role: "user" },
                content: { content_type: "text", parts: ["Hello"] },
              },
            },
          },
        });
      }
      return fakeResponse(404, {});
    },
  });
  sync.requestRealtimeSync(uuid);
  await flushAsync();
  await flushAsync();
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.ok(stored.items[uuid], "valid UUID should be auto-registered");
  assert.equal(stored.items[uuid].status, "done");
  assert.equal(calls.some((c) => c.url.includes(`/conversations/${uuid}`)), true);
});

test("asset tasks remember their conversation and status exposes retry projections", async () => {
  const { sync } = setup(() => fakeResponse(200, {}));
  const state = assetState(null);
  state.assetTasks = {};
  sync.trackAssets(
    [
      {
        event_type: "conversation_observed",
        conversation_ref: "chatgpt:conv-9",
        payload: { conversation_key: "chatgpt:conv-9", title: "Synthetic conversation" },
      },
      {
        event_type: "asset_referenced",
        payload: {
          asset_key: "asset-key",
          provider_file_id: "file-9",
          mime_hint: "image/png",
          display_name: "synthetic.png",
        },
      },
    ],
    state,
  );
  const task = state.assetTasks["asset-key"];
  assert.equal(task.conversationId, "conv-9");
  assert.equal(task.title, "Synthetic conversation");
  assert.equal(task.providerFileId, "file-9");
  assert.equal(task.mimeType, "image/png");

  const statusState = persistedHistoryState({
    doneCount: 0,
    failedCount: 1,
    items: {
      conva: {
        id: "conva",
        updateTime: "1700000005",
        capturedUpdateTime: null,
        status: "queued",
        attempts: 0,
        title: "Queued synthetic",
      },
      convb: {
        id: "convb",
        updateTime: "1700000003",
        capturedUpdateTime: null,
        status: "failed",
        attempts: 3,
        title: "Failed synthetic",
        lastError: "http_500",
      },
    },
    assetTasks: {
      "asset-done": {
        assetKey: "asset-done",
        providerFileId: "file-done",
        mimeType: "image/png",
        displayName: null,
        status: "done",
        attempts: 0,
      },
      "asset-failed": {
        assetKey: "asset-failed",
        providerFileId: "file-failed",
        mimeType: "image/png",
        displayName: null,
        status: "failed",
        attempts: 4,
        lastError: "upload_failed",
      },
    },
  });
  const persisted = persistedSetup({ state: statusState });
  const status = await persisted.sync.status();
  assert.equal(status.queued, 1);
  assert.equal(status.failed, 1);
  // Status projections cross the VM realm boundary, so compare by value.
  assert.equal(
    JSON.stringify(status.queuedItems),
    JSON.stringify([{ id: "conva", title: "Queued synthetic" }]),
  );
  assert.equal(
    JSON.stringify(status.failedItems),
    JSON.stringify([
      {
        id: "convb",
        title: "Failed synthetic",
        lastError: "http_500",
        attempts: 3,
        updateTime: "1700000003",
      },
    ]),
  );
  assert.equal(status.assetsDone, 1);
  assert.equal(status.assetsFailed, 1);
  assert.equal(status.assets_done, 1);
  assert.equal(status.assets_failed, 1);
});

test("legacy ambiguous attachment failures are re-queued once and visible in diagnostics", async () => {
  const task = { ...assetState(null).assetTasks.key1, status: "failed", attempts: 4, lastError: "auth_required" };
  const { sync, chrome } = persistedSetup({ state: persistedHistoryState({ assetTasks: { key1: task } }) });
  const status = await sync.status();
  assert.equal(status.assets_queued, 1);
  assert.equal(status.assets_failed, 0);
  assert.equal(status.assetIssues[0].lastError, "file_access_unverified");
  assert.equal(status.assetIssues[0].attempts, 0);
  const stored = (await chrome.storage.local.get("cca.history.v1"))["cca.history.v1"];
  assert.equal(stored.assetTasks.key1.status, "queued");
});

test("an attachment sign-in pause waits for new credentials across worker restarts", async () => {
  const { sync } = persistedSetup({ state: persistedHistoryState({
    phase: "paused", pausedReason: "auth_required", lastError: "auth_required",
  }) });
  await sync.onAuth({ authorization: AUTH.authorization });
  assert.equal((await sync.status()).paused_reason, "auth_required");
  await sync.onAuth({ authorization: "Bearer SYNTHETIC-RENEWED" });
  assert.equal((await sync.status()).paused_reason, null);
});

test("trackAssets migrates legacy size-cap failures but keeps real failures failed", () => {
  const { sync } = setup(() => fakeResponse(200, {}));
  const state = assetState(null);
  state.assetTasks = {
    legacy: {
      assetKey: "legacy",
      providerFileId: "file-legacy",
      mimeType: "application/pdf",
      displayName: "synthetic.pdf",
      status: "failed",
      attempts: 0,
      lastError: null,
      notBefore: null,
    },
    genuine: {
      assetKey: "genuine",
      providerFileId: "file-genuine",
      mimeType: "application/pdf",
      displayName: "synthetic-2.pdf",
      status: "failed",
      attempts: 2,
      lastError: "http_500",
      notBefore: NOW + 60 * 60_000,
    },
  };
  sync.trackAssets(
    [
      {
        event_type: "conversation_observed",
        conversation_ref: "chatgpt:conv-7",
        payload: { conversation_key: "chatgpt:conv-7", title: "Synthetic legacy" },
      },
      {
        event_type: "asset_referenced",
        payload: { asset_key: "legacy", provider_file_id: "file-legacy", mime_hint: "application/pdf" },
      },
      {
        event_type: "asset_referenced",
        payload: { asset_key: "genuine", provider_file_id: "file-genuine", mime_hint: "application/pdf" },
      },
    ],
    state,
  );
  const legacy = state.assetTasks.legacy;
  assert.equal(legacy.status, "queued", "the old 64 MiB guard failure is retried once");
  assert.equal(legacy.attempts, 0);
  assert.equal(legacy.lastError, null);
  assert.equal(legacy.notBefore, null);
  assert.equal(legacy.conversationId, "conv-7");
  const genuine = state.assetTasks.genuine;
  assert.equal(genuine.status, "failed", "a real failure with attempts > 0 is not auto-requeued");
  assert.equal(genuine.attempts, 2);
  assert.equal(genuine.lastError, "http_500");
  assert.equal(genuine.notBefore, NOW + 60 * 60_000);
});

test("history: pagination that still has earlier messages requires a continuation cursor", async () => {
  const { sync } = setup(() => fakeResponse(200, {
    messages: [{ id: "m1" }],
    page_info: { has_previous_page: true },
  }));
  const detail = await sync.fetchConversationDetail("synthetic");
  assert.equal(detail.ok, false);
  assert.equal(detail.error_code, "history_detail_pagination_incomplete");
});

test("history: hidden mapping nodes do not interrupt the visible branch", () => {
  const { sync } = setup(() => fakeResponse(200, {}));
  const visible = (id, role) => ({ id, author: { role }, content: {
    content_type: "text", parts: [id],
  } });
  const events = sync.eventsForConversation("synthetic", {
    current_node: "n4",
    mapping: {
      n1: { id: "n1", message: visible("m1", "user") },
      n2: { id: "n2", parent: "n1", message: { author: { role: "tool" } } },
      n3: { id: "n3", parent: "n2", message: visible("m3", "assistant") },
      n4: { id: "n4", parent: "n3", message: { author: { role: "tool" } } },
    },
  }, NOW);
  assert.equal(events[0].payload.visible_message_refs.join(","), "chatgpt:m1,chatgpt:m3");
  assert.equal(events.find(event => event.message_ref === "chatgpt:m3").payload.parent_key, "chatgpt:m1");
});

test("history keeps source metadata only for cited, safe targets", () => {
  const { sync } = setup(() => fakeResponse(200, {}));
  const events = sync.eventsForConversation("synthetic", {
    current_node: "n1",
    mapping: { n1: { id: "n1", message: {
      id: "m1", author: { role: "assistant" },
      content: { content_type: "text", parts: ['Evidence <Cite refs={["turn1view1","turn1view3"]}/>'] },
      metadata: { model_dil_v2: { appData: { opGenui: { componentResults: {
        widget: { state: { items: [
          { ref_id: "turn1view1", url: "https://example.invalid/read", title: "Archived source", snippet: "omit" },
          { ref_id: "turn1view2", url: "https://example.invalid/unused", title: "Unused source" },
          { ref_id: "turn1view3", url: "javascript:alert(1)", title: "Unsafe target" },
        ] } },
      } } } } },
    } } },
  }, NOW);
  const sources = events.find(event => event.event_type === "message_observed").payload.citation_sources;
  assert.deepEqual(JSON.parse(JSON.stringify(sources)), {
    turn1view1: { url: "https://example.invalid/read", title: "Archived source" },
  });
});

test("inline CDN images use the verified attachment path without credentials", async () => {
  const image = new Uint8Array([1, 2, 3, 4]);
  const { sync, calls, uploaded } = setup(() => new Response(image, {
    headers: { "content-type": "image/png" },
  }));
  assert.equal(await sync.captureInlineImage("inline", "https://images.openai.com.example.invalid/picture", "local-profile-1"), false);
  assert.equal(calls.length, 0);
  assert.equal(await sync.captureInlineImage("inline", "https://images.openai.com/static-rsc-4/image", "local-profile-1"), true);
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(calls[0].headers, {});
  assert.deepEqual(uploaded().bytes, image);
  assert.equal(uploaded().mime, "image/png");
});

test("inline CDN rate limiting stops later media requests and preserves Retry-After", async () => {
  const { sync, calls } = setup(() => new Response(null, {
    status: 429, headers: { "retry-after": "600" },
  }));
  const url = "https://images.openai.com/static-rsc-4/image";
  assert.equal(await sync.captureInlineImage("inline-first", url, "local-profile-1"), false);
  assert.equal(await sync.captureInlineImage("inline-second", url, "local-profile-1"), false);
  assert.equal(calls.length, 1);
  const status = await sync.status();
  assert.equal(status.paused_reason, "rate_limited");
  assert.ok(Date.parse(status.rate_limited_until) >= NOW + 600_000);
});


test("history spaces every pagination request and persists request timing", async () => {
  const clock = { ms: NOW };
  const starts = [];
  const env = { now: () => clock.ms, sleep: async ms => { clock.ms += ms; } };
  const { sync } = setup(() => { starts.push(clock.ms); return fakeResponse(200, {}); }, env);
  await sync.fetchJson("/backend-api/synthetic");
  await sync.fetchJson("/backend-api/synthetic?before=older");
  assert.equal(starts[1] - starts[0], 2000);
  assert.equal(sync.state.lastRequestAt, starts[1]);
});

test("history explicit full scan bypasses hourly session cap while preserving request spacing", async () => {
  const { sync } = setup(() => fakeResponse(200, { items: [] }));
  await sync.fullScan();
  const state = await sync.load();
  state.sessionCaptures = 10;
  assert.equal(state.fullScanActive, true);
  const result = await sync.tick();
  assert.notEqual(result.skipped, "session_budget");
  await sync.stop();
  assert.equal(state.fullScanActive, false);
});

test("history completed explicit scan starts a fresh automatic session budget", async () => {
  const clock = { ms: NOW };
  const { sync } = setup(() => fakeResponse(200, { items: [] }), {
    now: () => clock.ms, sleep: async ms => { clock.ms += ms; },
  });
  await sync.fullScan();
  await sync.tick();
  const state = await sync.load();
  state.sessionCaptures = 12;
  clock.ms += 30001;
  const completed = await sync.tick();
  assert.equal(completed.phase, "idle");
  assert.equal(state.fullScanActive, false);
  assert.equal(state.sessionCaptures, 0);
  clock.ms += 60001;
  const following = await sync.tick();
  assert.notEqual(following.skipped, "session_budget");
});

test("history concurrent callers cannot burst through the request gate", async () => {
  const clock = { ms: NOW };
  const starts = [];
  const { sync } = setup(() => {
    starts.push(clock.ms);
    return fakeResponse(200, {});
  }, { now: () => clock.ms, sleep: async ms => { clock.ms += ms; } });
  await Promise.all([sync.fetchJson("/one"), sync.fetchJson("/two"), sync.fetchJson("/three")]);
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 2000);
  assert.ok(starts[2] - starts[1] >= 2000);
});

test("history request spacing survives variable storage latency", async () => {
  const clock = { ms: NOW };
  const starts = [];
  const { sync } = setup(() => { starts.push(clock.ms); return fakeResponse(200, {}); }, {
    now: () => clock.ms, sleep: async ms => { clock.ms += ms; },
  });
  await sync.load();
  const originalSet = sync.env.chrome.storage.local.set;
  let writes = 0;
  sync.env.chrome.storage.local.set = async values => {
    if (writes++ === 0) clock.ms += 250;
    return originalSet(values);
  };
  await sync.fetchJson("/one");
  await sync.fetchJson("/two");
  assert.ok(starts[1] - starts[0] >= 2000);
});

test("history captures tool multimodal images, code interpreter blocks, and content_references citations", async () => {
  const events = [];
  const { sync } = setup(
    (url) => url.includes("/conversations?")
      ? fakeResponse(200, { items: [{ id: "conv1", title: "Tool & Citations", update_time: 1700000900 }], total: 1 })
      : fakeResponse(200, {
      title: "Tool & Citations",
      update_time: 1700000900,
      current_node: "n4",
      mapping: {
        n1: {
          id: "n1",
          parent: null,
          message: {
            id: "u1",
            author: { role: "user" },
            create_time: 1700000800,
            content: { content_type: "text", parts: ["Draw a chart and cite a source"] },
          },
        },
        n2: {
          id: "n2",
          parent: "n1",
          message: {
            id: "a-code",
            author: { role: "assistant" },
            recipient: "python",
            create_time: 1700000810,
            content: { content_type: "code", language: "python", text: "print(42)" },
          },
        },
        n3: {
          id: "n3",
          parent: "n2",
          message: {
            id: "t-img",
            metadata: { attachments: [{ id: "file-chart123", name: "chart.png" }] },
            author: { role: "tool" },
            create_time: 1700000820,
            content: {
              content_type: "multimodal_text",
              parts: [{ asset_pointer: "file-service://file-chart123", mime_type: "image/png", size_bytes: 2048 }],
            },
          },
        },
        n4: {
          id: "n4",
          parent: "n3",
          message: {
            id: "a-final",
            author: { role: "assistant" },
            create_time: 1700000830,
            content: {
              content_type: "text",
              parts: ["Here is the answer \ue200cite\ue202turn0search0\ue201."],
            },
            metadata: {
              content_references: [
                {
                  matched_text: "\ue200cite\ue202turn0search0\ue201",
                  items: [{ url: "https://example.com/docs", title: "Example Docs" }],
                },
              ],
            },
          },
        },
      },
    }),
    {
      enqueue: async (batch) => {
        events.push(...batch);
        return { ok: true, queued: batch.length, duplicates: 0, rejected: 0 };
      },
    },
  );
  await sync.fullScan();
  await sync.tick();
  const res = await sync.syncNow("conv1");
  assert.equal(res.ok, true);
  const messages = events.filter((e) => e.event_type === "message_observed");
  const codeMsg = messages.find((e) => e.message_ref === "chatgpt:a-code");
  assert.ok(codeMsg, "code interpreter message should be captured");
  assert.ok(codeMsg.payload.warnings.includes("history_api_tool_code"));
  assert.ok(codeMsg.payload.text.includes("```python\nprint(42)\n```"));

  const toolMsg = messages.find((e) => e.message_ref === "chatgpt:t-img");
  assert.ok(toolMsg, "tool multimodal message should be captured");
  assert.equal(toolMsg.payload.role, "assistant");
  assert.ok(toolMsg.payload.warnings.includes("history_api_tool_output"));

  const assetRef = events.find((e) => e.event_type === "asset_referenced" && e.message_ref === "chatgpt:t-img");
  assert.ok(assetRef, "tool multimodal asset_pointer should emit asset_referenced");
  assert.equal(assetRef.payload.provider_file_id, "file-chart123");
  assert.equal(assetRef.payload.display_name, "chart.png");
  assert.equal(assetRef.payload.byte_size_hint, 2048);
  assert.equal(events.filter((e) => e.payload.provider_file_id === "file-chart123").length, 1);

  const finalMsg = messages.find((e) => e.message_ref === "chatgpt:a-final");
  assert.deepEqual(JSON.parse(JSON.stringify(finalMsg.payload.citation_sources)), {
    turn0search0: { url: "https://example.com/docs", title: "Example Docs" },
  });
});
