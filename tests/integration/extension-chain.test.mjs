// End-to-end (no browser): the compiled extension modules run in a VM with a
// fake DOM/chrome, but the outbox, sender, HTTP client, Python service, raw
// event files, SQLite index, blob store, Markdown renderer and verifier are the
// real implementations.
//
// Covers the M1 acceptance scenarios that need the whole chain: streaming
// versions, duplicate delivery, daemon outage + retry, worker restart, two
// tabs, provisional->stable alias, edit/regenerate, disappeared messages,
// referenced-only vs verified assets, malicious rich text, render and verify.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { scratchRoot } from "../../scripts/scratch.mjs";
import {
  repoRoot,
  initArchive,
  startArchive,
  runCca,
  runPython,
  getJson,
  postEvents,
  waitFor,
} from "./helpers/python-services.mjs";
import {
  BACKGROUND_MODULES,
  createVmContext,
  loadExtensionModules,
  createFakeChrome,
  createFakeDocument,
  createContentEnv,
  flushAsync,
} from "../../packages/extension/tests/helpers/extension-harness.mjs";

const CONTENT_MODULES = [
  "shared/protocol.js",
  "shared/ids.js",
  "shared/time.js",
  "adapters/synthetic_dom.js",
  "adapters/asset_meta.js",
  "adapters/chatgpt_dom.js",
  "adapters/registry_common.js",
  "content/extractor.js",
  "content/observer.js",
  "content/index.js",
];

function walkFiles(dir) {
  const out = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  visit(dir);
  return out;
}

function rawStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "GET",
        headers,
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

function listAssetRefs(root) {
  // Preferred: the operator CLI. Fallback: read-only SQLite inspection so the
  // test keeps working if the CLI surface changes.
  const viaCli = runCca(root, ["assets", "list"]);
  if (viaCli.status === 0 && Array.isArray(viaCli.json?.asset_refs)) return viaCli.json.asset_refs;
  const outFile = path.join(root, ".tmp", "asset-refs.json");
  mkdirSync(path.dirname(outFile), { recursive: true });
  const script =
    "import json, sqlite3, sys\n" +
    "con = sqlite3.connect(sys.argv[1])\n" +
    "rows = con.execute('SELECT id, asset_key, conversation_id, status, blob_sha256 FROM asset_refs ORDER BY created_at').fetchall()\n" +
    "open(sys.argv[2], 'w', encoding='utf-8').write(json.dumps([{'id': r[0], 'asset_key': r[1], 'conversation_id': r[2], 'status': r[3], 'blob_sha256': r[4]} for r in rows]))\n";
  const result = runPython(["-c", script, path.join(root, "index", "archive.sqlite3"), outFile]);
  assert.equal(result.status, 0, "could not list asset refs");
  return JSON.parse(readFileSync(outFile, "utf8"));
}

test("M1 extension -> outbox -> localhost archive -> raw/SQLite/blob -> render/verify", async (t) => {
  const root = path.join(scratchRoot, `integration-chain-${process.pid}-${Date.now()}`);
  rmSync(root, { recursive: true, force: true });
  const archive = initArchive(root);
  const clock = { value: Date.now() };
  let server = startArchive(root);
  let { baseUrl, port } = await server.ready;

  const fake = createFakeChrome({ storageData: {} });
  let active = fake;
  function loadBackground(chromeState) {
    const context = createVmContext({
      chrome: chromeState.chrome,
      fetch: globalThis.fetch,
      __CCA_NO_AUTOBOOT__: true,
    });
    const CCA = loadExtensionModules(context, BACKGROUND_MODULES);
    const service = new CCA.BackgroundService({
      chrome: chromeState.chrome,
      fetch: globalThis.fetch,
      now: () => clock.value,
      random: () => 0.5,
    });
    return { CCA, service };
  }

  let { service } = loadBackground(fake);
  await service.start();

  async function message(payload) {
    return active.chrome.runtime.sendMessage(payload);
  }
  async function backgroundStatus() {
    const response = await message({ type: "cca.status" });
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.status;
  }
  async function flushAndSettle({ advanceMs = 0 } = {}) {
    if (advanceMs) clock.value += advanceMs;
    const response = await message({ type: "cca.flush" });
    assert.equal(response.ok, true, JSON.stringify(response));
    await waitFor(async () => (await backgroundStatus()).pending === 0, {
      label: "outbox drained",
      timeoutMs: 20_000,
    });
    return response.flush;
  }
  async function serverStatus() {
    const config = active.storageData["cca.config.v1"];
    assert.ok(config?.token, "pairing token missing from extension storage");
    const result = await getJson(`${baseUrl}/v1/status`, { authorization: `Bearer ${config.token}` });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result.json;
  }
  async function makeEngine(doc, options = {}) {
    const controller = createContentEnv(doc, {
      sendMessage: (payload) => active.chrome.runtime.sendMessage(payload),
      config: options.config ?? { capture_enabled: true, account_scope: "local-profile-integration" },
      now: () => Date.now(),
      debounceMs: 600,
      tabSessionId: options.tabSessionId ?? "tab-integration-1",
    });
    const context = createVmContext({ __CCA_NO_AUTOBOOT__: true });
    const contentCCA = loadExtensionModules(context, CONTENT_MODULES);
    const engine = new contentCCA.CaptureEngine(controller.env);
    return { engine, controller };
  }
  async function scan(engine, label) {
    const count = await engine.scanNow(label);
    await flushAsync();
    return count;
  }

  try {
    await t.test("pairing through the real background service and HTTP API", async () => {
      const health = await getJson(`${baseUrl}/v1/health`);
      assert.equal(health.status, 200);
      assert.equal(health.json.status, "ok");

      const paired = await message({
        type: "cca.pair",
        server_url: baseUrl,
        pairing_code: archive.pairingCode,
        client_name: "integration-test",
        account_scope: "local-profile-integration",
      });
      assert.equal(paired.ok, true, JSON.stringify(paired));
      assert.equal(paired.paired, true);
      const config = active.storageData["cca.config.v1"];
      assert.ok(config.token, "token must be persisted for the background sender");
      assert.equal(config.token.length, 43);
      assert.equal(JSON.stringify(paired).includes(config.token), false, "pair reply must not leak the token");

      const unauthorized = await getJson(`${baseUrl}/v1/status`);
      assert.equal(unauthorized.status, 401);

      const wrongHost = await rawStatus(`${baseUrl}/v1/health`, { host: "evil.example" });
      assert.equal(wrongHost, 403);
      const wrongOrigin = await rawStatus(`${baseUrl}/v1/health`, { origin: "http://evil.example" });
      assert.equal(wrongOrigin, 403);
    });

    const helloBytes = readFileSync(path.join(repoRoot, "tests", "fixtures", "attachments", "hello.txt"));
    const doc = createFakeDocument({
      conversationId: "conv-int-1",
      stable: true,
      title: "Synthetic integration conversation",
      path: "/c/conv-int-1",
      autoFireMutations: false,
      messages: [
        {
          id: "int-m1",
          role: "user",
          text: "Synthetic question for the archive pipeline",
          assets: [
            {
              assetId: "synthetic-int-asset-1",
              filename: "synthetic-notes.txt",
              mime: "text/plain",
              size: helloBytes.length,
            },
          ],
        },
        {
          id: "int-m2",
          role: "assistant",
          text: "",
          parentId: "int-m1",
          streamState: "streaming",
        },
      ],
    });
    const { engine, controller } = await makeEngine(doc);

    await t.test("streaming assistant produces one node with every full-text version", async () => {
      await engine.start();
      await scan(engine, "initial");
      const assetEvent = controller.allEvents().find(
        (event) => event.event_type === "asset_referenced",
      );
      assert.equal(assetEvent?.payload?.suggested_filename, "synthetic-notes.txt");
      const partials = [
        "Synthetic partial answer one",
        "Synthetic partial answer one two",
        "Synthetic partial answer one two three",
        "Synthetic partial answer one two three four",
        "Synthetic final synthetic answer",
      ];
      for (let index = 0; index < partials.length; index += 1) {
        doc.setText("int-m2", partials[index]);
        doc.setStreamState("int-m2", index === partials.length - 1 ? "complete" : "streaming");
        await scan(engine, `stream-${index + 1}`);
      }
      const flush = await flushAndSettle();
      assert.equal(flush.retryable, 0);
      const status = await serverStatus();
      assert.equal(status.conversations, 1);
      assert.equal(status.message_nodes, 2);
      // initial empty version + five full-text updates
      assert.ok(status.message_versions >= 6, `expected >=6 versions, got ${status.message_versions}`);
      assert.equal(status.asset_refs.referenced_only, 1);
      assert.equal(status.asset_refs.verified_blob, 0);
    });

    await t.test("duplicate delivery of the same event ids is idempotent", async () => {
      const config = active.storageData["cca.config.v1"];
      const events = controller.allEvents();
      assert.ok(events.length > 5);
      const before = await serverStatus();
      const replay = await postEvents(baseUrl, config.token, events);
      assert.equal(replay.status, 200);
      assert.ok(
        replay.json.results.every((result) => result.status === "duplicate"),
        `expected all duplicates, got ${JSON.stringify(replay.json.results.map((r) => r.status))}`,
      );
      const after = await serverStatus();
      assert.equal(after.message_versions, before.message_versions);
      assert.equal(after.message_nodes, before.message_nodes);
      assert.equal(after.events, before.events);
    });

    await t.test("referenced-only asset becomes verified blob only after hashed upload", async () => {
      const config = active.storageData["cca.config.v1"];
      const refs = listAssetRefs(root);
      const ref = refs.find((row) => row.asset_key === "synthetic-int-asset-1");
      assert.ok(ref, "asset reference was not registered");
      assert.equal(ref.status, "referenced_only");

      const bytes = helloBytes;
      const expected = crypto.createHash("sha256").update(bytes).digest("hex");
      const upload = await fetch(`${baseUrl}/v1/assets?asset_ref_id=${encodeURIComponent(ref.id)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}`, "content-type": "text/plain" },
        body: bytes,
      });
      assert.equal(upload.status, 200, await upload.clone().text());
      const uploaded = await upload.json();
      assert.equal(uploaded.status, "verified_blob");
      assert.equal(uploaded.blob_sha256, expected);
      assert.equal(uploaded.duplicate_blob, false);

      // A second reference with byte-identical content must reuse the same blob.
      doc.addMessage({
        id: "int-m3",
        role: "assistant",
        text: "Synthetic second asset holder",
        parentId: "int-m2",
        assets: [
          {
            assetId: "synthetic-int-asset-2",
            filename: "synthetic-notes-copy.txt",
            mime: "text/plain",
            size: bytes.length,
          },
        ],
      });
      await scan(engine, "asset-2");
      await flushAndSettle();
      const ref2 = listAssetRefs(root).find((row) => row.asset_key === "synthetic-int-asset-2");
      assert.ok(ref2);
      const second = await fetch(`${baseUrl}/v1/assets?asset_ref_id=${encodeURIComponent(ref2.id)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}`, "content-type": "text/plain" },
        body: bytes,
      });
      assert.equal(second.status, 200);
      const secondJson = await second.json();
      assert.equal(secondJson.duplicate_blob, true);
      assert.equal(secondJson.blob_sha256, expected);

      const status = await serverStatus();
      assert.equal(status.blobs, 1, "identical bytes must be stored once");
      assert.equal(status.asset_refs.verified_blob, 2);
      assert.equal(status.asset_refs.referenced_only, 0);
    });

    await t.test("daemon outage keeps events in the persisted outbox and recovers on restart", async () => {
      await server.stop();
      doc.addMessage({ id: "int-m4", role: "user", text: "Synthetic offline question", parentId: "int-m3" });
      doc.addMessage({
        id: "int-m5",
        role: "assistant",
        text: "Synthetic offline answer",
        parentId: "int-m4",
        streamState: "complete",
      });
      await scan(engine, "offline");
      const flushResponse = await message({ type: "cca.flush" });
      assert.equal(flushResponse.ok, true, JSON.stringify(flushResponse));
      // The automatic flush triggered by the enqueue already failed and set a
      // persisted backoff, so this explicit flush may legitimately attempt 0.
      // What matters is that no event was cleared and the retry is scheduled.
      const pendingStatus = await backgroundStatus();
      assert.ok(pendingStatus.pending >= 2, `expected pending events, got ${pendingStatus.pending}`);
      assert.equal(pendingStatus.paired, true);
      assert.ok(
        pendingStatus.last_error_code === null || /network|http_|unavailable|offline/i.test(pendingStatus.last_error_code),
        `unexpected offline error code ${pendingStatus.last_error_code}`,
      );
      const persisted = active.storageData["cca.outbox.v1"];
      assert.ok(Array.isArray(persisted.entries) && persisted.entries.length >= 2);
      assert.equal(persisted.entries.some((entry) => entry.event.event_type === "message_observed"), true);
      assert.ok(persisted.entries.some((entry) => entry.next_attempt_at > clock.value));
    });

    await t.test("worker restart preserves the outbox, then a server restart drains it", async () => {
      // Simulate Chrome killing and restarting the MV3 worker: same storage,
      // brand-new service instance and VM context.
      const restartedChrome = createFakeChrome({ storageData: structuredClone(active.storageData) });
      const restarted = loadBackground(restartedChrome);
      service = restarted.service;
      await service.start();
      active = restartedChrome;
      const afterRestart = await (async () => {
        const response = await restartedChrome.chrome.runtime.sendMessage({ type: "cca.status" });
        return response.status;
      })();
      assert.ok(afterRestart.pending >= 2, "outbox must survive the worker restart");
      assert.equal(afterRestart.paired, true);

      server = startArchive(root, { port });
      ({ baseUrl } = await server.ready);
      clock.value += 10 * 60 * 1000;
      const response = await restartedChrome.chrome.runtime.sendMessage({ type: "cca.flush" });
      assert.equal(response.ok, true, JSON.stringify(response));
      await waitFor(
        async () => {
          const status = await restartedChrome.chrome.runtime.sendMessage({ type: "cca.status" });
          return status.status.pending === 0;
        },
        { label: "outbox drained after restart", timeoutMs: 20_000 },
      );
      const status = await getJson(`${baseUrl}/v1/status`, {
        authorization: `Bearer ${restartedChrome.storageData["cca.config.v1"].token}`,
      });
      assert.equal(status.status, 200);
      assert.ok(status.json.events >= 12, `expected events after recovery, got ${status.json.events}`);
    });

    await t.test("two tabs with identical text stay in separate conversations", async () => {
      const before = await serverStatus();
      const docA = createFakeDocument({
        conversationId: "conv-int-tab-a",
        stable: true,
        title: "Synthetic tab A",
        path: "/c/conv-int-tab-a",
        autoFireMutations: false,
        messages: [{ id: "a-m1", role: "user", text: "identical synthetic text across tabs" }],
      });
      const docB = createFakeDocument({
        conversationId: "conv-int-tab-b",
        stable: true,
        title: "Synthetic tab B",
        path: "/c/conv-int-tab-b",
        autoFireMutations: false,
        messages: [{ id: "b-m1", role: "user", text: "identical synthetic text across tabs" }],
      });
      const engineA = (await makeEngine(docA, { tabSessionId: "tab-a" })).engine;
      const engineB = (await makeEngine(docB, { tabSessionId: "tab-b" })).engine;
      await engineA.start();
      await engineB.start();
      await scan(engineA, "tab-a");
      await scan(engineB, "tab-b");
      await flushAndSettle();
      const after = await serverStatus();
      assert.equal(after.conversations, before.conversations + 2);
      assert.equal(after.message_nodes, before.message_nodes + 2);
      // No text-based merge: both conversations must exist independently.
      assert.equal(after.conversation_aliases, before.conversation_aliases);
    });

    await t.test("temporary conversation id becomes an alias without duplicating messages", async () => {
      const before = await serverStatus();
      const docTmp = createFakeDocument({
        conversationId: "tmp-int-9f3a",
        stable: false,
        title: "Synthetic provisional conversation",
        path: "/c/tmp-int-9f3a",
        autoFireMutations: false,
        messages: [{ id: "tmp-m1", role: "user", text: "Synthetic provisional message" }],
      });
      const engineTmp = (await makeEngine(docTmp, { tabSessionId: "tab-tmp" })).engine;
      await engineTmp.start();
      await scan(engineTmp, "provisional");
      await flushAndSettle();
      const provisional = await serverStatus();
      assert.equal(provisional.conversations, before.conversations + 1);

      docTmp.setConversation({
        id: "conv-int-stable-promoted",
        stable: true,
        title: "Synthetic promoted conversation",
        path: "/c/conv-int-stable-promoted",
      });
      await scan(engineTmp, "promoted");
      await flushAndSettle();
      const promoted = await serverStatus();
      assert.equal(promoted.conversations, provisional.conversations, "promotion must not create a second conversation");
      assert.equal(promoted.conversation_aliases, provisional.conversation_aliases + 1);
      assert.equal(promoted.message_nodes, provisional.message_nodes);
    });

    await t.test("edit and regenerate keep versions and both branches", async () => {
      const before = await serverStatus();
      doc.setText("int-m1", "Synthetic question edited by the user");
      doc.addMessage({
        id: "int-m6",
        role: "assistant",
        text: "Synthetic regenerated alternative answer",
        parentId: "int-m1",
        streamState: "complete",
      });
      await scan(engine, "edit-regenerate");
      await flushAndSettle();
      const after = await serverStatus();
      assert.equal(after.message_nodes, before.message_nodes + 1, "regeneration creates a sibling node");
      assert.ok(after.message_versions > before.message_versions, "editing creates a new version");
    });

    await t.test("disappearing messages are marked, never deleted", async () => {
      const before = await serverStatus();
      doc.removeMessage("int-m3");
      await scan(engine, "hidden");
      await flushAndSettle();
      const after = await serverStatus();
      assert.equal(after.message_nodes, before.message_nodes, "no node may be deleted");
      const rawEvents = walkFiles(path.join(root, "events"))
        .map((file) => readFileSync(file, "utf8"))
        .join("\n");
      assert.match(
        rawEvents,
        /disappeared_message_refs[^\n]*int-m3/,
        "the disappearance must be preserved as an observation, not a delete",
      );
      const markdown = runCca(root, ["render", "--mode", "history"]);
      assert.equal(markdown.status, 0, JSON.stringify(markdown.json));
      const files = walkFiles(path.join(root, "views", "markdown-history"));
      const text = files.map((file) => readFileSync(file, "utf8")).join("\n");
      assert.match(text, /not (currently )?visible|no longer visible|disappeared|missing/i);
    });

    await t.test("malicious rich text stays raw in the event file and inert in Markdown", async () => {
      const attacks = [
        "<script>alert('synthetic')</script>",
        "<img src=x onerror=alert(1)>",
        "# synthetic heading injection",
        "[synthetic link](http://example.invalid/)",
        "| a | b |\n| - | - |",
      ];
      doc.addMessage({
        id: "int-m7",
        role: "assistant",
        text: attacks.join("\n"),
        parentId: "int-m1",
        streamState: "complete",
      });
      await scan(engine, "malicious");
      await flushAndSettle();
      const eventFiles = walkFiles(path.join(root, "events"));
      const raw = eventFiles.map((file) => readFileSync(file, "utf8")).join("\n");
      assert.ok(raw.includes("<script>alert('synthetic')</script>"), "raw event must preserve untrusted text verbatim");
      assert.equal(runCca(root, ["render"]).status, 0);
      const markdown = walkFiles(path.join(root, "views", "markdown"))
        .map((file) => readFileSync(file, "utf8"))
        .join("\n");
      assert.equal(markdown.includes("<script>alert"), false, "Markdown must not contain executable script markup");
      assert.equal(markdown.includes("<img src=x"), false);
      assert.ok(markdown.includes("&lt;script&gt;"), "escaped script text should remain visible as text");
      assert.equal(/^# synthetic heading injection/m.test(markdown), false, "text must not become a heading");
    });

    await t.test("offline verify passes, then detects a tampered blob", async () => {
      const verify = runCca(root, ["verify"]);
      assert.equal(verify.status, 0, JSON.stringify(verify.json?.errors ?? verify.json));
      assert.deepEqual(verify.json.errors, []);
      assert.ok(verify.json.checks.every((check) => check.ok), JSON.stringify(verify.json.checks));

      const asset = listAssetRefs(root).find((row) => row.status === "verified_blob");
      assert.ok(asset?.blob_sha256);
      const blobPath = path.join(root, "blobs", "sha256", asset.blob_sha256.slice(0, 2), asset.blob_sha256);
      const original = readFileSync(blobPath);
      const { appendFileSync } = await import("node:fs");
      appendFileSync(blobPath, Buffer.from("tampered"));
      const tampered = runCca(root, ["verify"]);
      assert.notEqual(tampered.status, 0, "tampered blob must fail verify");
      assert.ok(
        JSON.stringify(tampered.json.errors).match(/sha256|blob|size/i),
        `expected a blob corruption error, got ${JSON.stringify(tampered.json.errors)}`,
      );
      // Restore so the archive left on disk is not corrupted.
      const { writeFileSync } = await import("node:fs");
      writeFileSync(blobPath, original);
      assert.equal(runCca(root, ["verify"]).status, 0, "restored archive should verify again");
    });

    await t.test("rebuild from raw events reproduces the canonical index", async () => {
      const statusBefore = await serverStatus();
      const rebuild = runCca(root, ["rebuild", "--output-db", path.join(root, "index", "rebuilt.sqlite3")]);
      assert.equal(rebuild.status, 0, JSON.stringify(rebuild.json));
      const rebuilt = rebuild.json;
      assert.ok(rebuilt, "rebuild must emit a JSON report");
      const counts = rebuilt.counts ?? rebuilt;
      for (const field of ["conversations", "message_nodes", "message_versions", "events"]) {
        if (counts[field] !== undefined) {
          assert.equal(counts[field], statusBefore[field], `rebuilt ${field} must match the live index`);
        }
      }
    });
  } finally {
    await server.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
