// M2.3 browser E2E: URL/DOM transition isolation. The address bar changes
// before the old conversation's DOM is replaced and the old message only
// changes stream state; no old content may be attributed/aliased to the new URL.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { extensionDistDir, scratchRoot } from "../../scripts/scratch.mjs";
import { chromium } from "playwright";
import {
  repoRoot,
  initArchive,
  startArchive,
  startHarness,
  runCca,
  getJson,
  waitFor,
  sleep,
} from "../integration/helpers/python-services.mjs";

const extensionPath = path.join(extensionDistDir, "dev");
const UUID_B = "55555555-5555-4555-8555-555555555555";
const UUID_C = "66666666-6666-4666-8666-666666666666";
const UUID_D = "77777777-7777-4777-8777-777777777777";

function eventFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".json")) files.push(full);
    }
  };
  walk(path.join(root, "events"));
  return files;
}

function readEvents(root) {
  return eventFiles(root).map((file) => JSON.parse(readFileSync(file, "utf8")));
}

test("browser E2E: URL-first stale DOM and state-only streaming never pollute the new conversation", { timeout: 120_000 }, async () => {
  const root = path.join(scratchRoot, `e2e-transition-${process.pid}-${Date.now()}`);
  rmSync(root, { recursive: true, force: true });
  const archive = initArchive(root);
  const server = startArchive(root);
  const harness = startHarness();
  const { baseUrl } = await server.ready;
  const { baseUrl: harnessUrl } = await harness.ready;
  const userDataDir = path.join(root, "browser-profile");
  mkdirSync(userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(userDataDir, {
    locale: "en-US",
    headless: false,
    viewport: { width: 1280, height: 900 },
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--no-sandbox",
      "--no-first-run",
      "--disable-sync",
    ],
  });

  try {
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: 20_000 });
    const extensionId = new URL(worker.url()).host;
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    await popup.waitForSelector("#pairing-form");
    await popup.fill("#server-url", baseUrl);
    await popup.fill("#pairing-code", archive.pairingCode);
    await popup.click("#pair-button");
    await popup.waitForFunction(() => /Paired/i.test(document.querySelector("#status-line")?.textContent ?? ""), null, { timeout: 20_000 });
    if (!(await popup.isChecked("#capture-toggle"))) await popup.check("#capture-toggle");
    await popup.waitForFunction(() => /capturing/i.test(document.querySelector("#status-line")?.textContent ?? ""), null, { timeout: 20_000 });
    const token = await popup.evaluate(async () => {
      const stored = await chrome.storage.local.get("cca.config.v1");
      return stored["cca.config.v1"]?.token ?? null;
    });
    assert.ok(token);
    const archiveStatus = async () => {
      const result = await getJson(`${baseUrl}/v1/status`, { authorization: `Bearer ${token}` });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      return result.json;
    };

    const page = await context.newPage();
    await page.goto(`${harnessUrl}/chatgpt-style?mode=pending`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#turns article");
    await waitFor(async () => (await archiveStatus()).conversations >= 1, {
      label: "initial pending conversation archived",
      timeoutMs: 30_000,
    });

    // R-A: pending A has no stable message ID. URL changes to B while A's DOM
    // is still rendered. No B conversation/message may be created from A.
    await page.evaluate(() => {
      window.__chatgptFixture.setConversation({
        id: null,
        title: "Pending A without ids",
        messages: [{ role: "user", text: "A private content without stable DOM ID" }],
      });
    });
    await waitFor(
      () => readEvents(root).some((event) => event.event_type === "message_observed" && event.payload.text.includes("A private content")),
      { label: "pending A no-id message archived", timeoutMs: 30_000 },
    );
    await page.evaluate(({ id }) => window.__chatgptFixture.setPathOnly(`/chatgpt-style/c/${id}`), { id: UUID_B });
    await sleep(1_200);
    assert.equal(
      readEvents(root).some((event) => event.conversation_ref === `chatgpt:${UUID_B}`),
      false,
      "URL-only stale DOM must not create B",
    );

    // B's real DOM finally replaces A.
    await page.evaluate(({ id }) => {
      window.__chatgptFixture.setConversation({
        id,
        title: "B actual conversation",
        messages: [{ role: "assistant", text: "B own answer without an id" }],
      });
    }, { id: UUID_B });
    await waitFor(
      () => readEvents(root).some((event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID_B}`),
      { label: "B actual conversation archived", timeoutMs: 30_000 },
    );
    const bEvents = readEvents(root).filter((event) => event.conversation_ref === `chatgpt:${UUID_B}`);
    assert.ok(bEvents.some((event) => event.event_type === "conversation_observed"));
    assert.equal(
      bEvents.some((event) => event.event_type === "message_observed" && event.payload.text.includes("A private content")),
      false,
      "A content must never be attributed to B",
    );
    for (const event of bEvents.filter((item) => item.event_type === "conversation_observed")) {
      assert.deepEqual(Array.from(event.payload.aliases || []), []);
    }

    // R-B: old A DOM has a stable ID and is streaming; URL becomes C, then the
    // only observable change is streaming→settled. This must not alias A to C.
    await page.evaluate(() => {
      window.__chatgptFixture.setConversation({
        id: null,
        title: "Pending stream A",
        messages: [{ id: "stream-a-message", role: "assistant", text: "same visible text" }],
      });
      window.__chatgptFixture.setMessageAttributeByIndex(0, "data-message-streaming", "true");
    });
    await waitFor(
      () => readEvents(root).some((event) => event.message_ref === "chatgpt:stream-a-message"),
      { label: "streaming pending message archived", timeoutMs: 30_000 },
    );
    await page.evaluate(({ id }) => window.__chatgptFixture.setPathOnly(`/chatgpt-style/c/${id}`), { id: UUID_C });
    await sleep(800);
    await page.evaluate(() => {
      window.__chatgptFixture.setMessageAttributeByIndex(0, "data-message-streaming", "false");
    });
    await sleep(1_500);
    assert.equal(
      readEvents(root).some((event) => event.conversation_ref === `chatgpt:${UUID_C}`),
      false,
      "stream state alone must not create/alias C",
    );

    await page.evaluate(({ id }) => {
      window.__chatgptFixture.setConversation({
        id,
        title: "C actual conversation",
        messages: [{ id: "c-real-message", role: "assistant", text: "C actual answer" }],
      });
    }, { id: UUID_C });
    await waitFor(
      () => readEvents(root).some((event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID_C}`),
      { label: "C actual conversation archived", timeoutMs: 30_000 },
    );
    const cConversation = readEvents(root).find(
      (event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID_C}`,
    );
    assert.ok(cConversation);
    assert.deepEqual(Array.from(cConversation.payload.aliases || []), []);

    // R-C: two independent pending chats with no provider IDs and no observed
    // empty page must not share a conversation key.
    await page.evaluate(() => {
      window.__chatgptFixture.setConversation({
        id: null,
        title: "Pending D",
        messages: [{ role: "user", text: "pending D content" }],
      });
    });
    await waitFor(
      () => readEvents(root).some((event) => event.event_type === "conversation_observed" && event.conversation_ref.startsWith("chatgpt-pending:") && event.payload.title === "Pending D"),
      { label: "pending D archived", timeoutMs: 30_000 },
    );
    await page.evaluate(() => {
      window.__chatgptFixture.setConversation({
        id: null,
        title: "Pending E",
        messages: [{ role: "user", text: "pending E content" }],
      });
    });
    await waitFor(
      () => readEvents(root).some((event) => event.event_type === "conversation_observed" && event.conversation_ref.startsWith("chatgpt-pending:") && event.payload.title === "Pending E"),
      { label: "pending E archived", timeoutMs: 30_000 },
    );
    const pendingKeys = new Set(
      readEvents(root)
        .filter((event) => event.event_type === "conversation_observed" && event.conversation_ref.startsWith("chatgpt-pending:"))
        .map((event) => event.conversation_ref),
    );
    assert.equal(pendingKeys.size >= 2, true, "independent pending chats must use different keys");

    // R-D: adding a provider ID to the same rendered message upgrades the
    // pending identity; it must not split the chat.
    await page.evaluate(({ id }) => {
      window.__chatgptFixture.setMessageAttributeByIndex(0, "data-message-id", "stable-e-message");
      window.__chatgptFixture.setPathOnly(`/chatgpt-style/c/${id}`);
    }, { id: UUID_D });
    await waitFor(
      () => readEvents(root).some((event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID_D}`),
      { label: "provider ID upgrade promoted", timeoutMs: 30_000 },
    );
    const upgraded = readEvents(root).find(
      (event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID_D}`,
    );
    assert.ok(upgraded);
    assert.equal(upgraded.payload.promotion_evidence, "stable_message_id_upgrade");
    assert.equal((upgraded.payload.aliases || []).length, 1);

    assert.equal(runCca(root, ["verify"]).status, 0);
    const beforeRebuild = await archiveStatus();
    const rebuilt = runCca(root, ["rebuild", "--output-db", path.join(root, "rebuilt.sqlite3")]);
    assert.equal(rebuilt.status, 0);
    const counts = rebuilt.json?.counts ?? rebuilt.json ?? {};
    for (const field of ["conversations", "message_nodes", "message_versions", "events"]) {
      if (counts[field] !== undefined) {
        assert.equal(counts[field], beforeRebuild[field], `rebuilt ${field} differs`);
      }
    }
  } finally {
    await context.close().catch(() => undefined);
    await harness.stop().catch(() => undefined);
    await server.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
