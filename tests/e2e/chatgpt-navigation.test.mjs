// M2.1 browser E2E: a pending conversation followed by an unrelated existing
// conversation must remain separate in Raw and in the rebuilt index.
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
const UUID_A = "44444444-4444-4444-8444-444444444444";
const UUID_B = "33333333-3333-4333-8333-333333333333";

function eventFiles(root) {
  const files = [];
  const base = path.join(root, "events");
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".json")) files.push(full);
    }
  };
  walk(base);
  return files;
}

test("browser E2E: pending conversation is not aliased to unrelated existing conversation", { timeout: 120_000 }, async () => {
  const root = path.join(scratchRoot, `e2e-pending-${process.pid}-${Date.now()}`);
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
      label: "pending conversation archived",
      timeoutMs: 30_000,
    });
    const pendingRaw = eventFiles(root)
      .map((file) => JSON.parse(readFileSync(file, "utf8")))
      .filter((event) => event.event_type === "conversation_observed" && event.conversation_ref.startsWith("chatgpt-pending:"));
    assert.equal(pendingRaw.length >= 1, true);
    const pendingKey = pendingRaw[0].conversation_ref;

    // Confirmed promotion: same pending message ID appears after the stable URL
    // assignment. The live extractor defers alias by one observation.
    await page.evaluate(({ id }) => {
      window.__chatgptFixture.setConversation({
        id,
        title: "Promoted conversation A",
        messages: [
          { id: "pending-a-1", role: "user", text: "pending A visible message" },
          { id: "promoted-a-2", role: "assistant", text: "answer after promotion" },
        ],
      });
    }, { id: UUID_A });
    await waitFor(
      () => {
        const raw = eventFiles(root).map((file) => JSON.parse(readFileSync(file, "utf8")));
        return raw.some(
          (event) =>
            event.event_type === "conversation_observed" &&
            event.conversation_ref === `chatgpt:${UUID_A}` &&
            (event.payload.aliases || []).includes(pendingKey),
        );
      },
      { label: "confirmed pending A promotion", timeoutMs: 30_000 },
    );
    const promoted = eventFiles(root)
      .map((file) => JSON.parse(readFileSync(file, "utf8")))
      .find(
        (event) =>
          event.event_type === "conversation_observed" &&
          event.conversation_ref === `chatgpt:${UUID_A}` &&
          (event.payload.aliases || []).includes(pendingKey),
      );
    assert.equal(promoted.payload.promotion_evidence, "shared_stable_message_ids");
    assert.equal((await archiveStatus()).conversations, 1, "promotion does not duplicate A");

    await page.evaluate(({ id }) => {
      window.__chatgptFixture.setConversation({
        id,
        title: "Unrelated existing B",
        messages: [{ id: "b-only-1", role: "assistant", text: "B answer only" }],
      });
    }, { id: UUID_B });
    await waitFor(async () => (await archiveStatus()).conversations >= 2, {
      label: "unrelated B archived as its own conversation",
      timeoutMs: 30_000,
    });
    const rawEvents = eventFiles(root).map((file) => JSON.parse(readFileSync(file, "utf8")));
    const bConversation = rawEvents.filter(
      (event) => event.event_type === "conversation_observed" && event.conversation_ref === `chatgpt:${UUID_B}`,
    );
    assert.ok(bConversation.length >= 1);
    for (const event of bConversation) {
      assert.deepEqual(Array.from(event.payload.aliases || []), [], "B must not alias pending A");
    }
    assert.ok(
      rawEvents.every(
        (event) => !(event.event_type === "conversation_observed" && (event.payload.aliases || []).some((alias) => alias.startsWith("chatgpt-pending:")) && event.conversation_ref === `chatgpt:${UUID_B}`),
      ),
      "no raw alias from A to B",
    );

    // Non-text-only turns in B survive the whole chain.
    await page.evaluate(() => {
      window.__chatgptFixture.appendMessage({
        id: "b-image-only",
        role: "assistant",
        text: "",
        image: { alt: "B image only", mime: "image/png", size: 8 },
      });
      window.__chatgptFixture.appendMessage({
        id: "b-canvas-only",
        role: "assistant",
        text: "",
        unsupported: "canvas",
      });
    });
    await waitFor(async () => (await archiveStatus()).asset_refs.referenced_only >= 1, {
      label: "B image-only asset archived",
      timeoutMs: 30_000,
    });
    const afterMedia = await archiveStatus();
    assert.equal(afterMedia.conversations, 2);
    assert.ok(afterMedia.message_nodes >= 4);

    // A second, unrelated pending chat on the same tab must receive a new key.
    await page.evaluate(() => {
      window.__chatgptFixture.setConversation({
        id: null,
        title: "Pending C",
        messages: [{ id: "pending-c-1", role: "user", text: "pending C visible message" }],
      });
    });
    await waitFor(async () => (await archiveStatus()).conversations >= 3, {
      label: "second independent pending conversation archived",
      timeoutMs: 30_000,
    });
    const pendingKeys = new Set(
      eventFiles(root)
        .map((file) => JSON.parse(readFileSync(file, "utf8")))
        .filter((event) => event.event_type === "conversation_observed" && event.conversation_ref.startsWith("chatgpt-pending:"))
        .map((event) => event.conversation_ref),
    );
    assert.equal(pendingKeys.size >= 2, true, "pending A and pending C must not share a key");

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
    assert.equal(runCca(root, ["render"]).status, 0);
    await sleep(200);
    await page.close();
    await popup.close();
  } finally {
    await context.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
    await harness.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
