// Manifest + built-artifact audit: docs/11-M1-CONTRACT.md §4/§5/§7 and the
// quality gates in AGENTS.md (dev may load the loopback fixture page, prod may
// not declare any page content script or wildcard host). Also proves the built
// bundles are classic scripts that execute in a bare VM without auto-boot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { buildJsDir, distDir, extensionDir } from "./helpers/extension-harness.mjs";

const devDir = path.join(distDir, "dev");
const prodDir = path.join(distDir, "prod");

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function readText(file) {
  return readFileSync(file, "utf8");
}

/** Remove comments so audits check executed code, not explanatory comments. */
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

const FORBIDDEN_HOST_PATTERNS = ["<all_urls>", "*://*/*", "http://*/*", "https://*/*"];

test("manifest: dev exposes the synthetic fixture and live ChatGPT page", () => {
  const manifest = readJson(path.join(devDir, "manifest.json"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "ChatGPT Continuous Archive (dev · synthetic + live)");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.minimum_chrome_version, "116");
  assert.deepEqual(manifest.permissions, ["storage", "alarms", "tabs", "scripting"]);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*", "https://chatgpt.com/*", "https://images.openai.com/*", "https://*.oaiusercontent.com/*"]);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.action.default_popup, "popup/popup.html");
  assert.equal(Array.isArray(manifest.content_scripts), true);
  assert.deepEqual(manifest.content_scripts, [
    {
      matches: ["https://chatgpt.com/*"],
      js: ["page_bridge.js"],
      run_at: "document_start",
      world: "MAIN",
      all_frames: false,
    },
    {
      matches: ["http://127.0.0.1/*", "https://chatgpt.com/*"],
      js: ["content.js"],
      run_at: "document_idle",
      all_frames: false,
    },
  ]);
  const serialized = JSON.stringify(manifest);
  for (const pattern of FORBIDDEN_HOST_PATTERNS) {
    assert.equal(serialized.includes(pattern), false, `dev manifest contains ${pattern}`);
  }
});

test("manifest: prod injects only the live ChatGPT content script", () => {
  const manifest = readJson(path.join(prodDir, "manifest.json"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "ChatGPT Continuous Archive");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(Array.isArray(manifest.content_scripts), true);
  assert.deepEqual(manifest.content_scripts, [
    {
      matches: ["https://chatgpt.com/*"],
      js: ["page_bridge.js"],
      run_at: "document_start",
      world: "MAIN",
      all_frames: false,
    },
    {
      matches: ["https://chatgpt.com/*"],
      js: ["content.js"],
      run_at: "document_idle",
      all_frames: false,
    },
  ]);
  assert.deepEqual(manifest.permissions, ["storage", "alarms", "tabs", "scripting"]);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*", "https://chatgpt.com/*", "https://images.openai.com/*", "https://*.oaiusercontent.com/*"]);
  const serialized = JSON.stringify(manifest);
  for (const pattern of FORBIDDEN_HOST_PATTERNS) {
    assert.equal(serialized.includes(pattern), false, `prod manifest contains ${pattern}`);
  }
  assert.equal(existsSync(path.join(prodDir, "content.js")), true, "prod ships the live adapter");
  const prodContent = stripComments(readText(path.join(prodDir, "content.js")));
  assert.equal(prodContent.includes("data-cca-conversation"), false, "prod content omits the synthetic adapter");
  assert.equal(prodContent.includes("data-cca-chatgpt-fixture"), false, "prod content omits the dev fixture marker");
  assert.equal(prodContent.includes("data-message-author-role"), true, "prod content includes the live role selector");
});

test("manifest: every referenced file exists in both dist variants", () => {
  for (const [variant, dir] of [
    ["dev", devDir],
    ["prod", prodDir],
  ]) {
    const manifest = readJson(path.join(dir, "manifest.json"));
    const files = [manifest.background.service_worker, manifest.action.default_popup];
    for (const entry of manifest.content_scripts ?? []) files.push(...(entry.js ?? []));
    for (const file of files) {
      assert.equal(existsSync(path.join(dir, file)), true, `${variant} manifest references missing ${file}`);
    }
    assert.equal(existsSync(path.join(dir, "background.js")), true);
    assert.equal(existsSync(path.join(dir, "popup.js")), true);
    assert.equal(existsSync(path.join(dir, "popup", "popup.html")), true);
    const popupHtml = readText(path.join(dir, "popup", "popup.html"));
    assert.equal(popupHtml.includes('src="../popup.js"'), true, "popup html loads the external popup script");
    assert.equal(existsSync(path.join(dir, "popup.js")), true);
  }
});

test("popup: no inline scripts or inline event handlers (MV3 CSP-safe)", () => {
  for (const dir of [devDir, prodDir]) {
    const html = readText(path.join(dir, "popup", "popup.html"));
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false, "no inline <script> without src");
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, "no inline event handlers");
    assert.equal(html.includes("javascript:"), false);
  }
  const popupJs = readText(path.join(devDir, "popup.js"));
  assert.equal(stripComments(popupJs).includes("innerHTML"), false, "popup renders with textContent only");
});

test("build: prod artifacts contain no development harness markers", () => {
  const markers = ["__fakePage", "data-cca-conversation", 'data-testid="message"'];
  for (const file of ["background.js", "popup.js"]) {
    const text = readText(path.join(prodDir, file));
    for (const marker of markers) {
      assert.equal(text.includes(marker), false, `prod ${file} contains ${marker}`);
    }
  }
  const devContent = readText(path.join(devDir, "content.js"));
  assert.equal(devContent.includes("data-cca-conversation"), true, "dev content script targets the fixture page");
});

test("security: the content bundle has no localhost network path and no token usage", () => {
  const content = stripComments(readText(path.join(devDir, "content.js")));
  const fetchCalls = content.match(/\bfetch\([^\n]*/g) ?? [];
  assert.equal(fetchCalls.length, 1);
  assert.match(content, /if \(!CCA\.chatGptImageBlobUrl\(item\.url\)\)\s*continue;\s*try\s*\{\s*const response = await fetch\(item\.url,/,
    "the only fetch reads a ChatGPT object URL from the current document");
  assert.equal(content.includes("Authorization"), false, "content script never handles auth headers");
  assert.equal(content.includes("/v1/events"), false, "content script never talks to the archive API");
  assert.equal(content.includes(".token"), false, "content script never reads the token field");
});

test("build: bundles are classic scripts (parseable, no import/export, execute in bare VM)", () => {
  const files = [
    ["dev", "content.js"],
    ["dev", "background.js"],
    ["dev", "popup.js"],
    ["prod", "content.js"],
    ["prod", "background.js"],
    ["prod", "popup.js"],
  ];
  for (const [variant, file] of files) {
    const code = readText(path.join(distDir, variant, file));
    // `new Function` rejects module syntax (import/export declarations).
    assert.doesNotThrow(() => new Function(code), `${variant}/${file} is not a classic script`);
    const context = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      AbortController,
      TextEncoder,
      TextDecoder,
      __CCA_NO_AUTOBOOT__: true,
    });
    assert.doesNotThrow(
      () => vm.runInContext(code, context, { filename: `${variant}/${file}` }),
      `${variant}/${file} threw in a bare VM`,
    );
    if (file !== "page_bridge.js") {
      assert.equal(typeof context.CCA, "object", "bundle defines the CCA namespace");
    }  }
});

test("build: bundle.config targets are dependency-ordered and all inputs exist", () => {
  const bundle = readJson(path.join(extensionDir, "bundle.config.json"));
  for (const [target, list] of Object.entries(bundle.targets)) {
    assert.ok(Array.isArray(list) && list.length > 0, `${target} target has files`);
    if (target === "page_bridge") {
      assert.equal(list[0], "page_bridge.js", "page_bridge is standalone MAIN-world code");
    } else {
      assert.equal(list[0], "shared/protocol.js", `${target} starts with the shared protocol`);
    }
    for (const rel of list) {
      assert.equal(existsSync(path.join(buildJsDir, rel)), true, `missing compiled module ${rel}`);
    }
  }
  assert.equal(bundle.targets.background.at(-1), "background/service-worker.js");
  assert.equal(bundle.targets.content.at(-1), "content/index.js");
  assert.equal(existsSync(path.join(extensionDir, bundle.popup_html)), true);
});
