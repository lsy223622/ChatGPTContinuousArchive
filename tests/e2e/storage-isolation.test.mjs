// F-04 browser evidence: chrome.storage.local is restricted to trusted
// extension contexts, so a content script on the synthetic page cannot read the
// bearer token even though it has a chrome.storage API object.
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
  sleep,
} from "../integration/helpers/python-services.mjs";

test("browser E2E: content script cannot read the token-bearing storage key", { timeout: 120_000 }, async () => {
  const root = path.join(scratchRoot, `e2e-storage-${process.pid}-${Date.now()}`);
  rmSync(root, { recursive: true, force: true });
  const archive = initArchive(root);
  const server = startArchive(root);
  const harness = startHarness();
  const { baseUrl } = await server.ready;
  const { baseUrl: harnessUrl } = await harness.ready;
  const extensionPath = path.join(extensionDistDir, "dev");
  const userDataDir = path.join(root, "browser-profile");
  mkdirSync(userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(userDataDir, {
    locale: "en-US",
    headless: false,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--no-sandbox",
      "--no-proxy-server",
    ],
  });

  try {
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: 20_000 });
    const extensionId = new URL(worker.url()).host;
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    await popup.fill("#server-url", baseUrl);
    await popup.fill("#pairing-code", archive.pairingCode);
    await popup.click("#pair-button");
    await popup.waitForFunction(
      () => /Paired/i.test(document.querySelector("#status-line")?.textContent ?? ""),
      null,
      { timeout: 20_000 },
    );
    await popup.waitForFunction(async () => { const r = await chrome.runtime.sendMessage({ type: "cca.status" }); return r && r.ok === true && r.status && r.status.paired === true && r.status.security_state === "ok"; }, null, { timeout: 10_000 });
    await sleep(300);
    // Positive control: the trusted popup can read the stored token.
    await popup.waitForFunction(
      async () => {
        const stored = await chrome.storage.local.get("cca.config.v1");
        return Boolean(stored["cca.config.v1"] && stored["cca.config.v1"].token);
      },
      null,
      { timeout: 10_000 },
    );
    const popupStorage = await popup.evaluate(async () => {
      const stored = await chrome.storage.local.get("cca.config.v1");
      const config = stored["cca.config.v1"];
      return { hasKey: Boolean(config), tokenLength: typeof config?.token === "string" ? config.token.length : 0 };
    });
    assert.equal(popupStorage.hasKey, true);
    assert.equal(popupStorage.tokenLength > 0, true);

    const page = await context.newPage();
    const contexts = [];
    const cdp = await context.newCDPSession(page);
    cdp.on("Runtime.executionContextCreated", (event) => contexts.push(event.context));
    await cdp.send("Runtime.enable");
    await page.goto(`${harnessUrl}/?tab=storage-iso`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#app[data-cca-conversation]");
    await sleep(2000);

    const contentContexts = contexts.filter(
      (entry) =>
        entry.auxData &&
        entry.auxData.isDefault === false &&
        entry.auxData.type === "isolated" &&
        typeof entry.origin === "string" &&
        entry.origin.startsWith("chrome-extension://") &&
        !entry.name.startsWith("__playwright_"),
    );
    assert.ok(contentContexts.length > 0, "content-script isolated world was not found");
    let value = null;
    for (const candidate of contentContexts.slice().reverse()) {
      try {
        const result = await cdp.send("Runtime.evaluate", {
          contextId: candidate.id,
          expression: `(async () => {
            const api = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
            if (!api) return { hasStorage: false, keys: [] };
            try {
              const stored = await api.get("cca.config.v1");
              return { hasStorage: true, keys: Object.keys(stored || {}) };
            } catch (error) {
              return { hasStorage: true, error: String(error) };
            }
          })()`,
          awaitPromise: true,
          returnByValue: true,
        });
        value = result.result && result.result.value;
        if (value) break;
      } catch {
        // A navigation may have destroyed an earlier isolated context; try the
        // next (most recent) one.
      }
    }
    assert.ok(value, "could not evaluate in the content-script world");
    assert.equal(value.hasStorage, true, "content script should still have the storage API object");
    assert.equal(
      Object.prototype.hasOwnProperty.call(value, "keys") &&
        value.keys.includes("cca.config.v1"),
      false,
      "content script must not read the config/token key",
    );

    const mainContexts = contexts.filter((entry) => entry.auxData && entry.auxData.isDefault === true);
    for (const candidate of mainContexts.slice().reverse()) {
      try {
        const main = await cdp.send("Runtime.evaluate", {
          contextId: candidate.id,
          expression: "typeof chrome !== 'undefined' && !!(chrome.storage && chrome.storage.local)",
          returnByValue: true,
        });
        assert.equal(main.result?.value, false, "ordinary page JS has no extension storage access");
        break;
      } catch {
        // stale execution context from an earlier navigation
      }
    }
    await popup.close();
    await page.close();
  } finally {
    await context.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
    await harness.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
