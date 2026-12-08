// Popup tests: status whitelist rendering with textContent only (no token, no
// innerHTML), pairing/toggle/flush message wiring, explicit error codes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVmContext,
  loadExtensionModules,
  createFakeChrome,
  flushAsync,
} from "./helpers/extension-harness.mjs";

const POPUP_MODULES = ["shared/protocol.js", "shared/time.js", "popup/popup.js"];

function element(initial = {}) {
  return {
    textContent: initial.textContent ?? "",
    value: initial.value ?? "",
    checked: initial.checked ?? false,
    disabled: false,
    hidden: initial.hidden ?? true,
    attributes: {},
    children: [],
    listeners: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    appendChild(child) {
      this.children.push(child);
    },
    replaceChildren(...children) {
      this.children = [...children];
    },
    addEventListener(type, listener) {
      (this.listeners[type] = this.listeners[type] ?? []).push(listener);
    },
    fire(type, event) {
      for (const listener of this.listeners[type] ?? []) listener(event);
    },
  };
}

const POPUP_IDS = [
  "pairing-form",
  "pair-button",
  "capture-toggle",
  "flush-button",
  "server-url",
  "pairing-code",
  "status-line",
  "metric-pending",
  "metric-pending-bytes",
  "metric-rejected",
  "auth-state",
  "last-durable",
  "last-flush",
  "queue-usage",
  "risk-banner",
  "error-area",
  "metric-content-pending",
  "adapter-state",
  "adapter-messages",
  "adapter-unsupported",
  "adapter-provisional",
  "adapter-last-observation",
  "security-retry",
  "export-diagnostics",
  "home-panel",
  "advanced-panel",
  "settings-toggle",
  "settings-close",
  "summary-title",
  "summary-detail",
  "status-dot",
  "activity",
  "activity-title",
  "activity-detail",
  "activity-counts",
  "activity-progress",
  "activity-stop",
  "task-conversations",
  "task-attachments",
  "task-events",
  "history-action",
  "history-manual",
  "history-manual-menu",
  "history-full-scan",
  "history-full-capture",
  "history-sync-result",
  "history-retry-list",
  "attachment-issues",
  "attachment-issue-summary",
  "attachment-issue-list",
  "history-state",
  "history-progress-bar",
  "history-done",
  "history-waiting",
  "history-discovered-main",
  "history-next",
  "history-rate",
  "history-429",
  "history-phase",
  "history-auto",
  "history-discovered",
  "history-progress",
  "history-budget",
  "history-last-success",
  "history-last-error",
  "history-start",
  "history-stop",
  "metric-rejected-bytes",
  "advanced-error",
];

function createPopupDocument() {
  const elements = {};
  for (const id of POPUP_IDS) elements[id] = element();
  return {
    elements,
    getElementById(id) {
      return elements[id] ?? null;
    },
    createElement(tagName) {
      const created = element({ hidden: false });
      created.tagName = tagName;
      return created;
    },
    addEventListener() {
      // DOMContentLoaded wiring is exercised through startPopup in real pages.
    },
    readyState: "complete",
  };
}

function statusFixture(overrides = {}) {
  return {
    paired: true,
    server_url: "http://127.0.0.1:8765",
    client_name: "popup-test",
    account_scope: "local-profile-1",
    capture_enabled: true,
    pending: 3,
    pending_bytes: 2048,
    rejected: 1,
    capture_at_risk: false,
    paused: false,
    last_durable_at: "2023-11-14T22:13:20.000Z",
    last_error_code: null,
    last_flush_at: "2023-11-14T22:14:20.000Z",
    auth_state: "paired",
    queue_limit: 2000,
    queue_used_ratio: 0.25,
    ...overrides,
  };
}

function historyFixture(overrides = {}) {
  return {
    enabled: true,
    phase: "capture",
    paused_reason: null,
    discovered: 41,
    queued: 22,
    done: 19,
    assets_queued: 0,
    session_captures: 2,
    session_limit: 10,
    used_today: 12,
    last_success_at: "2026-10-22T01:00:00.000Z",
    last_error: null,
    next_check_at: null,
    next_discovery_at: null,
    rate_limited_until: null,
    resume_at: null,
    full_scan_pending: false,
    consecutive_429: 0,
    total_429: 0,
    last_429_at: null,
    last_429_endpoint: null,
    last_retry_after: null,
    ...overrides,
  };
}

async function setup(options = {}) {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, POPUP_MODULES);
  const fakes = createFakeChrome();
  if (options.activeTabUrl !== undefined) {
    fakes.chrome.tabs = {
      query: async () => [{ id: 1, url: options.activeTabUrl }],
    };
  }
  const document = createPopupDocument();
  const sent = [];
  fakes.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    sent.push(message);
    const response = options.handler ? options.handler(message) : undefined;
    if (response !== undefined) {
      sendResponse(response);
      return true;
    }
    if (message.type === "cca.status") {
      sendResponse({ ok: true, status: statusFixture(options.status) });
      return true;
    }
    if (message.type === "cca.history.status") {
      sendResponse({ ok: true, status: historyFixture(options.history) });
      return true;
    }
    if (message.type === "cca.history.sync") {
      sendResponse({
        ok: true,
        conversationId: message.conversationId,
        title: "Synthetic chat",
        queued: true,
      });
      return true;
    }
    if (message.type === "cca.pair") {
      sendResponse({ ok: true, paired: true, account_scope: "local-profile-1" });
      return true;
    }
    if (message.type === "cca.set_capture") {
      sendResponse({ ok: true, capture_enabled: message.enabled });
      return true;
    }
    if (message.type === "cca.flush") {
      sendResponse({ ok: true, flush: { durable: 3, retryable: 0, error_code: null } });
      return true;
    }
    sendResponse({ ok: false, error_code: "unknown_message_type" });
    return true;
  });
  const popup = new CCA.Popup({ document, chrome: fakes.chrome });
  popup.init();
  await flushAsync();
  await flushAsync();
  return { CCA, popup, document, fakes, sent };
}

function allText(document) {
  return Object.values(document.elements)
    .map((el) => el.textContent)
    .join("\n");
}

test("popup: renders whitelisted status fields with textContent only", async () => {
  const { document } = await setup();
  assert.match(document.elements["status-line"].textContent, /Paired/);
  assert.equal(document.elements["metric-pending"].textContent, "3");
  assert.equal(document.elements["metric-pending-bytes"].textContent, "2.0 KiB");
  assert.equal(document.elements["metric-rejected"].textContent, "1");
  assert.equal(document.elements["auth-state"].textContent, "paired");
  assert.equal(document.elements["last-durable"].textContent, "2023-11-14T22:13:20.000Z");
  assert.equal(document.elements["last-flush"].textContent, "2023-11-14T22:14:20.000Z");
  assert.match(document.elements["queue-usage"].textContent, /25%/);
  assert.equal(document.elements["capture-toggle"].checked, true);
  assert.equal(document.elements["server-url"].value, "http://127.0.0.1:8765");
  assert.equal(document.elements["error-area"].hidden, true);
  assert.equal(document.elements["risk-banner"].hidden, true);
});

test("popup: never renders token or conversation content from extra status fields", async () => {
  const status = statusFixture({
    token: "SECRET-TOKEN-123",
    token_id: "t-1",
    last_content: "synthetic private text",
  });
  const { document } = await setup({ status });
  const text = allText(document);
  assert.equal(text.includes("SECRET-TOKEN-123"), false);
  assert.equal(text.includes("synthetic private text"), false);
});

test("popup: rejected quarantine is shown as NOT archived", async () => {
  const { document } = await setup({
    status: statusFixture({
      pending: 0,
      rejected: 2,
      needs_attention: true,
      risk_reasons: ["quarantined_not_archived"],
    }),
  });
  assert.match(document.elements["status-line"].textContent, /NOT archived/);
  assert.equal(document.elements["risk-banner"].hidden, false);
  assert.match(document.elements["risk-banner"].textContent, /not archived/i);
});

test("popup: security blocked is explicit and disables normal health messaging", async () => {
  const { document } = await setup({
    status: statusFixture({
      paired: false,
      security_state: "blocked",
      security_error_code: "storage_isolation_unavailable",
      needs_attention: true,
      risk_reasons: ["security_blocked"],
    }),
  });
  assert.match(document.elements["status-line"].textContent, /Security blocked/);
  assert.equal(document.elements["risk-banner"].hidden, false);
  assert.equal(document.elements["security-retry"].hidden, false);
});

test("popup: at-risk status shows the risk banner", async () => {
  const { document } = await setup({ status: statusFixture({ capture_at_risk: true }) });
  assert.equal(document.elements["risk-banner"].hidden, false);
  assert.match(document.elements["risk-banner"].textContent, /at risk/i);
  assert.match(document.elements["status-line"].textContent, /paused/i);
});

test("popup: pairing form posts cca.pair and clears the one-time code", async () => {
  const { document, sent, popup } = await setup();
  document.elements["server-url"].value = "http://127.0.0.1:8765";
  document.elements["pairing-code"].value = "ABCD-EFGH";
  await popup.pair();
  const pairMessage = sent.find((message) => message.type === "cca.pair");
  assert.equal(pairMessage.server_url, "http://127.0.0.1:8765");
  assert.equal(pairMessage.pairing_code, "ABCD-EFGH");
  assert.equal(document.elements["pairing-code"].value, "");
  assert.equal(document.elements["error-area"].hidden, true);
});

test("popup: pairing error shows the explicit error code", async () => {
  const { document, popup } = await setup({
    handler: (message) =>
      message.type === "cca.pair" ? { ok: false, error_code: "pairing_code_used" } : undefined,
  });
  document.elements["server-url"].value = "http://127.0.0.1:8765";
  document.elements["pairing-code"].value = "USED-CODE";
  await popup.pair();
  assert.equal(document.elements["error-area"].hidden, false);
  assert.match(document.elements["error-area"].textContent, /pairing_code_used/);
  assert.match(document.elements["error-area"].textContent, /already used/);
});

test("popup: diagnostic report excludes token, content and full URLs", async () => {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, POPUP_MODULES);
  const report = CCA.buildDiagnosticReport(
    statusFixture({
      token: "SECRET-TOKEN-123",
      last_content: "synthetic private text",
      adapter: {
        id: "chatgpt_dom",
        version: "m2.0.0",
        state: "partially_supported",
        recognized_page: true,
        message_count: 3,
        unsupported_count: 1,
        provisional_count: 1,
        last_observation_at: "2026-10-20T00:00:00.000Z",
        error_count: 0,
        last_error_code: null,
        completeness: "visible_dom_only",
        identity_state: "ambiguous",
        identity_alias_emitted: 2,
        identity_alias_rejected: 1,
        identity_unresolved_scans: 3,
      },
    }),
  );
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("SECRET-TOKEN-123"), false);
  assert.equal(serialized.includes("synthetic private text"), false);
  assert.equal(serialized.includes("https://chatgpt.com/c/"), false);
  assert.equal(report.adapter.id, "chatgpt_dom");
  assert.equal(report.adapter.completeness, "visible_dom_only");
  assert.equal(report.adapter.identity_state, "ambiguous");
  assert.equal(report.adapter.identity_alias_emitted, 2);
  assert.equal(report.adapter.identity_unresolved_scans, 3);
  assert.equal(report.queue.security_state, "ok");
});

test("popup: capture toggle posts cca.set_capture", async () => {
  const { document, sent, popup } = await setup();
  document.elements["capture-toggle"].checked = false;
  await popup.setCapture(false);
  const toggleMessage = sent.find((message) => message.type === "cca.set_capture");
  assert.equal(toggleMessage.enabled, false);
});

test("popup: flush surfaces retryable pending counts", async () => {
  const { document, popup } = await setup({
    handler: (message) =>
      message.type === "cca.flush"
        ? { ok: true, flush: { durable: 2, retryable: 2, error_code: "retryable_error" } }
        : undefined,
  });
  await popup.flush();
  assert.equal(document.elements["error-area"].hidden, false);
  assert.match(document.elements["error-area"].textContent, /retryable_error/);
  assert.match(document.elements["error-area"].textContent, /2 pending/);
});

test("popup: status action_required is presented as re-pair guidance", async () => {
  const { document } = await setup({
    status: statusFixture({ auth_state: "action_required", last_error_code: "action_required", paused: true }),
  });
  assert.equal(document.elements["error-area"].hidden, false);
  assert.match(document.elements["error-area"].textContent, /Re-pair/);
});

test("popup: home shows discovered progress, not an account-wide percentage claim", async () => {
  const { document } = await setup();
  assert.equal(document.elements["home-panel"].hidden, false);
  assert.equal(document.elements["advanced-panel"].hidden, true);
  assert.equal(document.elements["history-state"].textContent, "Backfilling");
  assert.equal(document.elements["history-done"].textContent, "19");
  assert.equal(document.elements["history-waiting"].textContent, "22");
  assert.equal(document.elements["history-action"].textContent, "Pause");
  assert.equal(document.elements["history-action"].disabled, false);
});

test("popup: quarantine takes priority and points to an actionable details panel", async () => {
  const { document } = await setup({
    status: statusFixture({
      pending: 0,
      rejected: 2,
      needs_attention: true,
      risk_reasons: ["quarantined_not_archived"],
    }),
  });
  assert.match(document.elements["summary-title"].textContent, /not archived/i);
  assert.equal(document.elements["risk-banner"].hidden, false);
  assert.match(document.elements["risk-banner"].textContent, /not archived/i);
  assert.match(document.elements["summary-detail"].textContent, /quarantined/i);
});

test("popup: rate limit is a waiting state with a usable Pause action", async () => {
  const { document } = await setup({
    status: statusFixture({ rejected: 0, needs_attention: false }),
    history: historyFixture({
      enabled: true,
      phase: "paused",
      paused_reason: "rate_limited",
      rate_limited_until: "2026-10-22T02:30:00.000Z",
      resume_at: "2026-10-22T02:30:00.000Z",
    }),
  });
  assert.match(document.elements["summary-title"].textContent, /Rate limited/i);
  assert.match(document.elements["history-state"].textContent, /rate limit/i);
  assert.equal(document.elements["history-rate"].hidden, false);
  assert.match(document.elements["history-rate"].textContent, /retry/i);
  assert.equal(document.elements["history-action"].textContent, "Pause");
  assert.equal(document.elements["history-action"].disabled, false);
});

test("popup: paired DOM-only capture offers to enable history", async () => {
  const { document } = await setup({
    status: statusFixture({ rejected: 0, needs_attention: false }),
    history: historyFixture({ enabled: false, phase: "idle", paused_reason: null }),
  });
  assert.equal(document.elements["history-state"].textContent, "Off");
  assert.equal(document.elements["history-action"].textContent, "Enable history sync");
});

test("popup: history paused by user shows Resume and remains independently controllable", async () => {
  const { document } = await setup({
    status: statusFixture({ rejected: 0, needs_attention: false }),
    history: historyFixture({ enabled: false, phase: "paused", paused_reason: "user" }),
  });
  assert.match(document.elements["summary-title"].textContent, /paused/i);
  assert.equal(document.elements["history-action"].textContent, "Resume");
  assert.equal(document.elements["capture-toggle"].checked, true);
});

test("popup: status query failure replaces stale data with an unavailable state", async () => {
  const { document } = await setup({
    handler: (message) =>
      message.type === "cca.status" ? { ok: false, error_code: "background_unavailable" } : undefined,
  });
  assert.match(document.elements["summary-title"].textContent, /unavailable/i);
  assert.match(document.elements["history-state"].textContent, /unavailable/i);
  assert.equal(document.elements["history-action"].disabled, true);
  assert.match(document.elements["error-area"].textContent, /Background worker is unavailable/);
});

test("popup: unpaired state automatically opens settings/pairing", async () => {
  const { document } = await setup({
    status: statusFixture({ paired: false, auth_state: "unpaired" }),
    history: historyFixture({ enabled: false, phase: "paused", paused_reason: "user" }),
  });
  assert.equal(document.elements["advanced-panel"].hidden, false);
  assert.equal(document.elements["home-panel"].hidden, true);
  assert.match(document.elements["summary-title"].textContent, /not paired/i);
});

test("popup: Full scan is its own action, separate from Start", async () => {
  const { document, sent } = await setup({
    handler: (message) => {
      if (message.type === "cca.history.full_scan") {
        return { ok: true, status: historyFixture({ phase: "discover", full_scan_pending: true }) };
      }
      return undefined;
    },
  });
  assert.equal(document.elements["history-full-scan"].disabled, false);
  document.elements["history-full-scan"].fire("click");
  await flushAsync();
  await flushAsync();
  assert.ok(sent.some((message) => message.type === "cca.history.full_scan"));
});

test("popup: Manual dropdown offers Full scan and the single-thread fallback", async () => {
  const { document, sent } = await setup({
    activeTabUrl: `https://chatgpt.com/c/${CONVERSATION_ID}`,
  });
  const manual = document.elements["history-manual"];
  const menu = document.elements["history-manual-menu"];
  assert.equal(menu.hidden, true);
  assert.equal(manual.attributes["aria-expanded"], "false");

  manual.fire("click");
  assert.equal(menu.hidden, false);
  assert.equal(manual.attributes["aria-expanded"], "true");

  document.elements["history-full-capture"].fire("click");
  await settle();
  assert.equal(menu.hidden, true);
  assert.equal(manual.attributes["aria-expanded"], "false");
  assert.deepEqual(
    sent.find((message) => message.type === "cca.history.full_capture"),
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID, background: true },
  );

  manual.fire("click");
  assert.equal(menu.hidden, false);
  document.elements["history-full-scan"].fire("click");
  await settle();
  assert.equal(menu.hidden, true);
  assert.ok(sent.some((message) => message.type === "cca.history.full_scan"));
});

test("popup: 429 diagnostics show consecutive attempts and disable manual actions", async () => {
  const until = new Date(Date.now() + 5 * 60_000).toISOString();
  const { document } = await setup({
    history: historyFixture({
      enabled: false,
      phase: "paused",
      paused_reason: "rate_limited",
      rate_limited_until: until,
      consecutive_429: 3,
      total_429: 5,
      last_429_endpoint: "list",
      last_429_at: new Date(Date.now() - 60_000).toISOString(),
      last_retry_after: "1800",
    }),
  });
  assert.match(document.elements["history-429"].textContent, /consecutive 3, total 5/);
  assert.match(document.elements["history-429"].textContent, /list/);
  assert.equal(document.elements["history-full-scan"].disabled, true);
  assert.match(document.elements["history-rate"].textContent, /attempt 3/i);
});

const CONVERSATION_ID = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_CONVERSATION_ID = "223e4567-e89b-42d3-a456-426614174000";

async function settle() {
  for (let index = 0; index < 4; index += 1) await flushAsync();
}

test("popup: the single-thread fallback resolves project conversation URLs", async () => {
  const { document, sent } = await setup({
    activeTabUrl: `https://chatgpt.com/g/g-p-600000000000000000000000/c/${CONVERSATION_ID}`,
  });
  document.elements["history-full-capture"].fire("click");
  await settle();
  const capture = sent.find((message) => message.type === "cca.history.full_capture");
  assert.equal(capture?.conversationId, CONVERSATION_ID);
});

test("popup: full thread capture is disabled without an open conversation", async () => {
  const { document } = await setup();
  assert.equal(document.elements["history-full-capture"].disabled, true);
});

test("popup: full thread capture stays available when history status is unavailable", async () => {
  const { document } = await setup({
    activeTabUrl: `https://chatgpt.com/c/${CONVERSATION_ID}`,
    handler: (message) =>
      message.type === "cca.history.status"
        ? { ok: false, error_code: "history_unavailable" }
        : undefined,
  });
  assert.equal(document.elements["history-full-capture"].disabled, false);
});

test("popup: Capture full thread starts a background task without a duplicate status line", async () => {
  const { document, sent } = await setup({
    activeTabUrl: `https://chatgpt.com/c/${CONVERSATION_ID}`,
    handler: (message) =>
      message.type === "cca.history.full_capture"
        ? {
            ok: true,
            conversationId: message.conversationId,
            started: true,
          }
        : undefined,
  });
  const menu = document.elements["history-manual-menu"];
  document.elements["history-manual"].fire("click");
  assert.equal(menu.hidden, false);
  document.elements["history-full-capture"].fire("click");
  await settle();
  assert.equal(menu.hidden, true);
  assert.deepEqual(
    sent.find((message) => message.type === "cca.history.full_capture"),
    { type: "cca.history.full_capture", conversationId: CONVERSATION_ID, background: true },
  );
  assert.equal(document.elements["history-sync-result"].hidden, true);
});

test("popup: a reopened panel shows the active capture and its pending task counts", async () => {
  const { document } = await setup({
    activeTabUrl: `https://chatgpt.com/c/${CONVERSATION_ID}`,
    status: { rejected: 0, pending: 3, content_pending_events: 2 },
    history: {
      assets_queued: 4,
      full_capture: { phase: "scrolling", title: "Synthetic chat", windows: 7, percent: 38,
        messages: 5, images: 3, savedImages: 2 },
    },
  });
  const elements = document.elements;
  assert.equal(elements["summary-title"].textContent, "Capture in progress");
  assert.match(elements["activity-detail"].textContent, /Synthetic chat.*avoid scrolling/);
  assert.equal(elements["activity-progress"].attributes.value, "38");
  assert.match(elements["activity-counts"].textContent, /2\/3 inline images saved/);
  assert.equal(elements["activity-stop"].hidden, false);
  assert.equal(elements["history-full-capture"].disabled, true);
  assert.deepEqual(["task-conversations", "task-attachments", "task-events"].map((id) =>
    elements[id].textContent), ["22", "4", "5"]);
});

test("popup: an idle catalog with a deferred page shows its retry time", async () => {
  const retry = new Date(Date.now() + 25 * 60_000).toISOString();
  const { document } = await setup({
    status: { rejected: 0, pending: 0 },
    history: { phase: "idle", queued: 0, pages_queued: 1, next_retry_at: retry, capture_retry_at: retry,
      next_check_at: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
      full_capture: { automatic: true, phase: "failed", windows: 0, reason: "top_not_reached", title: "Long chat" } },
  });
  const elements = document.elements;
  assert.equal(elements["summary-title"].textContent, "Retry scheduled");
  assert.equal(elements["history-state"].textContent, "Waiting to retry");
  assert.equal(elements["history-next"].textContent, "Next retry in 25 min");
  assert.equal(elements["history-waiting"].textContent, "1");
  assert.match(elements["activity-detail"].textContent, /Long chat.*first message/);
  assert.equal(elements["activity-counts"].hidden, true);
});

test("popup: full thread capture explains a not-indexed conversation", async () => {
  const { document } = await setup({
    activeTabUrl: `https://chatgpt.com/c/${CONVERSATION_ID}`,
    handler: (message) =>
      message.type === "cca.history.full_capture"
        ? { ok: false, conversationId: message.conversationId, reason: "not_indexed" }
        : undefined,
  });
  document.elements["history-full-capture"].fire("click");
  await settle();
  assert.equal(
    document.elements["history-sync-result"].textContent,
    "Conversation not indexed yet.",
  );
});

test("popup: full thread capture reports a failed capture", async () => {
  const { document } = await setup({
    activeTabUrl: `https://chatgpt.com/c/${CONVERSATION_ID}`,
    handler: (message) =>
      message.type === "cca.history.full_capture"
        ? { ok: false, conversationId: message.conversationId, reason: "execute_failed" }
        : undefined,
  });
  document.elements["history-full-capture"].fire("click");
  await settle();
  assert.equal(
    document.elements["history-sync-result"].textContent,
    "Full thread capture failed (execute_failed).",
  );
});

test("popup: startPopup polls status so a paused sign-in banner clears once history resumes", async () => {
  const ticks = [];
  const context = createVmContext({
    setInterval: (handler, timeout) => {
      ticks.push({ handler, timeout });
      return ticks.length;
    },
  });
  const CCA = loadExtensionModules(context, POPUP_MODULES);
  const fakes = createFakeChrome();
  let historyState = { paused_reason: "auth_required", last_error: "auth_required" };
  fakes.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "cca.status") {
      sendResponse({ ok: true, status: statusFixture({ rejected: 0 }) });
      return true;
    }
    if (message.type === "cca.history.status") {
      sendResponse({ ok: true, status: historyFixture(historyState) });
      return true;
    }
    sendResponse({ ok: false, error_code: "unknown_message_type" });
    return true;
  });
  const document = createPopupDocument();
  CCA.startPopup({ document, chrome: fakes.chrome });
  await settle();
  assert.equal(CCA.POPUP_REFRESH_MS, 3000);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].timeout, CCA.POPUP_REFRESH_MS);
  assert.equal(document.elements["risk-banner"].hidden, false);
  assert.match(document.elements["risk-banner"].textContent, /Sign-in needed/);
  historyState = { paused_reason: null, last_error: null };
  ticks[0].handler();
  await settle();
  assert.equal(document.elements["risk-banner"].hidden, true);
  assert.equal(document.elements["risk-banner"].textContent, "");
});

test("popup: failed conversations render a retry list that requeues that conversation", async () => {
  const { document, sent } = await setup({
    history: historyFixture({
      failedItems: [
        {
          id: CONVERSATION_ID,
          title: "Broken chat",
          lastError: "capture_failed",
          attempts: 2,
          updateTime: "2026-10-21T00:00:00.000Z",
        },
        { id: OTHER_CONVERSATION_ID, title: null, lastError: null, attempts: 0, updateTime: null },
      ],
    }),
  });
  const list = document.elements["history-retry-list"];
  assert.equal(list.hidden, false);
  assert.equal(list.children.length, 2);
  const first = list.children[0];
  assert.equal(first.attributes.class, "retry-item");
  const label = first.children[0];
  assert.match(label.textContent, /Broken chat/);
  assert.match(label.textContent, /capture_failed/);
  assert.match(label.textContent, /2 attempts/);
  assert.equal(first.children[1].textContent, "Sync");
  first.children[1].fire("click");
  await settle();
  const sync = sent.find((message) => message.type === "cca.history.sync");
  assert.equal(sync?.conversationId, CONVERSATION_ID);
});

test("popup: attachment issues appear only in the settings list with their download reason", async () => {
  const { document } = await setup({ history: {
    assetIssues: [
      { displayName: "denied.zip", status: "failed", lastError: "file_access_denied", attempts: 1 },
      { displayName: "retry.png", status: "queued", lastError: "download_link_http_403", attempts: 2 },
    ],
  } });
  const elements = document.elements;
  assert.equal(elements["history-retry-list"].hidden, true);
  assert.equal(elements["attachment-issues"].hidden, false);
  assert.equal(elements["attachment-issue-summary"].textContent, "Attachment issues (2)");
  const rows = elements["attachment-issue-list"].children;
  assert.equal(rows[0].children[0].textContent, "denied.zip");
  assert.match(rows[0].children[1].textContent, /denied access.*HTTP 403/);
  assert.match(rows[1].children[1].textContent, /Download link returned HTTP 403.*Retry queued/);
});
