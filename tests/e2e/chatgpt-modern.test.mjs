// M2.4 browser E2E: modern ChatGPT turn DOM (two mounted mains, hidden old
// swipe page, user/assistant split, DIL rich content) through the real extension.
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
} from "../integration/helpers/python-services.mjs";

const extensionPath = path.join(extensionDistDir, "dev");

function events(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".json")) files.push(full);
    }
  };
  walk(path.join(root, "events"));
  return files.map((file) => JSON.parse(readFileSync(file, "utf8")));
}

test("browser E2E: modern turn DOM captures active chat and ignores hidden swipe main", { timeout: 120_000 }, async () => {
  const root = path.join(scratchRoot, `e2e-modern-${process.pid}-${Date.now()}`);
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
    await page.goto(`${harnessUrl}/chatgpt-style?mode=modern`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("main[data-app-shell-main-surface]", { state: "attached" });
    await page.waitForFunction(() => [...document.querySelectorAll("main[data-app-shell-main-surface]")].some((main) => main.getClientRects().length > 0), null, { timeout: 20_000 });
    await waitFor(async () => (await archiveStatus()).conversations >= 1, {
      label: "modern conversation archived",
      timeoutMs: 30_000,
    });
    await waitFor(async () => (await archiveStatus()).message_nodes >= 2, {
      label: "modern user/assistant messages archived",
      timeoutMs: 30_000,
    });
    const raw = events(root);
    const active = raw.filter((event) => event.event_type === "message_observed");
    assert.ok(active.some((event) => event.payload.text.includes("Synthetic live question")));
    assert.ok(active.some((event) => event.payload.text.includes("Synthetic live answer")));
    assert.equal(
      active.some((event) => event.payload.text.includes("Hidden old synthetic")),
      false,
      "hidden swipe main must not be archived",
    );

    // Rich DIL-style content in the modern selection wrapper.
    await page.evaluate(() => {
      window.__chatgptFixture.setConversation({
        id: "11111111-1111-4111-8111-111111111111",
        title: "Modern rich synthetic conversation",
        messages: [
          { id: "modern-user-rich", role: "user", text: "Synthetic rich question" },
          {
            id: "modern-assistant-rich",
            role: "assistant",
            text: "Synthetic rich answer",
            code: "const synthetic = true;",
            language: "js",
            table: [["Synthetic A", "Synthetic B"], ["1", "2"]],
            list: ["Synthetic item one", "Synthetic item two"],
            image: { alt: "synthetic modern chart", mime: "image/png", size: 12 },
          },
        ],
      });
    });
    await waitFor(
      () => events(root).some((event) => event.event_type === "message_observed" && event.payload.text.includes("Synthetic rich answer")),
      { label: "modern rich assistant archived", timeoutMs: 30_000 },
    );
    const rich = events(root).find(
      (event) => event.event_type === "message_observed" && event.payload.text.includes("Synthetic rich answer"),
    );
    assert.ok(rich);
    assert.ok(Array.isArray(rich.payload.structure));
    const kinds = rich.payload.structure.map((block) => block.kind);
    assert.ok(kinds.includes("code"));
    assert.ok(kinds.includes("table"));
    assert.ok(kinds.includes("list"));
    assert.equal(rich.payload.text.includes("Synthetic item one"), true);
    assert.equal(runCca(root, ["verify"]).status, 0);
    const beforeRebuild = await archiveStatus();
    const rebuilt = runCca(root, ["rebuild", "--output-db", path.join(root, "rebuilt.sqlite3")]);
    assert.equal(rebuilt.status, 0);
    const counts = rebuilt.json?.counts ?? rebuilt.json ?? {};
    for (const field of ["conversations", "message_nodes", "message_versions", "events"]) {
      if (counts[field] !== undefined) assert.equal(counts[field], beforeRebuild[field], `rebuilt ${field} differs`);
    }
  } finally {
    await context.close().catch(() => undefined);
    await harness.stop().catch(() => undefined);
    await server.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
