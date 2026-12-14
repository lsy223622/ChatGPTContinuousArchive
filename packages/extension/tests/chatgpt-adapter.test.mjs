// M2 live-DOM adapter tests. These are *synthetic contract tests*: the fixture
// mimics documented/observed ChatGPT DOM shapes, it is not live-site proof.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatGptFixture, createNode } from "./helpers/chatgpt-dom.mjs";
import { createModernChatGptFixture } from "./helpers/chatgpt-modern-dom.mjs";
import {
  createVmContext,
  loadExtensionModules,
  createContentEnv,
  flushAsync,
  CONTENT_MODULES,
} from "./helpers/extension-harness.mjs";

const UUID = "123e4567-e89b-12d3-a456-426614174000";

function load() {
  const context = createVmContext();
  const CCA = loadExtensionModules(context, CONTENT_MODULES);
  return { context, CCA };
}

function read(CCA, fixture, options = {}) {
  const adapter = CCA.selectContentPageAdapter(fixture.document, fixture.location, {
    tabSessionId: options.tabSessionId ?? "tab-live",
    pagePath: fixture.location.pathname,
  });
  assert.ok(adapter, "adapter should be selected");
  return {
    adapter,
    page: adapter.read(fixture.document, fixture.location, {
      tabSessionId: options.tabSessionId ?? "tab-live",
      pagePath: fixture.location.pathname,
      selectorConfidence: options.selectorConfidence,
    }),
  };
}

test("live engine: repeated scans of plain text do not create duplicate message events", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [{ id: "plain-user", role: "user", text: "plain synthetic user text" }],
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-plain-dedupe" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("first");
  await engine.scanNow("second");
  await engine.scanNow("third");
  const messageEvents = ctl.allEvents().filter(
    (event) => event.event_type === "message_observed" && event.message_ref === "chatgpt:plain-user",
  );
  assert.equal(messageEvents.length, 1, "unchanged plain text must not be re-emitted");
});

test("live adapter: modern turn schema separates user and assistant and ignores hidden swipe main", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture();
  const page = read(CCA, fixture, { tabSessionId: "tab-modern" }).page;
  assert.ok(page);
  assert.equal(page.domConversationMismatch, false);
  assert.equal(page.messages.length, 2);
  assert.equal(page.messages.map((message) => message.role).join(","), "user,assistant");
  assert.equal(page.messages[0].text, "Synthetic user question");
  assert.match(page.messages[1].text, /Synthetic assistant answer/);
  assert.match(page.messages[1].text, /Synthetic item one/);
  assert.match(page.messages[1].text, /const synthetic = true;/);
  assert.equal(page.messages[1].text.includes("复制代码"), false, "code action bar must not pollute body");
  assert.equal(page.messages[1].text.includes("Hidden old synthetic"), false);
  assert.equal(page.messages[0].stable, true);
  assert.equal(page.messages[1].stable, true);
  const blocks = page.messages[1].structure.map((block) => block.kind);
  assert.ok(blocks.includes("code"));
  assert.ok(blocks.includes("table"));
  assert.ok(blocks.includes("list"));
  assert.ok(blocks.includes("heading"));
});

test("live adapter: modern DOM conversation mismatch is not attributed to the URL conversation", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    domConversationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-modern-mismatch" }).page;
  assert.ok(page);
  assert.equal(page.domConversationMismatch, true);
  assert.equal(page.messages.length, 0);
  assert.ok(page.warnings.includes("dom_conversation_mismatch"));
});

test("live adapter: new-chat local owner is a pending URL identity, not a mismatch", () => {
  const { CCA } = load();
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const fixture = createModernChatGptFixture({
    conversationId: id,
    domConversationId: "local-chatgpt:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    pathname: `/c/${id}`,
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-local-pending" }).page;
  assert.ok(page);
  assert.equal(page.domConversationMismatch, false);
  assert.equal(page.conversation.stable, false);
  assert.equal(page.conversation.conversationKey, `chatgpt:${id}`);
  assert.equal(page.messages.length, 2);
  assert.ok(page.warnings.includes("pending_local_conversation_owner"));

  const upgraded = createModernChatGptFixture({
    conversationId: id,
    domConversationId: id,
    pathname: `/c/${id}`,
  });
  const stablePage = read(CCA, upgraded, { tabSessionId: "tab-local-upgraded" }).page;
  assert.equal(stablePage.conversation.stable, true);
  assert.equal(stablePage.conversation.conversationKey, `chatgpt:${id}`);
  assert.equal(stablePage.messages.length, 2);
});

test("live adapter: transient /c/local-chatgpt URL is not treated as a stable id", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    domConversationId: "local-chatgpt:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    pathname: "/c/local-chatgpt:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-local-url" }).page;
  assert.ok(page);
  assert.equal(page.domConversationMismatch, false);
  assert.equal(page.conversation.stable, false);
  assert.match(page.conversation.conversationKey, /^chatgpt-pending:/);
  assert.notEqual(page.conversation.conversationKey, "chatgpt:local-chatgpt");
  assert.equal(page.messages.length, 2);
});

test("live adapter: visible active main mismatch never falls back to hidden URL-matching main", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    oldConversationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    pathname: "/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-visible-vs-hidden" }).page;
  assert.ok(page);
  assert.equal(page.domConversationMismatch, true);
  assert.equal(page.messages.length, 0);
  assert.ok(page.warnings.includes("dom_conversation_mismatch"));
});

test("live adapter: modern assistant-only and user-only turns are represented without fabrication", () => {
  const { CCA } = load();
  const assistantOnly = createModernChatGptFixture({
    turns: [{
      userId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      assistantId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      userText: null,
      assistantText: "Synthetic assistant-only answer",
    }],
  });
  const assistantPage = read(CCA, assistantOnly, { tabSessionId: "tab-modern-assistant-only" }).page;
  assert.equal(assistantPage.messages.length, 1);
  assert.equal(assistantPage.messages[0].role, "assistant");
  assert.ok(assistantPage.messages[0].warnings.includes("assistant_without_user_bubble"));

  const userOnly = createModernChatGptFixture({
    includeHiddenMain: false,
    turns: [{
      userId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      assistantId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      userText: "Synthetic user-only content",
      assistantText: null,
    }],
  });
  const userPage = read(CCA, userOnly, { tabSessionId: "tab-modern-user-only" }).page;
  assert.equal(userPage.messages.length, 1);
  assert.equal(userPage.messages[0].role, "user");
  assert.ok(userPage.warnings.includes("turn_without_assistant"));
});

test("live adapter: modern DIL child ids do not become extra messages", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    turns: [{
      userId: "12121212-1212-4212-8212-121212121212",
      assistantId: "13131313-1313-4313-8313-131313131313",
      userText: "Synthetic user",
      assistantText: "Synthetic assistant",
      extraDilIds: ["14141414-1414-4414-8414-141414141414", "15151515-1515-4515-8515-151515151515"],
    }],
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-modern-dil" }).page;
  assert.equal(page.messages.length, 2);
  assert.equal(page.messages.map((message) => message.role).join(","), "user,assistant");
});

test("live adapter keeps each independently attributed DIL reply through the final message", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    turns: [{ userId: "user-id", userText: "Question" }],
  });
  const turn = fixture.activeMain.querySelector("[data-turn-key]");
  for (const id of ["first", "final"]) {
    const body = createNode("div", {"data-dil-message-id": id}, [createNode("p", {}, [], id)]);
    turn.children.push(createNode("div", {"data-dil-source-message-id": id}, [body]));
  }
  const page = read(CCA, fixture).page;
  assert.equal(page.messages.map(m => m.messageKey).join(","), "chatgpt:user-id,chatgpt:first,chatgpt:final");
});

test("live adapter: generated gallery is an image-only assistant reply with a stable asset key", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    includeHiddenMain: false,
    turns: [{ userId: "synthetic-user", userText: "Synthetic image request" }],
  });
  const img = createNode("img", {alt: "Synthetic generated image"});
  const previewSelector = '[data-testid="generated-image-preview"]';
  const gallerySelector = '[data-testid="generated-image-gallery"]';
  const preview = createNode("button", {"data-testid": "generated-image-preview"}, [img]);
  const gallery = createNode("div", {"data-testid": "generated-image-gallery"}, [preview]);
  const body = createNode("div", {
    "data-response-body": "", "data-chatgpt-search-message-ids": "synthetic-image-reply",
  }, [gallery]);
  img.closest = (selector) => selector === previewSelector ? preview : null;
  preview.closest = (selector) => selector === gallerySelector ? gallery : null;
  gallery.closest = (selector) => selector === "[data-response-body]" ? body : null;
  Object.assign(img, {
    complete: true, naturalWidth: 512, naturalHeight: 512,
    currentSrc: "blob:https://chatgpt.com/01234567-0123-4123-8123-0123456789ab",
  });
  fixture.activeMain.querySelector("[data-turn-key]").children.push(body);
  const assistant = () => read(CCA, fixture, {tabSessionId: "tab-gallery"}).page.messages[1];
  const reply = assistant();
  assert.equal(reply.messageKey, "chatgpt:synthetic-image-reply");
  assert.equal(reply.role, "assistant");
  assert.equal(reply.structure[0].kind, "image");
  assert.equal(reply.structure[0].asset_key, reply.assets[0].assetKey);
  assert.equal(reply.assets[0].inlineImageUrl, img.currentSrc);
  img.currentSrc = "blob:https://chatgpt.com/abcdef01-0123-4123-8123-0123456789ab";
  assert.equal(assistant().assets[0].assetKey, reply.assets[0].assetKey);
});

test("live adapter: modern image reference is retained with its assistant message", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    turns: [{
      userId: "16161616-1616-4616-8616-161616161616",
      assistantId: "17171717-1717-4717-8717-171717171717",
      userText: "Synthetic image question",
      assistantParts: [
        { kind: "paragraph", text: "Synthetic image answer" },
        { kind: "image", alt: "synthetic chart", mime: "image/png", size: 12 },
      ],
    }],
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-modern-image" }).page;
  const assistant = page.messages.find((message) => message.role === "assistant");
  assert.ok(assistant);
  assert.equal(assistant.assets.length, 1);
  assert.equal(assistant.assets[0].displayName, "synthetic chart");
  assert.equal(assistant.assets[0].mimeHint, "image/png");
  assert.equal(assistant.assets[0].suggestedFilename, "synthetic chart.png");
});

test("live adapter distinguishes explicit unavailable images from lazy inline slots", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture();
  const body = fixture.activeMain.querySelector("[data-dil-message-id]");
  const img = createNode("img", { alt: "Chart", src: "https://images.openai.com/chart" });
  img.complete = false;
  body.children.push(img, createNode("div", {
    "data-d-component": "box", role: "img", "aria-label": "Image unavailable",
  }));
  const reply = () => read(CCA, fixture).page.messages.find((entry) => entry.role === "assistant");
  const pending = reply();
  assert.equal(pending.assets.length, 0);
  assert.equal(pending.structure.filter((block) => block.source_unavailable).length, 1);
  Object.assign(img, { complete: true, naturalWidth: 120, naturalHeight: 120 });
  body.children.push(img);
  assert.equal(reply().assets.length, 1);
  assert.match(reply().assets[0].assetKey, /:inline:/);
});

test("live adapter preserves image positions in a long structured reply", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    turns: [{
      assistantId: "17171717-1717-4717-8717-171717171717",
      assistantParts: [
        ...Array.from({ length: 245 }, (_, index) => ({ kind: "paragraph", text: `Synthetic paragraph ${index}` })),
        { kind: "heading", text: "Image section" },
        { kind: "image", alt: "A chart after the long text" },
        { kind: "paragraph", text: "Closing paragraph" },
      ],
    }],
  });
  Object.assign(fixture.activeMain.querySelector("img"), {
    complete: true, naturalWidth: 160, naturalHeight: 100,
    currentSrc: "https://images.openai.com/synthetic-chart.png",
  });
  const assistant = read(CCA, fixture).page.messages.find((message) => message.role === "assistant");
  const structure = assistant.structure ?? [];
  assert.deepEqual(Array.from(structure.slice(-3), (block) => block.kind), ["heading", "image", "paragraph"]);
  assert.equal(structure.at(-2).asset_key, assistant.assets[0].assetKey);
  assert.equal(assistant.warnings.includes("structure_capture_limited"), false);
});

test("live adapter: image-only user turn without bubble wrapper is retained", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    turns: [{
      userId: "12121212-1212-4212-8212-121212121212",
      assistantId: "13131313-1313-4313-8313-131313131313",
      userImage: { alt: "用户附件", mime: "image/png", size: 24 },
      assistantParts: [{ kind: "paragraph", text: "Synthetic answer" }],
    }],
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-modern-user-image" }).page;
  assert.equal(page.messages.length, 2);
  assert.equal(page.messages[0].role, "user");
  assert.equal(page.messages[0].assets.length, 1);
  assert.equal(page.messages[0].assets[0].displayName, "用户附件");
  assert.equal(page.messages[0].assets[0].mimeHint, "image/png");
});

test("live adapter: ported MIME/filename helpers suggest safe asset names", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      {
        id: "asset-name-1",
        role: "assistant",
        text: "asset answer",
        image: { alt: "report.pdf", mime: "", size: 0 },
      },
      {
        id: "asset-name-2",
        role: "assistant",
        text: "asset answer two",
        image: { alt: "../private report.pdf", mime: "", size: 0 },
      },
    ],
  });
  const page = read(CCA, fixture, { tabSessionId: "tab-asset-names" }).page;
  const first = page.messages[0].assets[0];
  const second = page.messages[1].assets[0];
  assert.equal(first.mimeHint, "application/pdf");
  assert.equal(first.suggestedFilename, "report.pdf");
  assert.equal(second.mimeHint, "application/pdf");
  assert.equal(second.suggestedFilename.includes("/"), false);
  assert.equal(second.suggestedFilename.includes("\\"), false);
});

test("live engine: legacy selector zero-match modern page produces no events", async () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture({
    conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    domConversationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-modern-engine-mismatch" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("modern-mismatch");
  assert.equal(ctl.allEvents().length, 0);
  assert.equal(engine.getStatus().conversation_ref ?? null, null);
});

test("live engine: continuous mutations snapshot at least every maxWait interval", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [{ id: "stream", role: "assistant", text: "0" }],
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-maxwait", maxWaitMs: 2000 });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  for (let index = 1; index <= 30; index += 1) {
    fixture.setMessages([{ id: "stream", role: "assistant", text: String(index) }]);
    ctl.fireMutation();
    await ctl.timers.advanceAsync(300);
  }
  const beforeSettle = ctl.allEvents().filter((event) => event.event_type === "message_observed");
  assert.ok(
    beforeSettle.length >= 3,
    `stream should snapshot during updates, got ${beforeSettle.length} events`,
  );
  const times = beforeSettle.map((event) => Date.parse(event.observed_at));
  for (let index = 1; index < times.length; index += 1) {
    assert.ok(times[index] - times[index - 1] <= 2100, `gap ${times[index] - times[index - 1]}ms exceeds bound`);
  }
  // Final settle after the trailing debounce.
  await ctl.timers.advanceAsync(600);
  const after = ctl.allEvents().filter((event) => event.event_type === "message_observed");
  assert.ok(after.length >= beforeSettle.length);
});

test("live adapter: each independent pending instance gets a distinct key", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ id: "pending-a", role: "user", text: "A" }],
  });
  const a = read(CCA, fixture, { tabSessionId: "tab-instances" }).page;
  fixture.setPath(`/c/${UUID}`);
  fixture.setMessages([{ id: "stable-b", role: "assistant", text: "B" }]);
  const b = read(CCA, fixture, { tabSessionId: "tab-instances" }).page;
  fixture.setPath("/");
  fixture.setMessages([{ id: "pending-c", role: "user", text: "C" }]);
  const c = read(CCA, fixture, { tabSessionId: "tab-instances" }).page;
  assert.equal(a.conversation.stable, false);
  assert.equal(b.conversation.stable, true);
  assert.equal(c.conversation.stable, false);
  assert.notEqual(a.conversation.conversationKey, c.conversation.conversationKey);
  assert.equal(a.conversation.conversationKey, "chatgpt-pending:tab-instances:1");
  assert.equal(c.conversation.conversationKey, "chatgpt-pending:tab-instances:2");
});

test("live adapter: consecutive pending conversations on the same path do not reuse an id", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ id: "first-pending", role: "user", text: "first" }],
  });
  const first = read(CCA, fixture, { tabSessionId: "tab-consecutive" }).page;
  fixture.setMessages([{ id: "second-pending", role: "user", text: "second" }]);
  const second = read(CCA, fixture, { tabSessionId: "tab-consecutive" }).page;
  assert.notEqual(first.conversation.conversationKey, second.conversation.conversationKey);
  assert.equal(second.conversation.conversationKey, "chatgpt-pending:tab-consecutive:2");
});

test("live adapter: unchanged pending snapshot keeps the same provisional id", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ id: "same-pending", role: "user", text: "same" }],
  });
  const first = read(CCA, fixture, { tabSessionId: "tab-same" }).page;
  const second = read(CCA, fixture, { tabSessionId: "tab-same" }).page;
  assert.equal(first.conversation.conversationKey, second.conversation.conversationKey);
});

test("live adapter: full pending DOM replacement without evidence is a new candidate", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ role: "user", text: "same text without an id" }],
  });
  const first = read(CCA, fixture, { tabSessionId: "tab-replaced" }).page;
  fixture.setMessages([{ role: "user", text: "same text without an id" }]);
  const second = read(CCA, fixture, { tabSessionId: "tab-replaced" }).page;
  assert.notEqual(first.conversation.conversationKey, second.conversation.conversationKey);
});

test("live adapter: URL-only stale DOM with provisional messages is never attributed to the new URL", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ role: "user", text: "A private content without stable DOM ID" }],
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-stale-provisional" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("pending");
  fixture.setPath(`/c/${UUID}`);
  await engine.scanNow("url-first");
  await engine.scanNow("url-first-again");
  assert.equal(
    ctl.allEvents().filter((event) => event.conversation_ref === `chatgpt:${UUID}`).length,
    0,
    "old provisional DOM must not create B",
  );
  fixture.setMessages([{ role: "assistant", text: "B has its own answer" }]);
  await engine.scanNow("b-dom");
  const bEvents = ctl.allEvents().filter((event) => event.conversation_ref === `chatgpt:${UUID}`);
  assert.ok(bEvents.some((event) => event.event_type === "conversation_observed"));
  assert.equal(
    bEvents.some((event) => event.event_type === "message_observed" && event.payload.text.includes("A private")),
    false,
    "A content must not be attributed to B",
  );
});

test("live adapter: state-only streaming→settled change does not confirm a promotion", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ id: "shared-stream-message", role: "assistant", text: "same visible text" }],
  });
  fixture.setMessageAttribute(0, "data-message-streaming", "true");
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-state-only" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("pending");
  fixture.setPath(`/c/${UUID}`);
  await engine.scanNow("url-while-streaming");
  fixture.setMessageAttribute(0, "data-message-streaming", "false");
  await engine.scanNow("state-only-change");
  assert.equal(
    ctl.allEvents().filter((event) => event.conversation_ref === `chatgpt:${UUID}`).length,
    0,
    "stream state alone is not promotion evidence",
  );
  fixture.setMessages([{ id: "b-real", role: "assistant", text: "B actual answer" }]);
  await engine.scanNow("b-dom");
  const bConversation = ctl.allEvents().find(
    (event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID}`,
  );
  assert.ok(bConversation);
  assert.deepEqual(Array.from(bConversation.payload.aliases), []);
});

test("live adapter: provider ID upgrade keeps one pending identity", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ role: "user", text: "same pending message" }],
  });
  const before = read(CCA, fixture, { tabSessionId: "tab-id-upgrade" }).page;
  fixture.setMessageAttribute(0, "data-message-id", "stable-message-id");
  const after = read(CCA, fixture, { tabSessionId: "tab-id-upgrade" }).page;
  assert.equal(before.conversation.conversationKey, after.conversation.conversationKey);
  assert.match(after.messages[0].messageKey, /^chatgpt:/);
});

test("live adapter: brief stable URL and return reuses the same pending instance", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ role: "user", text: "A pending" }],
  });
  const first = read(CCA, fixture, { tabSessionId: "tab-return" }).page;
  fixture.setPath(`/c/${UUID}`);
  const transientStable = read(CCA, fixture, { tabSessionId: "tab-return" }).page;
  assert.equal(transientStable.conversation.stable, true);
  fixture.setPath("/");
  const returned = read(CCA, fixture, { tabSessionId: "tab-return" }).page;
  assert.equal(returned.conversation.conversationKey, first.conversation.conversationKey);
});

test("live adapter: stable URL change with stale DOM is not attributed to the new conversation", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [{ role: "user", text: "A older stable content without id" }],
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-stable-stale" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("a");
  fixture.setPath(`/c/88888888-8888-4888-8888-888888888888`);
  await engine.scanNow("url-only-b");
  assert.equal(
    ctl.allEvents().some((event) => event.conversation_ref === "chatgpt:88888888-8888-4888-8888-888888888888"),
    false,
    "old stable DOM must not be attributed to B",
  );
  fixture.setMessages([{ role: "assistant", text: "B real content" }]);
  await engine.scanNow("b-dom");
  assert.ok(
    ctl.allEvents().some((event) => event.conversation_ref === "chatgpt:88888888-8888-4888-8888-888888888888"),
  );
});

test("live adapter: two tabs keep independent pending identities", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ id: "same-text", role: "user", text: "same" }],
  });
  const first = read(CCA, fixture, { tabSessionId: "tab-one" }).page;
  const second = read(CCA, fixture, { tabSessionId: "tab-two" }).page;
  assert.notEqual(first.conversation.conversationKey, second.conversation.conversationKey);
});

test("live adapter: URL change with stale DOM does not alias on first snapshot", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ id: "shared-a", role: "user", text: "A visible" }],
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-stale-dom" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("pending");
  fixture.setPath(`/c/${UUID}`);
  // Keep A's old message DOM while the URL already points at B.
  await engine.scanNow("url-changed-old-dom");
  await engine.scanNow("url-changed-old-dom-again");
  const afterFirst = ctl.allEvents().filter((event) => event.event_type === "conversation_observed");
  assert.equal(
    afterFirst.filter((event) => event.conversation_ref === `chatgpt:${UUID}`).length,
    0,
    "URL-only change must not create/alias B, even across repeated snapshots",
  );
  // The unrelated DOM finally renders; the deferred candidate must not merge A.
  fixture.setMessages([{ id: "b-message", role: "assistant", text: "B answer" }]);
  await engine.scanNow("dom-rendered");
  const afterRender = ctl.allEvents().filter((event) => event.event_type === "conversation_observed");
  const b = afterRender.find((event) => event.conversation_ref === `chatgpt:${UUID}`);
  assert.ok(b);
  assert.deepEqual(Array.from(b.payload.aliases), []);
});

test("live engine: provider ID upgrade promotes with explicit upgrade evidence", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    fixture: true,
    messages: [{ role: "user", text: "same pending text" }],
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-upgrade-promote" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("pending");
  fixture.setMessageAttribute(0, "data-message-id", "stable-upgraded-id");
  fixture.setPath(`/c/${UUID}`);
  await engine.scanNow("upgrade");
  const stable = ctl.allEvents().find(
    (event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID}`,
  );
  assert.ok(stable, "ID upgrade should promote the pending identity");
  assert.deepEqual(Array.from(stable.payload.aliases), ["chatgpt-pending:tab-upgrade-promote:1"]);
  assert.equal(stable.payload.promotion_evidence, "stable_message_id_upgrade");
});

test("live adapter: block boundaries and inline whitespace follow DOM semantics", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "two-paragraphs", role: "assistant", paragraphs: ["Hello", "world"] },
      {
        id: "inline-space",
        role: "assistant",
        inline: [
          { tag: "span", children: [{ tag: "em", text: "Hello " }] },
          { tag: "strong", text: "world" },
        ],
      },
      {
        id: "inline-no-space",
        role: "assistant",
        inline: [{ tag: "span", children: [{ tag: "em", text: "Hello" }] }, { tag: "strong", text: "world" }],
      },
      {
        id: "inline-br",
        role: "assistant",
        inline: [{ tag: "span", text: "a" }, { tag: "br" }, { tag: "span", text: "b" }],
      },
    ],
  });
  const page = read(CCA, fixture).page;
  assert.match(page.messages[0].text, /^Hello\n+world$/, "paragraph boundary must be preserved");
  assert.equal(page.messages[1].text, "Hello world");
  assert.equal(page.messages[2].text, "Helloworld");
  assert.equal(page.messages[3].text, "a\nb");
});

test("live adapter: literal UI-looking text is never removed or skipped", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "u-thinking", role: "user", text: "Thinking" },
      { id: "u-you-said", role: "user", text: "You said the answer is 42" },
      { id: "u-copy-edit", role: "user", text: "Please copy\nEdit" },
      { id: "a-working", role: "assistant", text: "Working." },
      { id: "a-normal", role: "assistant", text: "A normal answer" },
    ],
  });
  const page = read(CCA, fixture).page;
  assert.equal(
    page.messages.map((message) => message.text).join("\u0000"),
    ["Thinking", "You said the answer is 42", "Please copy\nEdit", "Working.", "A normal answer"].join("\u0000"),
  );
  assert.equal(page.messages.length, 5);
});

test("live adapter: structural placeholders are skipped, text that looks like status is not", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "request-placeholder-1", role: "assistant", text: "Thinking" },
      { id: "real-user", role: "user", text: "Thinking" },
    ],
  });
  const page = read(CCA, fixture).page;
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].text, "Thinking");
  assert.equal(page.messages[0].messageKey, "chatgpt:real-user");
});

test("live adapter: image-only, attachment-like and canvas-only turns are preserved", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "image-only", role: "assistant", text: "", image: { alt: "chart PNG", mime: "image/png", size: 64 } },
      { id: "canvas-only", role: "assistant", text: "", unsupported: "canvas" },
    ],
  });
  const page = read(CCA, fixture).page;
  assert.equal(page.messages.length, 2, "no text must not mean no message");
  const image = page.messages[0];
  assert.equal(image.text, "");
  assert.equal(image.assets.length, 1);
  assert.equal(image.assets[0].displayName, "chart PNG");
  assert.match(image.warnings.join(","), /non_text_content/);
  assert.match(image.assets[0].warnings.join(","), /asset_identity_provisional/);
  assert.ok(image.structure.some((block) => block.kind === "image"));
  const canvas = page.messages[1];
  assert.equal(canvas.text, "");
  assert.match(canvas.warnings.join(","), /unsupported_ui/);
  assert.equal(page.unsupportedCount, 1);
  assert.equal(page.adapterState, "partially_supported");
});

test("live adapter: attachment-only turn preserves a referenced_only file", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "file-only", role: "assistant", text: "", attachment: { id: "file-1", name: "report.pdf", mime: "application/pdf", size: 123 } },
    ],
  });
  const page = read(CCA, fixture).page;
  assert.equal(page.messages.length, 1);
  const message = page.messages[0];
  assert.equal(message.text, "report.pdf");
  assert.equal(message.assets.length, 1);
  assert.equal(message.assets[0].displayName, "report.pdf");
  assert.equal(message.assets[0].mimeHint, "application/pdf");
  assert.equal(message.assets[0].byteSizeHint, 123);
  assert.equal(message.assets[0].assetKey, "chatgpt:file-only:asset:file-1");
});

test("live adapter: stable asset ids survive attachment reordering", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      {
        id: "asset-order",
        role: "assistant",
        text: "attachments",
        image: { alt: "A", mime: "image/png", size: 1, assetId: "file-a" },
      },
    ],
  });
  const first = read(CCA, fixture).page.messages[0].assets[0];
  assert.equal(first.assetKey, "chatgpt:asset-order:asset:file-a");
  assert.equal(first.warnings.includes("asset_identity_provisional"), false);
});

test("live adapter: rich-text code/quote/table survives extraction verbatim", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      {
        id: "rich",
        role: "assistant",
        text: "answer",
        code: "const literal = 'Copy'; // Thinking\n",
        language: "js",
        quote: "quoted\nline",
        table: [["h1", "h2"], ["a", "b"]],
      },
    ],
  });
  const page = read(CCA, fixture).page;
  const message = page.messages[0];
  const code = message.structure.find((block) => block.kind === "code");
  assert.equal(code.language, "js");
  assert.equal(code.text, "const literal = 'Copy'; // Thinking\n");
  assert.equal(message.structure.find((block) => block.kind === "quote").text, "quoted\nline");
  assert.equal(JSON.stringify(message.structure.find((block) => block.kind === "table").rows), JSON.stringify([["h1", "h2"], ["a", "b"]]));
});

test("live adapter: recognizes real-shaped messages and stable conversation id", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    title: "Synthetic live conversation",
    messages: [
      { id: "msg-user-1", role: "user", text: "synthetic question" },
      { id: "msg-assistant-1", role: "assistant", text: "synthetic answer" },
    ],
  });
  const { adapter, page } = read(CCA, fixture);
  assert.equal(adapter.id, "chatgpt_dom");
  assert.equal(adapter.source, "dom_live");
  assert.equal(page.conversation.conversationKey, `chatgpt:${UUID}`);
  assert.equal(page.conversation.stable, true);
  assert.equal(page.conversation.title, "Synthetic live conversation");
  assert.equal(page.messages.length, 2);
  assert.equal(page.messages[0].messageKey, "chatgpt:msg-user-1");
  assert.equal(page.messages[0].role, "user");
  assert.equal(page.messages[1].role, "assistant");
  assert.equal(page.messages[1].parentKey, null);
  assert.match(page.messages[1].warnings.join(","), /parent_relationship_unknown/);
  assert.equal(page.provisionalCount, 0);
  assert.equal(page.adapterState, "supported");
});

test("live adapter: provisional message identity is position-based, not text-hash", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [{ role: "assistant", text: "first text" }],
  });
  const first = read(CCA, fixture).page;
  assert.equal(first.messages[0].stable, false);
  assert.equal(first.messages[0].messageKey, "chatgpt-prov:tab-live:assistant:0");
  fixture.setMessages([{ role: "assistant", text: "streaming text changed" }]);
  const second = read(CCA, fixture).page;
  assert.equal(second.messages[0].messageKey, first.messages[0].messageKey, "text change must not change identity");
  assert.equal(second.provisionalCount, 1);
  assert.match(second.messages[0].warnings.join(","), /provisional_message_key/);
});

test("live adapter: stop button marks only the last assistant as streaming", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    streaming: true,
    messages: [
      { id: "u", role: "user", text: "question" },
      { id: "a1", role: "assistant", text: "first answer" },
      { id: "a2", role: "assistant", text: "second answer" },
    ],
  });
  const streaming = read(CCA, fixture).page;
  assert.equal(streaming.messages[0].streamState, "settled");
  assert.equal(streaming.messages[1].streamState, "settled");
  assert.equal(streaming.messages[2].streamState, "streaming");
  fixture.setStreaming(false);
  const settled = read(CCA, fixture).page;
  assert.equal(settled.messages[2].streamState, "settled");
  assert.match(settled.messages[2].warnings.join(","), /stream_settled_inferred/);
});

test("live engine waits for conversation evidence when a stable URL initially has no turns", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({ pathname: `/c/${UUID}`, messages: [] });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-empty-live-url" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  assert.deepEqual(ctl.allEvents(), [], "a URL and the document title alone are not conversation evidence");
  const addressTitle = createNode("a", { href: "/c/other-conversation", title: "Verified sidebar title" });
  const originalQuery = fixture.document.querySelector.bind(fixture.document);
  fixture.document.querySelector = selector => selector === 'nav a[aria-current="page"]'
    ? addressTitle : originalQuery(selector);
  await engine.scanNow("stale-sidebar");
  assert.deepEqual(ctl.allEvents(), [], "another conversation's title does not confirm this URL");
  addressTitle.setAttribute("href", `/c/${UUID}`);
  await engine.scanNow("sidebar-loaded");
  assert.equal(ctl.allEvents().filter(e => e.event_type === "conversation_observed").length, 1);
  const snapshot = ctl.allEvents().find(e => e.event_type === "conversation_observed");
  assert.equal(snapshot.payload.title, "Verified sidebar title");
});

test("live adapter: placeholder-only turns are skipped, not archived as empty", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "request-placeholder-1", role: "assistant", text: "Thinking..." },
      { id: "real", role: "user", text: "real question" },
    ],
  });
  const page = read(CCA, fixture).page;
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].messageKey, "chatgpt:real");
});

test("live adapter: rich blocks and referenced-only assets are captured", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      {
        id: "rich",
        role: "assistant",
        text: "answer",
        code: "const x = 1;\n",
        language: "js",
        quote: "quoted",
        list: ["one", "two"],
        table: [["h1", "h2"], ["a", "b"]],
        image: { alt: "synthetic chart", mime: "image/png", size: 42 },
      },
    ],
  });
  const page = read(CCA, fixture).page;
  const message = page.messages[0];
  assert.equal(message.contentKind, "markdown");
  const kinds = message.structure.map((block) => block.kind);
  assert.ok(kinds.includes("code"));
  assert.ok(kinds.includes("quote"));
  assert.ok(kinds.includes("list"));
  assert.ok(kinds.includes("table"));
  assert.equal(message.structure.find((block) => block.kind === "code").language, "js");
  assert.equal(message.assets.length, 1);
  assert.equal(message.assets[0].displayName, "synthetic chart");
  assert.equal(message.assets[0].mimeHint, "image/png");
  assert.equal(message.assets[0].byteSizeHint, 42);
  assert.equal(message.assets[0].status, undefined);
});

test("live adapter: unsupported UI is counted and marked partially_supported", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "u", role: "user", text: "show tool" },
      { id: "a", role: "assistant", text: "result", unsupported: "iframe" },
    ],
  });
  const page = read(CCA, fixture).page;
  assert.equal(page.adapterState, "partially_supported");
  assert.equal(page.unsupportedCount, 1);
  assert.match(page.messages[1].warnings.join(","), /unsupported_ui/);
});

test("live adapter: pending conversation upgrades to stable with same message keys", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    messages: [
      { role: "user", text: "new chat question" },
      { role: "assistant", text: "new chat answer" },
    ],
    fixture: true,
  });
  const pending = read(CCA, fixture).page;
  assert.equal(pending.conversation.stable, false);
  assert.match(pending.conversation.conversationKey, /^chatgpt-pending:/);
  const pendingKeys = pending.messages.map((message) => message.messageKey);
  fixture.setPath(`/c/${UUID}`);
  const stable = read(CCA, fixture).page;
  assert.equal(stable.conversation.stable, true);
  assert.equal(stable.conversation.conversationKey, `chatgpt:${UUID}`);
  assert.deepEqual(stable.messages.map((message) => message.messageKey), pendingKeys);
});

test("live engine: pending A to unrelated existing B is never aliased", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    messages: [{ role: "user", text: "pending A question" }],
    fixture: true,
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-live-unrelated" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("initial");
  fixture.setPath(`/c/${UUID}`);
  fixture.setMessages([{ id: "unrelated-b", role: "assistant", text: "unrelated B answer" }]);
  await engine.scanNow("route-to-b");
  const allEvents = ctl.eventMessages().flatMap((message) => message.events);
  const stableB = allEvents.find(
    (event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID}`,
  );
  assert.ok(stableB);
  assert.deepEqual(Array.from(stableB.payload.aliases), [], "no evidence => no alias");
  assert.equal(stableB.payload.promotion_evidence, undefined);
  assert.match(stableB.payload.warnings.join(","), /provisional_conversation_unresolved/);
});

test("live engine: pending A with a shared stable message id promotes safely", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: "/",
    messages: [{ id: "shared-user-id", role: "user", text: "pending A question" }],
    fixture: true,
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-live-promote" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("initial");
  const beforeMessages = ctl.allEvents().filter((event) => event.event_type === "message_observed").length;
  fixture.setPath(`/c/${UUID}`);
  fixture.setMessages([
    { id: "shared-user-id", role: "user", text: "pending A question" },
    { id: "new-assistant-id", role: "assistant", text: "answer after promotion" },
  ]);
  await engine.scanNow("promote");
  const allEvents = ctl.eventMessages().flatMap((message) => message.events);
  const stable = allEvents.find(
    (event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID}`,
  );
  assert.ok(stable);
  assert.deepEqual(Array.from(stable.payload.aliases), ["chatgpt-pending:tab-live-promote:1"]);
  assert.equal(stable.payload.promotion_evidence, "shared_stable_message_ids");
  assert.equal(
    ctl.allEvents().filter((event) => event.event_type === "message_observed").length,
    beforeMessages + 1,
    "migrated pending state plus the newly added assistant message only",
  );
  assert.equal(
    ctl.allEvents().filter(
      (event) => event.event_type === "message_observed" && event.message_ref === "chatgpt:shared-user-id",
    ).length,
    1,
    "the pending user message must not be duplicated after migration",
  );
});

test("live engine: emits dom_live events with null parent evidence", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "h-user", role: "user", text: "question" },
      { id: "h-assistant", role: "assistant", text: "answer" },
    ],
  });
  const ctl = createContentEnv(fixture, {
    sendMessage: async (message) => {
      if (message.type === "cca.events") {
        return {
          ok: true,
          results: message.events.map((event) => ({ event_id: event.event_id, status: "queued" })),
          capture_at_risk: false,
        };
      }
      return { ok: true };
    },
    tabSessionId: "tab-live-engine",
  });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("initial");
  const firstEvents = ctl.allEvents();
  const messageEvents = firstEvents.filter((event) => event.event_type === "message_observed");
  assert.equal(messageEvents.length, 2);
  assert.equal(messageEvents[0].source, "dom_live");
  assert.equal(messageEvents[0].provenance.adapter_id, "chatgpt_dom");
  assert.equal(messageEvents[0].payload.parent_key, null);
  assert.equal(engine.getStatus().paused, false);
});

test("live engine: repeated scans do not create duplicate versions for unchanged DOM", async () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [
      { id: "u", role: "user", text: "same" },
      { id: "a", role: "assistant", text: "same answer" },
    ],
  });
  const ctl = createContentEnv(fixture, { tabSessionId: "tab-no-dup" });
  const engine = new CCA.CaptureEngine(ctl.env);
  await engine.start();
  await engine.scanNow("one");
  const first = ctl.eventMessages().flatMap((message) => message.events).length;
  await engine.scanNow("two");
  await engine.scanNow("three");
  const all = ctl.eventMessages().flatMap((message) => message.events);
  assert.equal(all.length, first, "unchanged scans must not emit new events");
});

test("live adapter: no content hash in identity and no token/API access", () => {
  const { CCA } = load();
  const fixture = createChatGptFixture({
    pathname: `/c/${UUID}`,
    messages: [{ role: "assistant", text: "very private text" }],
  });
  const page = read(CCA, fixture).page;
  assert.equal(page.messages[0].messageKey.includes("very private text"), false);
  const content = JSON.stringify(page);
  assert.equal(content.includes("token"), false);
});

test("live adapter retains inline semantics inside a paragraph", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture();
  const paragraph = fixture.activeMain.querySelector("[data-dil-message-id]").querySelector("p");
  paragraph.children.push(createNode("code", {}, [], "const x"));
  paragraph.children.push(createNode("strong", {}, [], "important"));
  const message = read(CCA, fixture).page.messages.find((entry) => entry.role === "assistant");
  const block = message.structure.find((entry) => entry.kind === "paragraph");
  assert.match(block.inline_markdown, /`const x`/);
  assert.match(block.inline_markdown, /\*\*important\*\*/);
});

test("live adapter keeps decorative SVG and its Lucide name inside a caption", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture();
  const body = fixture.activeMain.querySelector("[data-dil-message-id]");
  const icon = createNode("svg", {"data-d-component":"icon", "aria-hidden":"true", class:"lucide lucide-shield-check"});
  icon.outerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0h4"/></svg>';
  body.children.push(createNode("div", {"data-d-component":"caption"}, [icon, createNode("span", {}, [], "Verified")]));
  const message = read(CCA, fixture).page.messages.find(entry => entry.role === "assistant");
  const caption = message.structure.find(block => block.component === "caption");
  assert.equal(caption.children[0].options.name, "shield-check");
  assert.equal(caption.children[0].children.length, 0);
  const other = createNode("svg", {"data-d-component":"icon", class:"lucide lucide-unknown-icon"});
  other.outerHTML = icon.outerHTML;
  const duplicate = createNode("svg", {"data-d-component":"icon"});
  duplicate.outerHTML = other.outerHTML;
  body.children.push(other, duplicate);
  const updated = read(CCA, fixture).page.messages.find(entry => entry.role === "assistant");
  const [first, second] = updated.structure.filter(block => block.component === "icon");
  assert.equal(first.children[0].markup, other.outerHTML);
  assert.equal(second.options.svgRef, first.options.svgId);
  assert.equal(second.children.length, 0);
  assert.match(JSON.stringify(caption), /Verified/);
});

test("live adapter preserves grid styling and writing block boundaries", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture();
  const body = fixture.activeMain.querySelector("[data-dil-message-id]");
  const grid = createNode("div", {
    "data-d-component": "grid",
    style: "grid-template-columns: repeat(4, minmax(0px, 1fr));",
  }, [
    createNode("div", {"data-d-component": "box", style: "background-color: rgb(234,243,255); height: 56px;"}),
  ]);
  const writing = createNode("div", {"data-oai-writing-block-surface": ""}, [createNode("p", {}, [], "Draft")]);
  body.children.push(grid, writing);
  const assistant = read(CCA, fixture).page.messages.find((message) => message.role === "assistant");
  const palette = assistant.structure.find((block) => block.component === "grid");
  assert.equal(palette.options.columns, "4");
  assert.equal(palette.children[0].options.background, "rgb(234,243,255)");
  assert.equal(assistant.structure.find((block) => block.kind === "writing").children[0].text, "Draft");
});

test("live adapter keeps adjacent emphasized layout title fragments on one line", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture();
  const body = fixture.activeMain.querySelector("[data-dil-message-id]");
  const title = createNode("h1", {"data-d-component": "title"}, [
    createNode("strong", {}, [], "Make things"),
    createNode("strong", {}, [], "happen."),
  ]);
  body.children.push(createNode("div", {"data-d-component": "box", style: "border-radius: 9999px;"}, [title]));
  const message = read(CCA, fixture).page.messages.find((item) => item.role === "assistant");
  const card = message.structure.find((item) => item.component === "box");
  assert.equal(card.options.radius, "full");
  const heading = card.children[0];
  assert.equal(heading.component, "title");
  assert.equal(heading.children[0].inline_markdown, "<strong>Make things</strong><strong>happen.</strong>");
});

test("writing blocks use the complete copy text instead of the toolbar label", () => {
  const { CCA } = load();
  const fixture = createModernChatGptFixture();
  const body = fixture.activeMain.querySelector("[data-dil-message-id]");
  body.children.push(createNode("div", {
    "data-oai-writing-block-surface": "",
    "data-markdown-copy-text": "**Draft title**\n\n- Complete draft text",
  }, [createNode("p", {}, [], "写作")]));
  const message = read(CCA, fixture).page.messages.find((entry) => entry.role === "assistant");
  const draft = message.structure.find((block) => block.kind === "writing");
  assert.equal(draft.children[0].kind, "markdown");
  assert.match(draft.children[0].text, /Complete draft text/);
  assert.match(message.text, /Complete draft text/);
});
