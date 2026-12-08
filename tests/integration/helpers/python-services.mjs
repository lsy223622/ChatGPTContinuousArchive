// Shared helpers for spawning the real Python components from Node tests.
// Important sandbox constraint: Node must not capture a child's stdout/stderr
// through pipes here (the Windows sandbox blocks anonymous pipes). Children are
// spawned with stdio:"ignore", and all results are exchanged through files or
// HTTP. This helper is used by both integration and browser E2E tests.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { scratchEnv, scratchRoot } from "../../../scripts/scratch.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function pythonPath(...extra) {
  const parts = [
    path.join(repoRoot, "services", "archive", "src"),
    path.join(repoRoot, "tests", "harness"),
    ...extra,
  ];
  if (process.env.PYTHONPATH) parts.push(process.env.PYTHONPATH);
  return parts.join(path.delimiter);
}

export function baseEnv(extra = {}) {
  return { ...scratchEnv(), PYTHONPATH: pythonPath(), ...extra };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(check, { timeoutMs = 20_000, intervalMs = 100, label = "condition" } = {}) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : "";
  throw new Error(`timeout after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

export function readPortFile(file) {
  const text = readFileSync(file, "utf8").trim();
  if (!text) throw new Error(`empty port file ${file}`);
  if (text.startsWith("{")) {
    const parsed = JSON.parse(text);
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0) throw new Error(`invalid port in ${file}`);
    return port;
  }
  const match = text.match(/(\d{2,5})\s*$/);
  if (!match) throw new Error(`cannot parse port file ${file}: ${text}`);
  return Number(match[1]);
}

export async function waitForHttp(url, options = {}) {
  return waitFor(
    async () => {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    },
    { timeoutMs: 20_000, label: url, ...options },
  );
}

export function runPython(args, { timeoutMs = 60_000, env = {} } = {}) {
  const result = spawnSync("python", args, {
    cwd: repoRoot,
    env: baseEnv(env),
    stdio: "ignore",
    timeout: timeoutMs,
  });
  return { status: result.status, error: result.error };
}

export function runCca(root, args, { env = {} } = {}) {
  const outFile = path.join(root, ".tmp", `cca-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  mkdirSync(path.dirname(outFile), { recursive: true });
  const result = runPython(["-m", "cca", ...args, "--root", root, "--json-out", outFile], { env });
  let json = null;
  if (existsSync(outFile)) {
    try {
      json = JSON.parse(readFileSync(outFile, "utf8"));
    } catch (error) {
      throw new Error(`cannot parse CLI JSON at ${outFile}: ${error.message}`);
    }
    rmSync(outFile, { force: true });
  }
  return { ...result, json };
}

export function initArchive(root, { force = false } = {}) {
  mkdirSync(root, { recursive: true });
  const outFile = path.join(root, "state", "init.json");
  mkdirSync(path.dirname(outFile), { recursive: true });
  const args = ["-m", "cca", "init", "--root", root, "--json-out", outFile];
  if (force) args.push("--force");
  const result = runPython(args);
  if (result.status !== 0) {
    throw new Error(`cca init failed with exit ${result.status}`);
  }
  if (!existsSync(outFile)) throw new Error(`cca init did not write ${outFile}`);
  const json = JSON.parse(readFileSync(outFile, "utf8"));
  return { root, archive: json, pairingCode: json.pairing_code };
}

export function rotatePairingCode(root) {
  const outFile = path.join(root, "state", "pair.json");
  const result = runPython(["-m", "cca", "pair", "--root", root, "--rotate", "--json-out", outFile]);
  if (result.status !== 0) throw new Error(`cca pair --rotate failed with exit ${result.status}`);
  return JSON.parse(readFileSync(outFile, "utf8"));
}

export function startArchive(root, { env = {}, port: requestedPort = 0 } = {}) {
  const portFile = path.join(root, "state", "port.txt");
  rmSync(portFile, { force: true });
  const child = spawn(
    "python",
    ["-m", "cca", "serve", "--root", root, "--port", String(requestedPort), "--port-file", portFile],
    { cwd: repoRoot, env: baseEnv(env), stdio: "ignore", windowsHide: true },
  );
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const ready = (async () => {
    const port = await waitForFile(portFile, { label: `archive port file ${portFile}` });
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHttp(`${baseUrl}/v1/health`, { label: "archive health" });
    return { port, baseUrl };
  })();
  return {
    child,
    ready,
    async stop() {
      if (exited) return;
      child.kill();
      const deadline = Date.now() + 10_000;
      while (!exited && Date.now() < deadline) await sleep(50);
      if (!exited) {
        child.kill("SIGKILL");
        await sleep(200);
      }
    },
  };
}

export function startHarness({ env = {}, root, port: requestedPort = 0 } = {}) {
  const scratch = root ?? scratchRoot;
  mkdirSync(scratch, { recursive: true });
  const portFile = path.join(scratch, `harness-port-${process.pid}-${Date.now()}.txt`);
  rmSync(portFile, { force: true });
  const child = spawn("python", ["-m", "harness", "--port", String(requestedPort), "--port-file", portFile], {
    cwd: repoRoot,
    env: baseEnv(env),
    stdio: "ignore",
    windowsHide: true,
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const ready = (async () => {
    const port = await waitForFile(portFile, { label: `harness port file ${portFile}` });
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHttp(`${baseUrl}/health`, { label: "harness health" });
    return { port, baseUrl };
  })();
  return {
    child,
    ready,
    async stop() {
      if (exited) return;
      child.kill();
      const deadline = Date.now() + 10_000;
      while (!exited && Date.now() < deadline) await sleep(50);
      if (!exited) {
        child.kill("SIGKILL");
        await sleep(200);
      }
      rmSync(portFile, { force: true });
    },
  };
}

export async function waitForFile(file, { timeoutMs = 20_000, label } = {}) {
  return waitFor(() => existsSync(file) && readPortFile(file), {
    timeoutMs,
    label: label ?? file,
  });
}

export async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json, headers: response.headers };
}

export async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json };
}

export async function pairClient(baseUrl, pairingCode, { accountScope = "local-profile-test", clientName = "node-test" } = {}) {
  const result = await postJson(`${baseUrl}/v1/pair`, {
    pairing_code: pairingCode,
    client_name: clientName,
    account_scope: accountScope,
  });
  if (result.status !== 200 || !result.json?.token) {
    throw new Error(`pairing failed: HTTP ${result.status} ${JSON.stringify(result.json)}`);
  }
  return result.json;
}

export async function postEvents(baseUrl, token, events) {
  return postJson(`${baseUrl}/v1/events`, { schema_version: 1, extension_version: "test", events }, {
    authorization: `Bearer ${token}`,
  });
}
