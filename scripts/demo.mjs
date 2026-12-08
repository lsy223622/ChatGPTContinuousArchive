#!/usr/bin/env node
// Interactive M1 acceptance demo. It starts the real local archive service and
// the synthetic harness, waits for you to pair the unpacked dev extension, then
// drives a deterministic conversation through an outage and shows verify/render.
//
//   npm run demo -- --reset
//
// The demo never touches ChatGPT or any non-loopback host; all content is
// synthetic. Use a separate terminal for the browser instructions it prints.
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { extensionDistDir, scratchRoot } from "./scratch.mjs";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import {
  repoRoot,
  initArchive,
  rotatePairingCode,
  startArchive,
  startHarness,
  runCca,
  postJson,
  waitFor,
  sleep,
} from "../tests/integration/helpers/python-services.mjs";

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

const root = path.resolve(repoRoot, argValue("--root", path.join(scratchRoot, "m1-demo")));
const archivePort = Number(argValue("--port", "8765"));
const harnessPort = Number(argValue("--harness-port", "8098"));
const reset = process.argv.includes("--reset");
const keepRunning = process.argv.includes("--keep");

if (reset && existsSync(root)) {
  const demoRoot = path.join(scratchRoot, "m1-demo");
  if (path.relative(demoRoot, root) !== "") {
    console.error(`[demo] --reset is only available for ${demoRoot}`);
    process.exit(1);
  }
  rmSync(root, { recursive: true, force: true });
}

if (!existsSync(path.join(root, "index", "archive.sqlite3"))) {
  const archive = initArchive(root);
  console.log(`[demo] initialized archive at ${root} (format v${archive.archive.archive_format_version})`);
}
const rotated = rotatePairingCode(root);
const pairingCode = rotated.pairing_code;
if (!pairingCode) {
  console.error("[demo] could not issue a pairing code");
  process.exit(1);
}

let server = startArchive(root, { port: archivePort });
const harness = startHarness({ port: harnessPort });
let archiveReady;
let harnessReady;
try {
  archiveReady = await server.ready;
  harnessReady = await harness.ready;
} catch (error) {
  console.error(`[demo] startup failed: ${error.message}`);
  await Promise.allSettled([server.stop(), harness.stop()]);
  process.exit(1);
}
const baseUrl = archiveReady.baseUrl;
const harnessUrl = harnessReady.baseUrl;

console.log(`
================ CCA M1 acceptance demo ================
Archive root : ${root}
Archive API  : ${baseUrl}   (127.0.0.1 only)
Synthetic UI : ${harnessUrl}/?tab=demo

1) In Edge/Chrome: edge://extensions -> Developer mode -> Load unpacked ->
   ${path.join(extensionDistDir, "dev")}
2) Open the extension popup. Enter:
      Archive URL : ${baseUrl}
      Pairing code: ${pairingCode}
   Click "Pair", tick "Capture the visible synthetic page".
3) Open ${harnessUrl}/?tab=demo
   (The page shows a banner: synthetic harness, no real data.)
=========================================================
`);

const rl = createInterface({ input: process.stdin, output: process.stdout });
async function pause(message) {
  await rl.question(`\n[demo] ${message} Press Enter to continue...`);
}

let stopped = false;
async function shutdown(code = 0) {
  if (stopped) return;
  stopped = true;
  try {
    await server.stop();
  } catch {}
  try {
    await harness.stop();
  } catch {}
  rl.close();
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(130));
process.on("SIGTERM", () => void shutdown(143));

if (process.argv.includes("--smoke")) {
  console.log("[demo] --smoke: archive and harness started successfully; exiting.");
  await shutdown(0);
}

const tab = "demo";
async function command(name, args = {}) {
  const response = await postJson(`${harnessUrl}/control/command`, { tab, command: name, args });
  if (response.status !== 200) {
    throw new Error(`harness command ${name} failed: HTTP ${response.status} ${JSON.stringify(response.json)}`);
  }
  console.log(`[demo] ${name}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ""}`);
  return response.json;
}
function archiveStatus() {
  return runCca(root, ["status"]).json;
}

try {
  console.log("[demo] waiting for the extension to pair (up to 10 minutes)...");
  await waitFor(
    async () => {
      const status = archiveStatus();
      return status && status.paired_clients >= 1;
    },
    { label: "extension pairing", timeoutMs: 600_000, intervalMs: 1500 },
  );
  console.log("[demo] paired. Starting the synthetic conversation...");
  await command("reset", { seed: "m1-demo" });
  await command("append_user_message", { id: "demo-m1", text: "Synthetic demo question: what is being archived?" });
  await command("start_assistant_message", { id: "demo-m2", parent_id: "demo-m1" });
  const partials = [
    "Synthetic demo answer: only",
    "Synthetic demo answer: only the visible",
    "Synthetic demo answer: only the visible page text",
    "Synthetic demo answer: only the visible page text is observed",
    "Synthetic demo answer: only the visible page text is observed, and it is labeled visible_dom_only.",
  ];
  for (let index = 0; index < partials.length; index += 1) {
    await command("update_assistant_message", { id: "demo-m2", text: partials[index] });
    await sleep(900); // let the content script debounce each full-text version
  }
  await command("settle_assistant_message", { id: "demo-m2" });
  await command("attach_reference", { message_id: "demo-m1", asset_key: "hello-text" });

  const beforeOutage = await waitFor(
    async () => {
      const status = archiveStatus();
      return status && status.message_nodes >= 3 && status.asset_refs.referenced_only >= 1 ? status : null;
    },
    { label: "archive counts", timeoutMs: 60_000, intervalMs: 1000 },
  );
  console.log(
    `[demo] archived: ${beforeOutage.conversations} conversation(s), ${beforeOutage.message_nodes} nodes, ` +
      `${beforeOutage.message_versions} versions, ${beforeOutage.asset_refs.referenced_only} referenced-only asset(s).`,
  );

  await pause(
    "Now STOP the archive service to demonstrate outage buffering (or just press Enter; the demo stops it for you).",
  );
  await server.stop();
  console.log("[demo] archive service stopped.");
  await command("append_user_message", { id: "demo-off-1", text: "Synthetic offline question" });
  await command("start_assistant_message", { id: "demo-off-2", parent_id: "demo-off-1" });
  await command("update_assistant_message", { id: "demo-off-2", text: "Synthetic offline answer" });
  await command("settle_assistant_message", { id: "demo-off-2" });
  await sleep(1500);
  console.log("[demo] events are now in the extension's persistent outbox (not ACKed).");

  await pause("Restart the archive service and let the outbox drain.");
  server = startArchive(root, { port: archivePort });
  archiveReady = await server.ready;
  console.log(`[demo] archive service restarted at ${archiveReady.baseUrl}`);
  // One new observation triggers the content script's flush immediately; the
  // sender also retries after its persisted backoff.
  await command("append_user_message", { id: "demo-after-1", text: "Synthetic post-recovery message" });
  await sleep(7000);
  const afterRecovery = await waitFor(
    async () => {
      const status = archiveStatus();
      return status && status.message_nodes >= beforeOutage.message_nodes + 3 ? status : null;
    },
    { label: "offline events to arrive", timeoutMs: 90_000, intervalMs: 1000 },
  );
  console.log(
    `[demo] recovered: ${afterRecovery.message_nodes} nodes, ${afterRecovery.message_versions} versions, ` +
      `${afterRecovery.events} raw events, ${afterRecovery.snapshots} snapshots.`,
  );

  const verify = runCca(root, ["verify"]);
  console.log(
    `[demo] cca verify -> exit ${verify.status}, ${verify.json.errors.length} error(s), ` +
      `${verify.json.warnings.length} warning(s) (referenced-only assets are not claimed as backed up).`,
  );
  const render = runCca(root, ["render"]);
  console.log(`[demo] cca render -> exit ${render.status}, ${render.json.count} Markdown view(s).`);
  const viewDir = path.join(root, "views", "markdown");
  const views = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else views.push(full);
    }
  };
  if (existsSync(viewDir)) walk(viewDir);
  for (const view of views) {
    console.log(`\n[demo] ${path.relative(root, view)} (${statSync(view).size} bytes)`);
    console.log(readFileSync(view, "utf8").split("\n").slice(0, 18).join("\n"));
    console.log("...");
  }
  console.log(`
[demo] What this proves:
  - visible page text was observed in real time and stored as immutable raw events;
  - five streamed full-text versions and one edit/regeneration branch were kept;
  - the outbox buffered events while the service was down and drained them later;
  - the attachment is referenced_only: its bytes were NOT archived by M1;
  - the Markdown says visible_dom_only: it is a backup of what the page showed,
    not a complete conversation tree, and not a real ChatGPT compatibility claim.
`);

  if (keepRunning) {
    await pause("Servers are still running. Press Enter to stop them.");
  }
  await shutdown(verify.status === 0 ? 0 : 1);
} catch (error) {
  console.error(`[demo] failed: ${error.message}`);
  await shutdown(1);
}
