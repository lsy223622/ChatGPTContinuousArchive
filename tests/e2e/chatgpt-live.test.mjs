// Browser E2E for the M2 live ChatGPT-style DOM adapter. This is a synthetic
// fixture on loopback (explicitly labeled), not real ChatGPT compatibility proof.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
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
const evidenceDir = path.join(scratchRoot, "evidence");
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

test("browser E2E: live ChatGPT-style DOM capture, SPA, streaming and refresh", { timeout: 180_000 }, async () => {
  mkdirSync(evidenceDir, { recursive: true });
  const root = path.join(scratchRoot, `e2e-live-${process.pid}-${Date.now()}`);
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
    if (await popup.locator("#settings-toggle").isVisible()) await popup.click("#settings-toggle");
    await popup.click("#popup-language");
    await popup.locator('html[lang="zh-CN"]').waitFor();
    if (await popup.locator("#settings-toggle").isVisible()) await popup.click("#settings-toggle");
    assert.equal(await popup.locator("#pair-button").textContent(), "配对本地归档");
    await popup.click("#popup-language");
    await popup.locator('html[lang="en"]').waitFor();
    if (await popup.locator("#settings-toggle").isVisible()) await popup.click("#settings-toggle");
    await popup.fill("#server-url", baseUrl);
    await popup.fill("#pairing-code", archive.pairingCode);
    await popup.click("#pair-button");
    await popup.waitForFunction(() => /Paired/i.test(document.querySelector("#status-line")?.textContent ?? ""), null, {
      timeout: 20_000,
    });
    if (!(await popup.isChecked("#capture-toggle"))) await popup.check("#capture-toggle");
    await popup.waitForFunction(() => /capturing/i.test(document.querySelector("#status-line")?.textContent ?? ""), null, {
      timeout: 20_000,
    });
    const token = await popup.evaluate(async () => {
      const stored = await chrome.storage.local.get("cca.config.v1");
      return stored["cca.config.v1"]?.token ?? null;
    });
    assert.ok(token, "paired token");
    const archiveStatus = async () => {
      const result = await getJson(`${baseUrl}/v1/status`, { authorization: `Bearer ${token}` });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      return result.json;
    };
    const bgStatus = async () => {
      const response = await popup.evaluate(async () => chrome.runtime.sendMessage({ type: "cca.status" }));
      assert.equal(response.ok, true, JSON.stringify(response));
      return response.status;
    };

    const page = await context.newPage();
    await page.goto(`${harnessUrl}/chatgpt-style`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#turns article", { timeout: 15_000 });
    await waitFor(
      async () => {
        const status = await archiveStatus();
        return status.conversations >= 1 && status.message_nodes >= 2;
      },
      { label: "live fixture conversation + messages in archive", timeoutMs: 30_000 },
    );
    const initial = await archiveStatus();
    assert.ok(initial.message_versions >= 2);
    await waitFor(async () => (await bgStatus()).adapter?.id === "chatgpt_dom", {
      label: "popup receives live adapter diagnostics",
      timeoutMs: 20_000,
    });
    const adapter = (await bgStatus()).adapter;
    assert.equal(adapter.recognized_page, true);
    assert.equal(adapter.completeness, "visible_dom_only");
    assert.ok(adapter.message_count >= 2);

    // Literal UI-looking message text must survive to Markdown unchanged.
    await page.evaluate(() => {
      window.__chatgptFixture.appendMessage({ id: "literal-you-said", role: "user", text: "You said the answer is 42" });
      window.__chatgptFixture.appendMessage({ id: "literal-copy-edit", role: "user", text: "Please copy\nEdit" });
      window.__chatgptFixture.appendMessage({ id: "literal-thinking", role: "user", text: "Thinking" });
    });
    await waitFor(async () => (await archiveStatus()).message_nodes >= 5, {
      label: "literal UI-looking text archived",
      timeoutMs: 30_000,
    });
    await page.evaluate(() => {
      window.__chatgptFixture.appendMessage({
        id: "literal-paragraphs",
        role: "user",
        paragraphs: ["Hello", "world"],
      });
      window.__chatgptFixture.appendMessage({
        id: "literal-inline",
        role: "user",
        inline: [
          { tag: "span", children: [{ tag: "em", text: "Hello " }] },
          { tag: "strong", text: "world" },
        ],
      });
    });
    await waitFor(async () => (await archiveStatus()).message_nodes >= 7, {
      label: "paragraph/inline text archived",
      timeoutMs: 30_000,
    });

    // Streaming: full-text updates are coalesced, with a bounded snapshot
    // interval so a long continuous generation is not held only in memory.
    const beforeStream = (await archiveStatus()).message_versions;
    for (let index = 0; index < 8; index += 1) {
      const text = `Synthetic live answer streaming tick ${index}`;
      await page.evaluate((value) => window.__chatgptFixture.setAssistantText(value, true), text);
      await page.waitForFunction(
        (value) => document.querySelector('[data-message-id="assistant-1"] .markdown')?.textContent === value,
        text,
        { timeout: 10_000 },
      );
      await sleep(300);
      if (index === 6) {
        await waitFor(async () => (await archiveStatus()).message_versions > beforeStream, {
          label: "periodic snapshot while streaming continues",
          timeoutMs: 10_000,
        });
      }
    }
    await page.evaluate(() => window.__chatgptFixture.settleAssistant());
    await waitFor(async () => (await archiveStatus()).message_versions > beforeStream, {
      label: "streaming final version persisted",
      timeoutMs: 30_000,
    });
    // Let the trailing debounce flush the final settled text.
    await sleep(1500);
    const rendered = runCca(root, ["render"]);
    assert.equal(rendered.status, 0, rendered.stderr);
    const markdownDir = path.join(root, "views", "markdown");
    const { readdirSync, readFileSync } = await import("node:fs");
    const views = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".md")) views.push(full);
      }
    };
    walk(markdownDir);
    assert.ok(views.length >= 1);
    const viewText = views.map((file) => readFileSync(file, "utf8")).join("\n");
    assert.match(viewText, /Synthetic live answer streaming tick 7/);
    assert.match(viewText, /You said the answer is 42/);
    assert.match(viewText, /Please copy/);
    assert.match(viewText, /Hello\s+world/, "paragraph/inline boundaries must be preserved");
    assert.equal(/Helloworld/.test(viewText), false, "blocks and inline spaces must not collapse");

    // SPA route to a different conversation: no mixing with the first one.
    await page.evaluate(
      ({ id }) =>
        window.__chatgptFixture.setConversation({
          id,
          title: "Second synthetic conversation",
          messages: [
            { id: "b-user", role: "user", text: "second question" },
            { id: "b-assistant", role: "assistant", text: "second answer" },
          ],
        }),
      { id: UUID_2 },
    );
    await waitFor(async () => (await archiveStatus()).conversations >= 2, {
      label: "SPA conversation switch archived separately",
      timeoutMs: 30_000,
    });
    // Non-text-only messages must survive as messages/assets, not disappear.
    await page.evaluate(() => {
      window.__chatgptFixture.appendMessage({
        id: "media-image-only",
        role: "assistant",
        text: "",
        image: { alt: "synthetic image-only chart", mime: "image/png", size: 16 },
      });
      window.__chatgptFixture.appendMessage({
        id: "media-canvas-only",
        role: "assistant",
        text: "",
        unsupported: "canvas",
      });
    });
    await waitFor(async () => (await archiveStatus()).asset_refs.referenced_only >= 1, {
      label: "image-only message asset reference archived",
      timeoutMs: 30_000,
    });
    const mediaStatus = await archiveStatus();
    assert.ok(mediaStatus.message_nodes >= 4, "image/canvas-only turns must be indexed");
    // Edit + regenerate keep old versions and add a new node/branch candidate.
    await page.evaluate(() => window.__chatgptFixture.editMessage("b-user", "second question edited"));
    await page.evaluate(() =>
      window.__chatgptFixture.regenerateAssistant({ id: "b-assistant-regenerated", text: "regenerated answer" }),
    );
    await waitFor(async () => (await archiveStatus()).message_versions >= 5, {
      label: "edit/regenerate versions persisted",
      timeoutMs: 30_000,
    });
    await page.evaluate(() => window.__chatgptFixture.addAsset({ alt: "synthetic live chart", mime: "image/png", size: 64 }));
    await waitFor(async () => (await archiveStatus()).asset_refs.referenced_only >= 1, {
      label: "live asset reference archived",
      timeoutMs: 30_000,
    });
    const assets = await archiveStatus();
    assert.equal(assets.asset_refs.verified_blob, 0, "live adapter never downloads bytes");

    // Refresh keeps the stable conversation identity; no new conversation.
    const beforeReload = await archiveStatus();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#turns article", { timeout: 15_000 });
    await sleep(1500);
    const afterReload = await archiveStatus();
    assert.equal(afterReload.conversations, beforeReload.conversations);
    assert.ok(afterReload.events >= beforeReload.events);

    // Same stable conversation in a second tab does not create a third conversation.
    const second = await context.newPage();
    await second.goto(`${harnessUrl}/chatgpt-style`, { waitUntil: "domcontentloaded" });
    await second.waitForSelector("#turns article", { timeout: 15_000 });
    await sleep(1500);
    const afterSecondTab = await archiveStatus();
    assert.equal(afterSecondTab.conversations, afterReload.conversations);

    assert.equal(runCca(root, ["verify"]).status, 0);
    const rebuilt = runCca(root, ["rebuild", "--output-db", path.join(root, "rebuilt.sqlite3")]);
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    await page.screenshot({ path: path.join(evidenceDir, "m2-e2e-live-fixture.png"), fullPage: false });
    await second.close();
    await page.close();
    await popup.close();
    void UUID_1;
  } finally {
    await context.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
    await harness.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
