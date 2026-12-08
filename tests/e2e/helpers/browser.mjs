// Launch the installed Edge/Chromium with the unpacked dev extension and attach
// Playwright over CDP.
//
// Why not `chromium.launchPersistentContext`? The Windows dev sandbox blocks
// anonymous pipes, and Playwright's default transport is `--remote-debugging-pipe`
// (child_process spawn EPERM). Launching the browser ourselves with
// `--remote-debugging-port` and connecting over TCP avoids that restriction and
// is also a legitimate reproducible E2E setup on a normal developer machine.
import { chromium } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { scratchEnv } from "../../../scripts/scratch.mjs";
import path from "node:path";
import process from "node:process";

export function findBrowserExecutable() {
  const candidates = [
    process.env.CCA_BROWSER_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "No Chromium/Edge executable found. Set CCA_BROWSER_PATH to a Chromium binary that supports --load-extension.",
  );
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return await response.json();
    } catch {
      // browser still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`CDP endpoint on 127.0.0.1:${port} did not become ready`);
}

async function listTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error(`/json/list HTTP ${response.status}`);
  return response.json();
}

export async function waitForExtensionId(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(port);
      const extensionTarget = targets.find((target) => typeof target.url === "string" && target.url.startsWith("chrome-extension://"));
      if (extensionTarget) return new URL(extensionTarget.url).host;
    } catch {
      // CDP not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

export function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

export async function launchExtensionBrowser({ extensionPath, startUrl, headless = true, timeoutMs = 30_000 }) {
  const executable = findBrowserExecutable();
  const cdpPort = await freePort();
  const userDataDir = mkdtempSync(path.join(scratchEnv().TMP, "cca-e2e-profile-"));
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`,
    `--remote-debugging-port=${cdpPort}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-features=Translate,OptimizationHints,MediaRouter",
    "--no-sandbox",
    "--disable-gpu",
  ];
  if (headless) args.unshift("--headless=new");
  args.push(startUrl);

  const child = spawn(executable, args, {
    stdio: "ignore",
    windowsHide: true,
    detached: process.platform !== "win32",
  });

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  try {
    await waitForCdp(cdpPort, timeoutMs);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    return {
      browser,
      cdpPort,
      userDataDir,
      executable,
      child,
      async close() {
        try {
          await browser.close();
        } catch {
          // ignore
        }
        killProcessTree(child.pid);
        if (!exited) {
          const deadline = Date.now() + 5000;
          while (!exited && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        try {
          rmSync(userDataDir, { recursive: true, force: true });
        } catch {
          // profile can stay if the browser is still shutting down
        }
      },
    };
  } catch (error) {
    killProcessTree(child.pid);
    throw error;
  }
}

export async function findPageFor(context, urlPrefix, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const page of context.pages()) {
      if (page.url().startsWith(urlPrefix)) return page;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`no page for ${urlPrefix} appeared`);
}
