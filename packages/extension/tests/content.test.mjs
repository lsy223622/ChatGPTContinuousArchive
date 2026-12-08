// Content-script capture tests: adapter/extractor/observer against the fake
// synthetic DOM from docs/11-M1-CONTRACT.md §5. Deterministic: no wall clock,
// no browser, debounce advanced by a fake timer.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVmContext,
  loadExtensionModules,
  createFakeDocument,
  createContentEnv,
  createFakeChrome,
  flushAsync,
  CONTENT_MODULES,
} from "./helpers/extension-harness.mjs";

function createHarness(options = {}) {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, CONTENT_MODULES);
  const doc = createFakeDocument(options.doc ?? {});
  const ctl = createContentEnv(doc, options.env ?? {});
  const engine = new CCA.CaptureEngine(ctl.env);
  return { context, CCA, doc, ctl, engine, env: ctl.env, timers: ctl.timers };
}

function defaultMessages() {
  return [
    { id: "synthetic-m1", role: "user", text: "synthetic question", parentId: "", streamState: "complete" },
    {
      id: "synthetic-m2",
      role: "assistant",
      text: "synthetic answer",
      parentId: "synthetic-m1",
      streamState: "complete",
    },
  ];
}

test("content: first scan emits conversation_observed first, then message_observed", async () => {
  const { doc, ctl, engine } = createHarness();
  doc.model.messages = [];
  doc.addMessage({ id: "synthetic-m1", role: "user", text: "synthetic question", parentId: "" });
  doc.addMessage({
    id: "synthetic-m2",
    role: "assistant",
    text: "synthetic answer",
    parentId: "synthetic-m1",
    streamState: "streaming",
  });
  await engine.start();
  assert.equal(ctl.eventMessages().length, 1);
  const events = ctl.allEvents();
  assert.equal(events.length, 3);
  assert.equal(events[0].event_type, "conversation_observed");
  assert.equal(events[0].message_ref, null);
  const conversation = events[0].payload;
  assert.equal(conversation.conversation_key, "conv-synthetic-1");
  assert.equal(conversation.stable, true);
  assert.equal(conversation.title, "Synthetic conversation");
  assert.equal(conversation.completeness, "visible_dom_only");
  assert.deepEqual(Array.from(conversation.visible_message_refs), ["synthetic-m1", "synthetic-m2"]);
  assert.deepEqual(Array.from(conversation.disappeared_message_refs), []);
  assert.deepEqual(Array.from(conversation.aliases), []);

  const [user, assistant] = [events[1], events[2]];
  assert.equal(user.event_type, "message_observed");
  assert.equal(user.message_ref, "synthetic-m1");
  assert.equal(user.payload.role, "user");
  assert.equal(user.payload.text, "synthetic question");
  assert.equal(user.payload.parent_key, null);
  assert.equal(user.payload.sequence, 1);
  assert.equal(user.payload.completeness, "visible_dom_only");
  assert.equal(assistant.message_ref, "synthetic-m2");
  assert.equal(assistant.payload.parent_key, "synthetic-m1");
  assert.equal(assistant.payload.stream_state, "streaming");
  assert.equal(assistant.payload.content_kind, "text");

  // Envelope + provenance contract §1.
  for (const event of events) {
    assert.equal(event.schema_version, 1);
    assert.match(event.event_id, /^[A-Za-z0-9_-]{8,128}$/);
    assert.equal(event.event_id.length, 26);
    assert.equal(event.source, "synthetic_dom");
    assert.equal(event.account_scope, "local-profile-1");
    assert.equal(event.observed_at, "2023-11-14T22:13:20.000Z");
    assert.equal(event.source_revision, null);
    assert.equal(event.provenance.page_path, "/c/conv-synthetic-1");
    assert.equal(event.provenance.capture_method, "dom");
    assert.equal(event.provenance.adapter_id, "synthetic_dom_v1");
    assert.equal(event.provenance.extractor_version, "0.1.0");
    assert.equal(event.provenance.selector_confidence, 0.9);
    assert.equal(event.provenance.tab_session_id, "tab-test-1");
    assert.equal(event.provenance.page_visible, true);
    assert.equal(event.provenance.observed_client_at, event.observed_at);
  }
  assert.equal(engine.getStatus().conversation_ref, "conv-synthetic-1");
  assert.deepEqual(Array.from(engine.getStatus().visible_message_refs), ["synthetic-m1", "synthetic-m2"]);
});

test("content: live stream keeps full-text versions with increasing sequence (5 updates)", async () => {
  const { doc, ctl, engine } = createHarness({ doc: { messages: [] } });
  doc.addMessage({ id: "synthetic-m1", role: "assistant", text: "", parentId: "", streamState: "streaming" });
  await engine.start();
  const texts = [];
  for (let index = 1; index <= 5; index++) {
    doc.setText("synthetic-m1", `synthetic partial ${index}`);
    await ctl.timers.advanceAsync(600);
  }
  doc.setStreamState("synthetic-m1", "complete");
  await ctl.timers.advanceAsync(600);

  const events = ctl.allEvents();
  const messageEvents = events.filter(
    (event) => event.event_type === "message_observed" && event.message_ref === "synthetic-m1",
  );
  assert.equal(messageEvents.length, 7, "initial empty snapshot + 5 updates + settle");
  assert.deepEqual(
    Array.from(messageEvents.map((event) => event.payload.sequence)),
    [1, 2, 3, 4, 5, 6, 7],
  );
  for (const event of messageEvents) {
    texts.push(event.payload.text);
    assert.equal(event.payload.role, "assistant");
    assert.equal(event.payload.completeness, "visible_dom_only");
  }
  assert.equal(texts[0], "");
  assert.equal(texts[5], "synthetic partial 5");
  assert.equal(texts[6], "synthetic partial 5");
  assert.equal(messageEvents[5].payload.stream_state, "streaming");
  assert.equal(messageEvents[6].payload.stream_state, "settled", "stream_state complete maps to settled");
  assert.equal(
    events.filter((event) => event.event_type === "conversation_observed").length,
    1,
    "streaming text updates do not change the visible ref set",
  );
  // Full snapshot per event: later text must not be a concatenation of earlier text.
  assert.equal(messageEvents[4].payload.text, "synthetic partial 4");
  assert.equal(messageEvents[6].payload.text.includes("synthetic partial 4"), false);
});

test("content: edit + regenerate keeps versions and branch parent edges, records disappearance", async () => {
  const { doc, ctl, engine } = createHarness({ doc: { messages: defaultMessages() } });
  await engine.start();
  assert.equal(ctl.eventMessages().length, 1);
  const initialAssistant = ctl.allEvents().find((event) => event.message_ref === "synthetic-m2");
  assert.equal(initialAssistant.payload.text, "synthetic answer");

  doc.setText("synthetic-m1", "synthetic question edited");
  doc.removeMessage("synthetic-m2");
  doc.addMessage({
    id: "synthetic-m2b",
    role: "assistant",
    text: "synthetic answer regenerated",
    parentId: "synthetic-m1",
    streamState: "complete",
  });
  await ctl.timers.advanceAsync(600);

  const events = ctl.allEvents();
  const userVersions = events
    .filter((event) => event.event_type === "message_observed" && event.message_ref === "synthetic-m1")
    .map((event) => event.payload.text);
  assert.deepEqual(Array.from(userVersions), ["synthetic question", "synthetic question edited"]);

  const regenerated = events.find(
    (event) => event.event_type === "message_observed" && event.message_ref === "synthetic-m2b",
  );
  assert.equal(regenerated.payload.parent_key, "synthetic-m1");
  assert.equal(regenerated.payload.text, "synthetic answer regenerated");

  const conversations = events.filter((event) => event.event_type === "conversation_observed");
  const latestConversation = conversations.at(-1);
  assert.deepEqual(Array.from(latestConversation.payload.disappeared_message_refs), ["synthetic-m2"]);
  assert.deepEqual(Array.from(latestConversation.payload.visible_message_refs), ["synthetic-m1", "synthetic-m2b"]);
  assert.ok(latestConversation.payload.warnings.includes("virtualized_list_possible"));

  // No delete event type exists: old data is retained, only disappearance noted.
  const eventTypes = new Set(Array.from(events.map((event) => event.event_type)));
  for (const type of eventTypes) {
    assert.ok(
      ["conversation_observed", "message_observed", "asset_referenced"].includes(type),
      `unexpected event type: ${type}`,
    );
    assert.equal(type.includes("delete"), false);
  }
  // The earlier assistant version remains in already-sent events.
  assert.equal(
    events.some((event) => event.message_ref === "synthetic-m2" && event.payload.text === "synthetic answer"),
    true,
  );
});

test("content: provisional conversation id becomes a stable alias without merging others", async () => {
  const { doc, ctl, engine } = createHarness({
    doc: {
      conversationId: "tmp-9f3a",
      stable: false,
      title: "Provisional conversation",
      path: "/c/tmp-9f3a",
      messages: defaultMessages(),
    },
  });
  await engine.start();
  let conversations = ctl.allEvents().filter((event) => event.event_type === "conversation_observed");
  assert.equal(conversations[0].payload.stable, false);
  assert.equal(conversations[0].payload.conversation_key, "tmp-9f3a");

  const messageEventsBefore = ctl.allEvents().filter((event) => event.event_type === "message_observed").length;
  doc.setConversation({ id: "conv-synthetic-1", stable: true, title: "Provisional conversation", path: "/c/conv-synthetic-1" });
  await ctl.timers.advanceAsync(600);

  const events = ctl.allEvents();
  conversations = events.filter((event) => event.event_type === "conversation_observed");
  const promoted = conversations.at(-1);
  assert.equal(promoted.payload.conversation_key, "conv-synthetic-1");
  assert.equal(promoted.payload.stable, true);
  assert.deepEqual(Array.from(promoted.payload.aliases), ["tmp-9f3a"]);
  assert.deepEqual(Array.from(promoted.payload.disappeared_message_refs), []);
  assert.equal(
    events.filter((event) => event.event_type === "message_observed").length,
    messageEventsBefore,
    "message fingerprints migrate to the stable key instead of duplicating",
  );

  // A genuinely different conversation must not be merged into the alias chain.
  doc.setConversation({ id: "conv-other-7", stable: true, title: "Other conversation", path: "/c/conv-other-7" });
  doc.removeMessage("synthetic-m1");
  doc.removeMessage("synthetic-m2");
  doc.addMessage({ id: "other-m1", role: "user", text: "other synthetic question", parentId: "" });
  await ctl.timers.advanceAsync(600);
  const all = ctl.allEvents();
  const other = all.filter(
    (event) => event.event_type === "conversation_observed" && event.conversation_ref === "conv-other-7",
  ).at(-1);
  assert.deepEqual(Array.from(other.payload.aliases), [], "unrelated conversation is never aliased");
  assert.deepEqual(Array.from(other.payload.disappeared_message_refs), []);
  assert.equal(other.payload.visible_message_refs.length, 1);
});

test("content: two tabs with identical text stay two separate conversations", async () => {
  const first = createHarness({
    doc: {
      conversationId: "conv-tab-a",
      path: "/c/conv-tab-a",
      messages: [{ id: "synthetic-shared", role: "assistant", text: "identical synthetic text", parentId: "" }],
    },
    env: { tabSessionId: "tab-a" },
  });
  const second = createHarness({
    doc: {
      conversationId: "conv-tab-b",
      path: "/c/conv-tab-b",
      messages: [{ id: "synthetic-shared", role: "assistant", text: "identical synthetic text", parentId: "" }],
    },
    env: { tabSessionId: "tab-b" },
  });
  await first.engine.start();
  await second.engine.start();
  const firstEvents = first.ctl.allEvents();
  const secondEvents = second.ctl.allEvents();
  assert.equal(firstEvents[0].conversation_ref, "conv-tab-a");
  assert.equal(secondEvents[0].conversation_ref, "conv-tab-b");
  assert.equal(firstEvents[0].provenance.tab_session_id, "tab-a");
  assert.equal(secondEvents[0].provenance.tab_session_id, "tab-b");
  const firstMessage = firstEvents.find((event) => event.event_type === "message_observed");
  const secondMessage = secondEvents.find((event) => event.event_type === "message_observed");
  assert.equal(firstMessage.payload.text, secondMessage.payload.text);
  assert.equal(firstMessage.conversation_ref === secondMessage.conversation_ref, false);
  assert.equal(first.ctl.sentMessages.length > 0 && second.ctl.sentMessages.length > 0, true);
});

test("content: asset references are referenced_only, never verified", async () => {
  const { doc, ctl, engine } = createHarness({
    doc: {
      messages: [
        {
          id: "synthetic-m1",
          role: "assistant",
          text: "see attachment",
          parentId: "",
          assets: [{ assetId: "synthetic-asset-1", filename: "synthetic-notes.txt", mime: "text/plain", size: 42 }],
        },
      ],
    },
  });
  await engine.start();
  const assetEvents = ctl.allEvents().filter((event) => event.event_type === "asset_referenced");
  assert.equal(assetEvents.length, 1);
  const asset = assetEvents[0];
  assert.equal(asset.message_ref, "synthetic-m1");
  assert.equal(asset.payload.asset_key, "synthetic-asset-1");
  assert.equal(asset.payload.message_key, "synthetic-m1");
  assert.equal(asset.payload.display_name, "synthetic-notes.txt");
  assert.equal(asset.payload.mime_hint, "text/plain");
  assert.equal(asset.payload.byte_size_hint, 42);
  assert.equal(asset.payload.status, "referenced_only");
  assert.equal(asset.payload.origin_kind, "dom_reference");
  assert.equal(asset.payload.completeness, "visible_dom_only");
  const json = JSON.stringify(ctl.sentMessages);
  assert.equal(json.includes("verified_blob"), false);
  assert.equal(json.includes("verified_at"), false);

  // Attaching another reference later emits only the new asset event.
  doc.attach("synthetic-m1", { assetId: "synthetic-asset-2", filename: "synthetic-image.png", mime: "image/png", size: 7 });
  await ctl.timers.advanceAsync(600);
  const laterAssets = ctl.allEvents().filter((event) => event.event_type === "asset_referenced");
  assert.equal(laterAssets.length, 2);
  assert.equal(laterAssets[1].payload.asset_key, "synthetic-asset-2");
  assert.equal(laterAssets[1].payload.display_name, "synthetic-image.png");
});

test("content: malicious text is preserved verbatim (raw fidelity, no HTML stringification)", async () => {
  const malicious = `<img src=x onerror="alert('xss')"> & <script>alert(1)</script> "quoted" 'single'\n\ttab 🚀 </div>`;
  const { doc, ctl, engine } = createHarness({
    doc: {
      messages: [{ id: "synthetic-m1", role: "assistant", text: malicious, parentId: "" }],
    },
  });
  await engine.start();
  const message = ctl.allEvents().find((event) => event.event_type === "message_observed");
  assert.equal(message.payload.text, malicious, "DOM textContent is stored verbatim");
  const roundTrip = JSON.parse(JSON.stringify(ctl.sentMessages));
  const roundTrippedMessage = roundTrip.flatMap((sent) => sent.events).find((event) => event.event_type === "message_observed");
  assert.equal(roundTrippedMessage.payload.text, malicious);
  // The text is data, never converted to markup/entities.
  assert.equal(message.payload.text.includes("&amp;"), false);
  assert.equal(message.payload.text.includes("&lt;"), false);
});

test("content: unknown stream states and extra DOM markup degrade to unknown, not fabricated", async () => {
  const { doc, ctl, engine } = createHarness({
    doc: {
      messages: [
        { id: "synthetic-m1", role: "narrator", text: "synthetic unknown role", parentId: "", streamState: "weird-state" },
      ],
    },
  });
  await engine.start();
  const message = ctl.allEvents().find((event) => event.event_type === "message_observed");
  assert.equal(message.payload.role, "unknown");
  assert.equal(message.payload.stream_state, "unknown");
  assert.equal(message.payload.content_kind, "text");
});

test("content: duplicate message ids are collapsed with a warning", async () => {
  const { ctl, engine } = createHarness({
    doc: {
      messages: [
        { id: "synthetic-m1", role: "user", text: "first node", parentId: "" },
        { id: "synthetic-m1", role: "user", text: "duplicate node", parentId: "" },
      ],
    },
  });
  await engine.start();
  const events = ctl.allEvents();
  const conversation = events.find((event) => event.event_type === "conversation_observed");
  assert.ok(conversation.payload.warnings.includes("duplicate_message_id"));
  const messages = events.filter((event) => event.event_type === "message_observed");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].payload.text, "first node");
});

test("content: outbox_full pauses capture, reports risk, and resumes on config change", async () => {
  let full = true;
  const { doc, ctl, engine } = createHarness({
    doc: { messages: defaultMessages() },
    env: {
      sendMessage: async (message) => {
        if (message.type === "cca.events" && full) {
          return { ok: false, error_code: "outbox_full" };
        }
        if (message.type === "cca.capture.risk") return { ok: true, capture_at_risk: true };
        return { ok: true, queued: message.events ? message.events.length : 0, capture_at_risk: false };
      },
    },
  });
  await engine.start();
  assert.equal(engine.getStatus().paused, true);
  assert.equal(engine.getStatus().at_risk, true);
  assert.equal(ctl.riskMessages.length, 1);
  assert.equal(ctl.riskMessages[0].type, "cca.capture.risk");
  assert.equal(ctl.riskMessages[0].at_risk, true);
  assert.equal(ctl.riskMessages[0].error_code, "outbox_full");
  const eventMessagesWhilePaused = ctl.eventMessages().length;
  assert.equal(doc.mutationObserverCount, 0, "observer disconnected while paused");

  doc.setText("synthetic-m2", "new text while paused");
  await ctl.timers.advanceAsync(600);
  assert.equal(ctl.eventMessages().length, eventMessagesWhilePaused, "no new events while paused");

  full = false;
  ctl.setConfig({ capture_enabled: true });
  await flushAsync();
  await flushAsync();
  await ctl.timers.advanceAsync(600);
  assert.equal(engine.getStatus().paused, false);
  assert.equal(doc.mutationObserverCount, 1, "observer reconnected after resume");
  const resumedEvents = ctl.allEvents();
  const newVersion = resumedEvents
    .filter((event) => event.message_ref === "synthetic-m2")
    .at(-1);
  assert.equal(newVersion.payload.text, "new text while paused");
});

test("content: failed enqueue retries the same event ids when DOM is unchanged", async () => {
  let fail = true;
  const attempts = [];
  const { ctl, engine } = createHarness({
    doc: { messages: defaultMessages() },
    env: {
      sendMessage: async (message) => {
        if (message.type === "cca.events") {
          attempts.push(message.events.map((event) => event.event_id));
          if (fail) return { ok: false, error_code: "storage_write_failed" };
          return {
            ok: true,
            queued: message.events.length,
            duplicates: 0,
            rejected: 0,
            capture_at_risk: false,
            results: message.events.map((event) => ({
              event_id: event.event_id,
              status: "queued",
            })),
          };
        }
        return { ok: true, capture_at_risk: false };
      },
    },
  });
  await engine.start();
  assert.equal(engine.getStatus().paused, true);
  assert.equal(engine.getStatus().pending_events, 3);
  assert.equal(attempts.length, 1);
  const firstIds = attempts[0].slice();
  assert.equal(ctl.allEvents().length, 3);

  fail = false;
  ctl.setConfig({ capture_enabled: true });
  for (let i = 0; i < 6; i += 1) await flushAsync();
  assert.equal(attempts.length, 2, "the failed batch is retried");
  assert.deepEqual(attempts[1], firstIds, "retry must reuse the exact event ids");
  assert.equal(engine.getStatus().paused, false);
  assert.equal(engine.getStatus().pending_events, 0);
  assert.deepEqual(
    Array.from(engine.getStatus().visible_message_refs),
    ["synthetic-m1", "synthetic-m2"],
    "checkpoint is committed only after durable enqueue",
  );
});

test("content: partial enqueue ACK commits only the accepted events", async () => {
  let first = true;
  const attempts = [];
  const { ctl, engine } = createHarness({
    doc: { messages: defaultMessages() },
    env: {
      sendMessage: async (message) => {
        if (message.type !== "cca.events") return { ok: true, capture_at_risk: false };
        attempts.push(message.events.map((event) => event.event_id));
        if (first) {
          first = false;
          const results = message.events.map((event, index) => ({
            event_id: event.event_id,
            status: index === 1 ? "not_persisted" : "queued",
            error_code: index === 1 ? "storage_write_failed" : null,
          }));
          return { ok: true, results, capture_at_risk: false };
        }
        return {
          ok: true,
          results: message.events.map((event) => ({
            event_id: event.event_id,
            status: "queued",
          })),
          capture_at_risk: false,
        };
      },
    },
  });
  await engine.start();
  assert.equal(engine.getStatus().paused, true);
  assert.equal(engine.getStatus().pending_events, 1);
  const firstIds = attempts[0].slice();
  ctl.setConfig({ capture_enabled: true });
  for (let i = 0; i < 6; i += 1) await flushAsync();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].length, 1, "only the not-persisted event is retried");
  assert.equal(attempts[1][0], firstIds[1]);
  assert.equal(engine.getStatus().pending_events, 0);
});

test("content: pending events retry automatically with backoff", async () => {
  let fail = true;
  let eventCalls = 0;
  const { ctl, engine } = createHarness({
    doc: { messages: defaultMessages() },
    env: {
      sendMessage: async (message) => {
        if (message.type !== "cca.events") return { ok: true, capture_at_risk: false };
        eventCalls += 1;
        if (fail) return { ok: false, error_code: "storage_write_failed" };
        return {
          ok: true,
          results: message.events.map((event) => ({ event_id: event.event_id, status: "queued" })),
          capture_at_risk: false,
        };
      },
    },
  });
  await engine.start();
  assert.equal(engine.getStatus().paused, true);
  assert.equal(eventCalls, 1);
  fail = false;
  await ctl.timers.advanceAsync(2000);
  for (let i = 0; i < 6; i += 1) await flushAsync();
  assert.equal(eventCalls, 2, "the 2s retry timer fires without a config change");
  assert.equal(engine.getStatus().pending_events, 0);
  assert.equal(engine.getStatus().paused, false);
});

test("content: capture_at_risk=true response pauses capture too", async () => {
  const { ctl, engine } = createHarness({
    doc: { messages: defaultMessages() },
    env: {
      sendMessage: async (message) => {
        if (message.type === "cca.events") {
          return { ok: true, queued: message.events.length, rejected: 0, capture_at_risk: true };
        }
        return { ok: true, capture_at_risk: true };
      },
    },
  });
  await engine.start();
  assert.equal(engine.getStatus().paused, true);
  assert.equal(engine.getStatus().at_risk, true);
  assert.equal(ctl.riskMessages[0].error_code, "capture_at_risk");
});

test("content: capture_enabled=false at start stays idle until config change", async () => {
  const { ctl, engine } = createHarness({
    doc: { messages: defaultMessages() },
    env: { config: { capture_enabled: false } },
  });
  await engine.start();
  assert.equal(ctl.sentMessages.length, 0);
  assert.equal(engine.getStatus().paused, true);

  ctl.setConfig({ capture_enabled: true });
  await flushAsync();
  await flushAsync();
  assert.equal(ctl.eventMessages().length, 1);
  assert.equal(engine.getStatus().paused, false);
  assert.equal(ctl.allEvents()[0].event_type, "conversation_observed");
});

test("content: page_visible false is recorded in provenance", async () => {
  const { ctl, engine } = createHarness({
    doc: { messages: defaultMessages() },
    env: { isPageVisible: () => false },
  });
  await engine.start();
  for (const event of ctl.allEvents()) {
    assert.equal(event.provenance.page_visible, false);
  }
});

test("content: stop() disconnects the observer and stops emitting", async () => {
  const { doc, ctl, engine } = createHarness({ doc: { messages: defaultMessages() } });
  await engine.start();
  const before = ctl.sentMessages.length;
  assert.equal(doc.mutationObserverCount, 1);
  engine.stop();
  assert.equal(doc.mutationObserverCount, 0);
  doc.setText("synthetic-m2", "changed after stop");
  await ctl.timers.advanceAsync(600);
  assert.equal(ctl.sentMessages.length, before);
});

test("content: account scope change rebuilds extraction state with the new scope", async () => {
  const { ctl, engine } = createHarness({ doc: { messages: defaultMessages() } });
  await engine.start();
  assert.equal(ctl.allEvents()[0].account_scope, "local-profile-1");
  ctl.setConfig({ account_scope: "local-profile-2", capture_enabled: true });
  await flushAsync();
  await ctl.timers.advanceAsync(600);
  const events = ctl.allEvents();
  const latestConversation = events.filter((event) => event.event_type === "conversation_observed").at(-1);
  assert.equal(latestConversation.account_scope, "local-profile-2");
  assert.equal(engine.getStatus().account_scope, "local-profile-2");
});

test("content: engine scanNow() gives deterministic scans without waiting on debounce", async () => {
  const { doc, ctl, engine } = createHarness({ doc: { messages: defaultMessages() } });
  await engine.start();
  assert.equal(ctl.eventMessages().length, 1);
  doc.setText("synthetic-m1", "synthetic question v2");
  const emitted = await engine.scanNow("test");
  assert.equal(emitted, 1, "one changed message event, no conversation change");
  assert.equal(ctl.eventMessages().length, 2);
  assert.equal(ctl.allEvents().at(-1).payload.text, "synthetic question v2");
  assert.equal(ctl.timers.pendingCount(), 0, "no debounce timer left behind");
});

test("content: index boot uses the background config projection and never exposes the token", async () => {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, CONTENT_MODULES);
  const doc = createFakeDocument({ messages: defaultMessages() });
  let projected = { capture_enabled: true, account_scope: "local-profile-1" };
  const sent = [];
  const ctl = createContentEnv(doc, {
    sendMessage: async (message) => {
      sent.push(JSON.parse(JSON.stringify(message)));
      if (message.type === "cca.content.config") {
        return { ok: true, config: { ...projected } };
      }
      if (message.type === "cca.events") {
        return { ok: true, queued: message.events.length, rejected: 0, capture_at_risk: false };
      }
      return { ok: true };
    },
  });
  const fakeChrome = createFakeChrome({
    storageData: {
      "cca.config.v1": {
        schema_version: 1,
        server_url: "http://127.0.0.1:8765",
        token: "SECRET-TOKEN-MUST-NOT-LEAK",
        account_scope: "local-profile-1",
        capture_enabled: true,
      },
    },
  });
  const engine = await CCA.startContentCapture({
    document: doc.document,
    location: doc.location,
    chrome: fakeChrome.chrome,
    setTimeout: ctl.timers.setTimeout,
    clearTimeout: ctl.timers.clearTimeout,
    MutationObserver: ctl.env.MutationObserver,
    sendMessage: ctl.env.sendMessage,
    now: ctl.timers.now,
    tabSessionId: "tab-index-test",
    debounceMs: 600,
  });
  assert.notEqual(engine, null);
  assert.equal(ctl.eventMessages().length, 1);
  assert.equal(JSON.stringify(ctl.sentMessages).includes("SECRET-TOKEN-MUST-NOT-LEAK"), false);
  assert.equal(JSON.stringify(ctl.sentMessages).includes("cca.config.v1"), false, "raw config never leaves the content script");
  assert.equal(engine.getStatus().paused, false);

  // The background projection (not storage) is the source of truth.
  projected = { capture_enabled: false, account_scope: "local-profile-1" };
  await engine.handleConfigChanged(projected);
  await flushAsync();
  assert.equal(engine.getStatus().paused, true);
  projected = { capture_enabled: true, account_scope: "local-profile-1" };
  await engine.handleConfigChanged(projected);
  await flushAsync();
  await ctl.timers.advanceAsync(700);
  assert.equal(engine.getStatus().paused, false);
});

test("content: readContentConfig uses the message projection, never storage.local", async () => {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, CONTENT_MODULES);
  const projection = await CCA.readContentConfig(async (message) => {
    assert.equal(message.type, "cca.content.config");
    return {
      ok: true,
      config: {
        capture_enabled: true,
        account_scope: "local-profile-9",
        token: "MUST-NOT-LEAK",
      },
    };
  });
  assert.equal(projection.capture_enabled, true);
  assert.equal(projection.account_scope, "local-profile-9");
  assert.deepEqual(Object.keys(projection).sort(), ["account_scope", "capture_enabled"]);
  assert.equal(JSON.stringify(projection).includes("MUST-NOT-LEAK"), false);
  const unavailable = await CCA.readContentConfig(async () => ({ ok: false }));
  assert.equal(unavailable.capture_enabled, false);
});

test("content: startContentCapture refuses pages without the synthetic marker", async () => {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, CONTENT_MODULES);
  const fakeChrome = createFakeChrome({
    storageData: { "cca.config.v1": { schema_version: 1, capture_enabled: true } },
  });
  const engine = await CCA.startContentCapture({
    document: { querySelector: () => null, querySelectorAll: () => [] },
    location: { pathname: "/" },
    chrome: fakeChrome.chrome,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  });
  assert.equal(engine, null);
});
