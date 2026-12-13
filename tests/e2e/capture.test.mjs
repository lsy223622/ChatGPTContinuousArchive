// Browser end-to-end: real Chromium loads the unpacked dev extension, the
// content script observes the synthetic chat page's real DOM, the MV3 service
// worker persists the outbox, and the Python service archives it.
//
// Chromium/Chrome only load unpacked extensions in headed mode (and Playwright's
// headless shell has no extension support), so this test opens a real browser
// window. On Linux CI run it under xvfb-run. It is skipped nowhere silently: if
// the browser or extension cannot start, the test fails with diagnostics.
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
  postJson,
  waitFor,
  sleep,
} from "../integration/helpers/python-services.mjs";

const extensionPath = path.join(extensionDistDir, "dev");
const evidenceDir = path.join(scratchRoot, "evidence");

function readTree(dir) {
  const files = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else files.push(full);
    }
  };
  visit(dir);
  return files;
}

test("browser E2E: real MV3 extension captures the synthetic page through an outage", { timeout: 180_000 }, async () => {
  mkdirSync(evidenceDir, { recursive: true });
  const root = path.join(scratchRoot, `e2e-${process.pid}-${Date.now()}`);
  rmSync(root, { recursive: true, force: true });
  const archive = initArchive(root);
  let server = startArchive(root);
  const harness = startHarness();
  let { baseUrl, port } = await server.ready;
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

  let popup = null;
  try {
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: 20_000 });
    const extensionId = new URL(worker.url()).host;
    assert.match(extensionId, /^[a-p]{32}$/);

    popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    await popup.waitForSelector("#pairing-form", { timeout: 10_000 });
    const popupTitle = await popup.title();
    assert.ok(popupTitle.length > 0);

    // Drive the real popup UI: type the loopback URL and one-time code, click
    // Pair, then enable capture. This exercises the same path a user takes.
    await popup.fill("#server-url", baseUrl);
    await popup.fill("#pairing-code", archive.pairingCode);
    await popup.click("#pair-button");
    await popup.waitForFunction(
      () => /Paired/i.test(document.querySelector("#status-line")?.textContent ?? ""),
      null,
      { timeout: 20_000 },
    );
    if (!(await popup.isChecked("#capture-toggle"))) {
      await popup.check("#capture-toggle");
    }
    await popup.waitForFunction(
      () => /capturing/i.test(document.querySelector("#status-line")?.textContent ?? ""),
      null,
      { timeout: 20_000 },
    );

    const bgStatus = async () => {
      const response = await popup.evaluate(async () => chrome.runtime.sendMessage({ type: "cca.status" }));
      assert.equal(response.ok, true, JSON.stringify(response));
      return response.status;
    };
    const token = await popup.evaluate(async () => {
      const stored = await chrome.storage.local.get("cca.config.v1");
      return stored["cca.config.v1"]?.token ?? null;
    });
    assert.ok(token, "extension storage must contain the paired token");
    const archiveStatus = async () => {
      const result = await getJson(`${baseUrl}/v1/status`, { authorization: `Bearer ${token}` });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      return result.json;
    };

    const page = await context.newPage();
    await page.goto(`${harnessUrl}/?tab=e2e`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#app[data-cca-conversation]", { timeout: 15_000 });
    await waitFor(
      async () => {
        const status = await archiveStatus();
        return status.conversations >= 1 && status.message_nodes >= 1;
      },
      { label: "first browser conversation + message to reach the archive", timeoutMs: 30_000 },
    );
    const initial = await archiveStatus();
    assert.ok(initial.conversations >= 1);
    assert.ok(initial.message_nodes >= 1);
    assert.equal(initial.asset_refs.referenced_only, 0);

    const control = async (command, args = {}) => {
      const response = await postJson(`${harnessUrl}/control/command`, { tab: "e2e", command, args });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      return response.json;
    };

    // Streaming: five full-text updates then settle on the real DOM.
    await control("append_user_message", { id: "e2e-m1", text: "Synthetic browser question" });
    await control("start_assistant_message", { id: "e2e-m2", parent_id: "e2e-m1" });
    const partials = [
      "Synthetic browser answer one",
      "Synthetic browser answer one two",
      "Synthetic browser answer one two three",
      "Synthetic browser answer one two three four",
      "Synthetic browser final answer",
    ];
    for (let index = 0; index < partials.length; index += 1) {
      await control("update_assistant_message", { id: "e2e-m2", text: partials[index] });
      await page.waitForFunction(
        (expected) => {
          const node = document.querySelector('[data-message-id="e2e-m2"] [data-cca-text]');
          return node && node.textContent === expected;
        },
        partials[index],
        { timeout: 10_000 },
      );
      // The content script intentionally debounces DOM mutations (600 ms); leave
      // a visible window between streamed updates so each full-text version is a
      // separate observation, as a real streaming UI would produce.
      await sleep(900);
    }
    await control("settle_assistant_message", { id: "e2e-m2" });
    const beforeVersions = initial.message_versions;
    await waitFor(async () => (await archiveStatus()).message_versions >= beforeVersions + 5, {
      label: "five streamed versions in the archive",
      timeoutMs: 30_000,
    });
    await control("attach_reference", { message_id: "e2e-m1", asset_key: "hello-text" });
    await waitFor(async () => (await archiveStatus()).asset_refs.referenced_only >= 1, {
      label: "referenced-only asset registration",
      timeoutMs: 20_000,
    });
    const withAsset = await archiveStatus();
    assert.equal(withAsset.asset_refs.verified_blob, 0, "a DOM reference must not be reported as backed up");

    // F-04/F-01 browser check: toggling capture off must stop new observations,
    // and re-enabling must scan the still-open page and recover the missed DOM.
    const beforeToggle = await archiveStatus();
    await popup.uncheck("#capture-toggle");
    await popup.waitForFunction(
      () => /capture is off/i.test(document.querySelector("#status-line")?.textContent ?? ""),
      null,
      { timeout: 20_000 },
    );
    await control("append_user_message", { id: "e2e-paused-1", text: "Synthetic message while capture is off" });
    await sleep(1500);
    const whilePaused = await archiveStatus();
    assert.equal(whilePaused.message_nodes, beforeToggle.message_nodes, "capture off must not add nodes");

    await popup.check("#capture-toggle");
    await popup.waitForFunction(
      () => /capturing/i.test(document.querySelector("#status-line")?.textContent ?? ""),
      null,
      { timeout: 20_000 },
    );
    await waitFor(async () => (await archiveStatus()).message_nodes > beforeToggle.message_nodes, {
      label: "capture re-enable to scan the unchanged page",
      timeoutMs: 30_000,
    });

    await page.screenshot({ path: path.join(evidenceDir, "m1-e2e-fake-page.png"), fullPage: false });
    // The popup renders on open/actions; reload it so the evidence screenshot
    // reflects the drained outbox rather than the pairing-time snapshot.
    await popup.reload();
    await popup.waitForFunction(
      () => /Paired/i.test(document.querySelector("#status-line")?.textContent ?? ""),
      null,
      { timeout: 20_000 },
    );
    await popup.waitForFunction(
      () => (document.querySelector("#last-durable")?.textContent ?? "never") !== "never",
      null,
      { timeout: 20_000 },
    );
    await popup.screenshot({ path: path.join(evidenceDir, "m1-e2e-popup.png"), fullPage: false });

    // Reload must not duplicate or lose already archived messages.
    const beforeReload = await archiveStatus();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#app[data-cca-conversation]", { timeout: 15_000 });
    await sleep(1500);
    const afterReload = await archiveStatus();
    assert.equal(afterReload.conversations, beforeReload.conversations);
    assert.equal(afterReload.message_nodes, beforeReload.message_nodes);
    assert.ok(afterReload.events >= beforeReload.events);

    // Daemon outage: stop the service, create three messages, restart.
    await server.stop();
    await control("append_user_message", { id: "e2e-off-1", text: "Synthetic offline question" });
    await control("start_assistant_message", { id: "e2e-off-2", parent_id: "e2e-off-1" });
    await control("update_assistant_message", { id: "e2e-off-2", text: "Synthetic offline answer" });
    await control("settle_assistant_message", { id: "e2e-off-2" });
    await waitFor(async () => (await bgStatus()).pending >= 2, {
      label: "outbox to hold events while the service is down",
      timeoutMs: 30_000,
    });
    const offline = await bgStatus();
    assert.equal(offline.paired, true);

    server = startArchive(root, { port });
    ({ baseUrl } = await server.ready);
    await sleep(6500); // persisted exponential backoff is 5s at this point
    const flushed = await popup.evaluate(async () => chrome.runtime.sendMessage({ type: "cca.flush" }));
    assert.equal(flushed.ok, true, JSON.stringify(flushed));
    await waitFor(async () => (await bgStatus()).pending === 0, {
      label: "outbox drained after the service came back",
      timeoutMs: 30_000,
    });
    const recovered = await archiveStatus();
    assert.ok(recovered.events > afterReload.events, "offline events must arrive after recovery");
    assert.ok(recovered.message_nodes > afterReload.message_nodes);

    const verify = runCca(root, ["verify"]);
    assert.equal(verify.status, 0, JSON.stringify(verify.json?.errors ?? verify.json));
    assert.deepEqual(verify.json.errors, []);
    const render = runCca(root, ["render"]);
    assert.equal(render.status, 0, JSON.stringify(render.json));
    const markdownFiles = readTree(path.join(root, "views", "markdown"));
    assert.ok(markdownFiles.length >= 1);
    const markdown = markdownFiles.map((file) => readFileSync(file, "utf8")).join("\n");
    assert.match(markdown, /visible_dom_only/);
    assert.match(markdown, /Synthetic browser final answer/);
    assert.match(markdown, /ChatGPT|assistant/i);
    assert.match(markdown, /仅引用|referenced only/i);
    assert.match(markdown, /最近快照|observed_at|first_seen_at|last_seen_at/);
  } finally {
    if (popup) await popup.close().catch(() => undefined);
    await context.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
    await harness.stop().catch(() => undefined);
    // Keep the evidence screenshots; delete the rest of the synthetic archive.
    rmSync(root, { recursive: true, force: true });
  }
});
