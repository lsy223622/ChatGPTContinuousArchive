// Page-bridge security regression: minimal header publication and no replay
// endpoint. The synthetic page here stands in for any same-origin script; the
// residual MAIN-world observability is documented, not claimed eliminated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { buildJsDir, createVmContext } from "./helpers/extension-harness.mjs";

function loadBridge() {
  const messages = [];
  const listeners = [];
  const windowObject = {
    location: { origin: "https://chatgpt.com" },
    postMessage(message, targetOrigin) {
      messages.push({ message, targetOrigin });
    },
    addEventListener(type, listener) {
      listeners.push({ type, listener });
    },
    fetch: async () => ({ status: 200 }),
  };
  class FakeXhr {
    open() {}
    setRequestHeader() {}
    send() {}
  }
  const context = createVmContext({ window: windowObject, XMLHttpRequest: FakeXhr, Headers, Request, crypto: globalThis.crypto });
  const file = path.join(buildJsDir, "page_bridge.js");
  vm.runInContext(readFileSync(file, "utf8"), context, { filename: file });
  return { windowObject, messages, listeners };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test("page bridge publishes only authorization and account id", async () => {
  const { windowObject, messages } = loadBridge();
  await windowObject.fetch("/backend-api/conversations", {
    headers: {
      authorization: "Bearer SYNTHETIC",
      "chatgpt-account-id": "acct-synthetic",
      "openai-organization": "org-should-not-leak",
      cookie: "session=should-not-leak",
      "x-extra": "extra-should-not-leak",
    },
  });
  await flush();
  assert.equal(messages.length, 1);
  assert.deepEqual(Object.keys(messages[0].message.headers).sort(), [
    "authorization",
    "chatgpt-account-id",
  ]);
  assert.equal(messages[0].targetOrigin, "https://chatgpt.com");
});

test("page bridge has no credential replay request listener", () => {
  const { listeners } = loadBridge();
  assert.equal(listeners.filter((entry) => entry.type === "message").length, 0);
});

test("page bridge deduplicates by digest and still publishes a rotated credential", async () => {
  const { windowObject, messages } = loadBridge();
  await windowObject.fetch("/backend-api/conversations", {
    headers: { authorization: "Bearer TOKEN-A", "chatgpt-account-id": "acct" },
  });
  await flush();
  await windowObject.fetch("/backend-api/conversations", {
    headers: { authorization: "Bearer TOKEN-A", "chatgpt-account-id": "acct" },
  });
  await flush();
  assert.equal(messages.length, 1, "unchanged credentials publish once");
  await windowObject.fetch("/backend-api/conversations", {
    headers: { authorization: "Bearer TOKEN-B", "chatgpt-account-id": "acct" },
  });
  await flush();
  assert.equal(messages.length, 2, "rotated authorization is published");
  assert.equal(messages[1].message.headers.authorization, "Bearer TOKEN-B");
});
