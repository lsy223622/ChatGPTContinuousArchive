// Reusable fake-DOM / fake-chrome / VM test harness for the MV3 extension.
//
// The extension compiles to one classic script per module (TypeScript namespace
// scripts, no bundler). This harness loads those compiled files from
// the temporary build directory into a fresh node:vm context so unit and
// integration tests exercise exactly the shipped code without a browser.
//
// Public API (stable — the Lead's integration tests import this file):
//   loadExtensionModules(context, ["shared/protocol.js", ...]) -> context.CCA
//   createVmContext({ fetch, chrome, __CCA_NO_AUTOBOOT__: true, ... }) -> context
//   loadDistBundle(context, "dev", "background.js") -> context.CCA (concatenated build)
//   createFakeChrome({ storageData?, ... }) -> { chrome, storageData, calls }
//   createFakeDocument({...}) -> fake page controller + document
//   createContentEnv(doc, { sendMessage, config }) -> { env, timers, setConfig, ... }
//   createFakeTimers() -> deterministic timers
//   createFakeFetch(handler) -> { fetch, calls }, fakeResponse(...)
//   createOutboxStorage(chrome) -> OutboxStorageLike
//   makeEnvelope(overrides) -> valid schema_version=1 envelope
//   flushAsync() -> awaits pending promise chains
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildJsDir, extensionDistDir } from "../../../../scripts/scratch.mjs";

const harnessDir = path.dirname(fileURLToPath(import.meta.url));
export const extensionDir = path.resolve(harnessDir, "..", "..");
export { buildJsDir };
export const distDir = extensionDistDir;

export const CONTENT_MODULES = [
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

export const BACKGROUND_MODULES = [
  "shared/protocol.js",
  "shared/ids.js",
  "shared/time.js",
  "background/outbox.js",
  "background/sender.js",
  "background/status.js",
  "background/history_api.js",
  "background/service-worker.js",
];

export const POPUP_MODULES = ["shared/protocol.js", "shared/time.js", "popup/popup.js"];

/** Await at least one macrotask turn so promise chains settle. */
export function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Create a fresh VM context with the globals the extension expects.
 * `__CCA_NO_AUTOBOOT__` defaults to true so loading modules never starts
 * background/content/popup auto-boot; pass false to test boot behaviour.
 */
export function createVmContext(extraGlobals = {}) {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    TextEncoder,
    TextDecoder,
    structuredClone,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    queueMicrotask,
    __CCA_NO_AUTOBOOT__: true,
    ...extraGlobals,
  };
  const context = vm.createContext(sandbox);
  return context;
}

/** Load compiled classic scripts (relative to build/js) into a VM context. */
export function loadExtensionModules(context, modulePaths) {
  for (const rel of modulePaths) {
    const file = path.join(buildJsDir, rel);
    const code = readFileSync(file, "utf8");
    vm.runInContext(code, context, { filename: file });
  }
  return context.CCA;
}

/** Load a concatenated dist bundle (e.g. dev/background.js) into a VM context. */
export function loadDistBundle(context, variant, relativePath) {
  const file = path.join(distDir, variant, relativePath);
  const code = readFileSync(file, "utf8");
  vm.runInContext(code, context, { filename: file });
  return context.CCA;
}

function clone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

// ---------------------------------------------------------------------------
// Fake chrome.* (storage.local / runtime / alarms / action)
// ---------------------------------------------------------------------------
/**
 * Minimal chrome API double with promise semantics.
 * Returns { chrome, storageData, calls }:
 *  - storageData is the live persisted object; copy it into a new fake chrome
 *    to simulate a browser/worker restart.
 *  - calls records every API call (storageSet/get, runtime messages, badges...).
 *  - runtime.sendMessage dispatches to registered onMessage listeners and waits
 *    for sendResponse / a returned promise.
 */
export function createFakeChrome(options = {}) {
  const storageData = options.storageData ?? {};
  const calls = {
    storageGet: [],
    storageSet: [],
    storageRemove: [],
    storageAccessLevel: [],
    runtimeSendMessage: [],
    alarmsCreate: [],
    alarmsClear: [],
    badgeText: [],
    badgeColor: [],
    badgeTitle: [],
  };
  const storageListeners = [];
  const messageListeners = [];
  const alarmListeners = [];
  const installedListeners = [];
  const state = { badgeText: "", badgeColor: null, badgeTitle: null, storageWriteFailure: null };

  function failWritesFor(count) {
    state.storageWriteFailure = { remaining: count };
  }
  function setStorageWriteFailure(failure) {
    state.storageWriteFailure = failure === true ? { remaining: Infinity } : null;
  }
  function nextWriteFailure() {
    const failure = state.storageWriteFailure;
    if (!failure) return false;
    if (failure.remaining <= 0) {
      state.storageWriteFailure = null;
      return false;
    }
    if (failure.remaining !== Infinity) failure.remaining -= 1;
    return true;
  }

  function notifyStorageChanged(changes) {
    if (Object.keys(changes).length === 0) return;
    for (const listener of storageListeners.slice()) {
      try {
        listener(clone(changes), "local");
      } catch {
        // A listener throwing must not corrupt the fake storage API.
      }
    }
  }

  function selectKeys(keys) {
    const result = {};
    if (keys === undefined || keys === null) {
      for (const key of Object.keys(storageData)) result[key] = clone(storageData[key]);
      return result;
    }
    if (typeof keys === "string") {
      if (Object.prototype.hasOwnProperty.call(storageData, keys)) result[keys] = clone(storageData[keys]);
      return result;
    }
    if (Array.isArray(keys)) {
      for (const key of keys) {
        if (typeof key === "string" && Object.prototype.hasOwnProperty.call(storageData, key)) {
          result[key] = clone(storageData[key]);
        }
      }
      return result;
    }
    if (typeof keys === "object") {
      for (const key of Object.keys(keys)) {
        result[key] = Object.prototype.hasOwnProperty.call(storageData, key)
          ? clone(storageData[key])
          : clone(keys[key]);
      }
      return result;
    }
    return result;
  }

  const storageLocal = {
    setAccessLevel(options) {
      calls.storageAccessLevel.push(clone(options));
      return Promise.resolve();
    },
    get(keys) {
      calls.storageGet.push(keys);
      try {
        return Promise.resolve(selectKeys(keys));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    set(items) {
      calls.storageSet.push(clone(items));
      if (nextWriteFailure()) {
        return Promise.reject(new Error("simulated storage write failure"));
      }
      const changes = {};
      for (const key of Object.keys(items ?? {})) {
        changes[key] = {
          oldValue: Object.prototype.hasOwnProperty.call(storageData, key) ? clone(storageData[key]) : undefined,
          newValue: clone(items[key]),
        };
        storageData[key] = clone(items[key]);
      }
      notifyStorageChanged(changes);
      return Promise.resolve();
    },
    remove(keys) {
      calls.storageRemove.push(keys);
      const keyList = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys ?? {});
      const changes = {};
      for (const key of keyList) {
        changes[key] = {
          oldValue: Object.prototype.hasOwnProperty.call(storageData, key) ? clone(storageData[key]) : undefined,
          newValue: undefined,
        };
        delete storageData[key];
      }
      notifyStorageChanged(changes);
      return Promise.resolve();
    },
  };

  function dispatchRuntimeMessage(message) {
    calls.runtimeSendMessage.push(clone(message));
    if (messageListeners.length === 0) {
      return Promise.reject(new Error("Could not establish connection. Receiving end does not exist."));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let pendingAsync = 0;
      let responseValue;
      let timer = null;
      const settle = (error, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const maybeResolve = () => {
        if (settled) return;
        if (pendingAsync === 0) settle(null, responseValue);
      };
      const sendResponse = (response) => {
        if (settled) return;
        responseValue = response;
        pendingAsync = 0;
        settle(null, response);
      };
      timer = setTimeout(() => {
        settle(new Error("fake chrome: message listener never responded"));
      }, options.messageTimeoutMs ?? 5000);
      if (timer && typeof timer.unref === "function") timer.unref();
      for (const listener of messageListeners.slice()) {
        try {
          const result = listener(
            clone(message),
            {
              id: "cca-test-extension-id",
              url: "chrome-extension://cca-test-extension-id/popup/popup.html",
            },
            sendResponse,
          );
          if (result === true) {
            pendingAsync += 1;
          } else if (result && typeof result.then === "function") {
            pendingAsync += 1;
            result.then(
              (value) => {
                pendingAsync -= 1;
                if (!settled && value !== undefined) sendResponse(value);
                else if (!settled) maybeResolve();
              },
              (error) => {
                pendingAsync -= 1;
                if (!settled) settle(error);
              },
            );
          }
        } catch (error) {
          settle(error);
        }
      }
      if (pendingAsync === 0) {
        // All listeners completed synchronously; a sendResponse call already
        // settled, otherwise treat the message as unanswered.
        if (!settled) settle(null, responseValue);
      }
    });
  }

  const chrome = {
    runtime: {
      id: "cca-test-extension-id",
      onMessage: {
        addListener(listener) {
          messageListeners.push(listener);
        },
      },
      sendMessage(message) {
        return dispatchRuntimeMessage(message);
      },
      onInstalled: {
        addListener(listener) {
          installedListeners.push(listener);
        },
      },
    },
    storage: {
      local: storageLocal,
      onChanged: {
        addListener(listener) {
          storageListeners.push(listener);
        },
      },
    },
    alarms: {
      create(name, info) {
        calls.alarmsCreate.push({ name, info });
        return Promise.resolve();
      },
      clear(name) {
        calls.alarmsClear.push(name);
        return Promise.resolve(true);
      },
      onAlarm: {
        addListener(listener) {
          alarmListeners.push(listener);
        },
      },
    },
    action: {
      setBadgeText(details) {
        state.badgeText = details && details.text !== undefined ? details.text : "";
        calls.badgeText.push(state.badgeText);
        return Promise.resolve();
      },
      setBadgeBackgroundColor(details) {
        state.badgeColor = details ? details.color : null;
        calls.badgeColor.push(state.badgeColor);
        return Promise.resolve();
      },
      setTitle(details) {
        state.badgeTitle = details ? details.title : null;
        calls.badgeTitle.push(state.badgeTitle);
        return Promise.resolve();
      },
    },
  };

  return {
    chrome,
    storageData,
    calls,
    failWritesFor,
    setStorageWriteFailure,
    fireAlarm(name = "cca.flush") {
      for (const listener of alarmListeners.slice()) {
        try {
          listener({ name });
        } catch {
          // Ignore listener errors in the fake.
        }
      }
    },
    fireInstalled(details = { reason: "install" }) {
      for (const listener of installedListeners.slice()) {
        try {
          listener(details);
        } catch {
          // Ignore listener errors in the fake.
        }
      }
    },
    get badge() {
      return { text: state.badgeText, color: state.badgeColor, title: state.badgeTitle };
    },
  };
}

/** Adapt fake chrome.storage.local to the Outbox storage interface. */
export function createOutboxStorage(chrome) {
  return {
    async get(key) {
      const items = await chrome.storage.local.get(key);
      if (!items) return undefined;
      const value = items[key];
      return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
    },
    async set(key, value) {
      await chrome.storage.local.set({ [key]: value });
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic fake timers
// ---------------------------------------------------------------------------
export function createFakeTimers(startMs = 1_700_000_000_000) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();
  const setTimeoutFn = (callback, delay = 0) => {
    const id = nextId++;
    timers.set(id, { id, at: current + Math.max(0, Number(delay) || 0), callback });
    return id;
  };
  const clearTimeoutFn = (id) => {
    timers.delete(id);
  };
  const advance = (ms) => {
    const target = current + Math.max(0, Number(ms) || 0);
    for (;;) {
      let due = null;
      for (const timer of timers.values()) {
        if (timer.at <= target && (due === null || timer.at < due.at || (timer.at === due.at && timer.id < due.id))) {
          due = timer;
        }
      }
      if (!due) break;
      timers.delete(due.id);
      current = due.at;
      due.callback();
    }
    current = target;
  };
  return {
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    advance,
    async advanceAsync(ms) {
      advance(ms);
      await flushAsync();
      await flushAsync();
    },
    now: () => current,
    setNow(ms) {
      current = ms;
    },
    pendingCount: () => timers.size,
  };
}

// ---------------------------------------------------------------------------
// Fake synthetic DOM page (matches docs/11-M1-CONTRACT.md §5)
// ---------------------------------------------------------------------------
function createFakeElement(tagName, attributes = {}, children = [], textContent = null) {
  const attrs = { ...attributes };
  const element = {
    tagName: String(tagName).toUpperCase(),
    _children: children,
    _text: textContent,
    get textContent() {
      if (this._text !== null) return this._text;
      return this._children.map((child) => child.textContent ?? "").join("");
    },
    set textContent(value) {
      this._text = value === null || value === undefined ? null : String(value);
      this._children = [];
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    setAttribute(name, value) {
      attrs[name] = String(value);
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name);
    },
    querySelector(selector) {
      const results = queryAll(this, selector);
      return results.length > 0 ? results[0] : null;
    },
    querySelectorAll(selector) {
      return queryAll(this, selector);
    },
  };
  return element;
}

function selectorMatcher(selector) {
  const match = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (!match) {
    throw new Error(`fake DOM supports only simple attribute selectors, got: ${selector}`);
  }
  const attribute = match[1];
  const expected = match.length > 2 && match[2] !== undefined ? match[2] : null;
  return (element) => {
    const value = element.getAttribute(attribute);
    if (expected === null) return value !== null;
    return value === expected;
  };
}

function queryAll(root, selector) {
  const matches = selectorMatcher(selector);
  const results = [];
  const visit = (element) => {
    for (const child of element._children) {
      if (matches(child)) results.push(child);
      visit(child);
    }
  };
  visit(root);
  return results;
}

/**
 * Create a fake synthetic-chat page. Mutating helpers re-render the DOM and
 * fire registered MutationObserver callbacks (pass autoFireMutations:false to
 * fire manually with doc.fireMutation()).
 *
 * options: { conversationId, stable, title, path, messages, autoFireMutations }
 * message: { id, role, text, parentId, streamState, contentKind, assets:[...] }
 * asset:   { assetId, filename, mime, size }
 */
export function createFakeDocument(options = {}) {
  const model = {
    conversation: {
      id: options.conversationId !== undefined ? options.conversationId : "conv-synthetic-1",
      stable: options.stable !== false,
      title: options.title !== undefined ? options.title : "Synthetic conversation",
      path: options.path !== undefined ? options.path : "/c/conv-synthetic-1",
    },
    messages: clone(options.messages ?? []).map(normalizeMessage),
  };
  const autoFireMutations = options.autoFireMutations !== false;
  const mutationCallbacks = new Set();
  let messageCounter = model.messages.length;
  let root = null;

  function normalizeMessage(message) {
    if (!message || typeof message.id !== "string") throw new Error("fake message needs a string id");
    return {
      id: message.id,
      role: message.role ?? "assistant",
      text: message.text ?? "",
      parentId: message.parentId === undefined ? "" : message.parentId === null ? "" : String(message.parentId),
      streamState: message.streamState ?? "complete",
      contentKind: message.contentKind,
      assets: clone(message.assets ?? []),
    };
  }

  function findMessage(id) {
    return model.messages.find((message) => message.id === id) ?? null;
  }

  function render() {
    const children = model.messages.map((message) => {
      const articleAttributes = {
        "data-testid": "message",
        "data-cca-message": "",
        "data-message-id": message.id,
        "data-role": message.role,
        "data-parent-id": message.parentId,
        "data-stream-state": message.streamState,
      };
      if (message.contentKind) articleAttributes["data-content-kind"] = message.contentKind;
      const articleChildren = [
        createFakeElement("div", { "data-cca-text": "" }, [], message.text),
        ...message.assets.map((asset) =>
          createFakeElement(
            "span",
            {
              "data-cca-attachment": "",
              "data-asset-id": asset.assetId ?? "",
              "data-filename": asset.filename ?? "",
              "data-mime": asset.mime ?? "",
              "data-size": asset.size === undefined || asset.size === null ? "" : String(asset.size),
            },
            [],
            asset.filename ?? "",
          ),
        ),
      ];
      return createFakeElement("article", articleAttributes, articleChildren);
    });
    const rootAttributes = {
      "data-cca-conversation": "",
      "data-conversation-id": model.conversation.id ?? "",
      "data-conversation-stable": String(model.conversation.stable),
    };
    if (model.conversation.title !== null && model.conversation.title !== undefined) {
      rootAttributes["data-conversation-title"] = model.conversation.title;
    }
    root = createFakeElement("div", rootAttributes, children);
    body._children = [root];
    documentElement._children = [body];
  }

  const body = createFakeElement("body");
  const documentElement = createFakeElement("html");
  const documentRef = {
    visibilityState: "visible",
    body,
    documentElement,
    querySelector(selector) {
      if (root === null) render();
      const matches = selectorMatcher(selector);
      if (matches(root)) return root;
      return queryAll(root, selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      if (root === null) render();
      const matches = selectorMatcher(selector);
      const results = matches(root) ? [root] : [];
      return results.concat(queryAll(root, selector));
    },
  };

  function fireMutation() {
    const records = [{ type: "childList", target: root, addedNodes: [], removedNodes: [] }];
    for (const callback of [...mutationCallbacks]) {
      try {
        callback(records.slice());
      } catch {
        // Observer callbacks must not break the fake page.
      }
    }
  }

  function changed() {
    render();
    if (autoFireMutations) fireMutation();
  }

  render();

  const controller = {
    model,
    get document() {
      return documentRef;
    },
    get location() {
      return { pathname: model.conversation.path };
    },
    get root() {
      return root;
    },
    get mutationObserverCount() {
      return mutationCallbacks.size;
    },
    _registerMutationCallback(callback) {
      mutationCallbacks.add(callback);
    },
    _unregisterMutationCallback(callback) {
      mutationCallbacks.delete(callback);
    },
    render,
    fireMutation,
    getSnapshot() {
      return clone({ conversation: model.conversation, messages: model.messages });
    },
    setConversation(next = {}) {
      if (next.id !== undefined) model.conversation.id = next.id;
      if (next.stable !== undefined) model.conversation.stable = next.stable === true;
      if (next.title !== undefined) model.conversation.title = next.title;
      if (next.path !== undefined) model.conversation.path = next.path;
      changed();
    },
    setTitle(title) {
      model.conversation.title = title === undefined ? null : title;
      changed();
    },
    setPath(pathname) {
      model.conversation.path = pathname;
      changed();
    },
    addMessage(message) {
      const normalized = normalizeMessage(message);
      if (findMessage(normalized.id)) throw new Error(`duplicate fake message id: ${normalized.id}`);
      model.messages.push(normalized);
      messageCounter = Math.max(messageCounter, model.messages.length);
      changed();
      return normalized.id;
    },
    /** Alias used by integration tests for appending a streaming message. */
    appendMessage(message) {
      return controller.addMessage(message);
    },
    setText(id, text) {
      const message = findMessage(id);
      if (!message) throw new Error(`unknown fake message id: ${id}`);
      message.text = text;
      changed();
    },
    /** Alias: edit/regenerate keeps the same message node id. */
    editMessage(id, text) {
      controller.setText(id, text);
    },
    updateMessage(id, text) {
      controller.setText(id, text);
    },
    setStreamState(id, streamState) {
      const message = findMessage(id);
      if (!message) throw new Error(`unknown fake message id: ${id}`);
      message.streamState = streamState;
      changed();
    },
    attach(messageId, asset) {
      const message = findMessage(messageId);
      if (!message) throw new Error(`unknown fake message id: ${messageId}`);
      const normalizedAsset = {
        assetId: asset.assetId ?? asset.id ?? `synthetic-asset-${message.assets.length + 1}`,
        filename: asset.filename ?? asset.name ?? null,
        mime: asset.mime ?? asset.mimeHint ?? null,
        size: asset.size ?? asset.byteSizeHint ?? null,
      };
      message.assets.push(normalizedAsset);
      changed();
      return normalizedAsset;
    },
    detach(messageId, assetId) {
      const message = findMessage(messageId);
      if (!message) return;
      message.assets = message.assets.filter((asset) => asset.assetId !== assetId);
      changed();
    },
    removeMessage(id) {
      const index = model.messages.findIndex((message) => message.id === id);
      if (index === -1) return false;
      model.messages.splice(index, 1);
      changed();
      return true;
    },
    /** Alias for virtualized/hidden messages (never a remote delete). */
    hideMessage(id) {
      return controller.removeMessage(id);
    },
    setRole(id, role) {
      const message = findMessage(id);
      if (!message) throw new Error(`unknown fake message id: ${id}`);
      message.role = role;
      changed();
    },
    nextMessageId(prefix = "synthetic-m") {
      messageCounter += 1;
      return `${prefix}${messageCounter}`;
    },
  };
  return controller;
}

// ---------------------------------------------------------------------------
// Content-script environment wired to a fake page + fake timers
// ---------------------------------------------------------------------------

/** MutationObserver double that registers callbacks with the fake document. */
function createFakeMutationObserverClass(doc) {
  return class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.connected = false;
    }
    observe(target, options) {
      void target;
      void options;
      if (!this.connected) {
        doc._registerMutationCallback(this.callback);
        this.connected = true;
      }
    }
    disconnect() {
      if (this.connected) {
        doc._unregisterMutationCallback(this.callback);
        this.connected = false;
      }
    }
    takeRecords() {
      return [];
    }
  };
}

/**
 * Wire a CaptureEngine environment for a fake document.
 * options: {sendMessage, config, debounceMs, isPageVisible, onRisk, tabSessionId, now}
 * Returns { env, timers, setConfig, getConfig, sendMessage, sentMessages,
 *           riskMessages, fireMutation, advance, engineOptions }.
 */
export function createContentEnv(doc, options = {}) {
  const timers = options.timers ?? createFakeTimers();
  const sentMessages = [];
  const configListeners = [];
  let config = {
    capture_enabled: true,
    account_scope: "local-profile-1",
    ...(options.config ?? {}),
  };
  const riskMessages = [];
  const defaultSend = async (message) => {
    if (message && message.type === "cca.events") {
      const events = Array.isArray(message.events) ? message.events : [];
      return { ok: true, queued: events.length, rejected: 0, capture_at_risk: false };
    }
    if (message && message.type === "cca.capture.risk") {
      return { ok: true, capture_at_risk: true };
    }
    if (message && message.type === "cca.content.config") {
      return {
        ok: true,
        config: {
          capture_enabled: config.capture_enabled === true,
          account_scope: config.account_scope,
        },
      };
    }
    return { ok: true };
  };
  const userSend = options.sendMessage;
  const sendMessage = async (message) => {
    sentMessages.push(clone(message));
    if (message && message.type === "cca.capture.risk") riskMessages.push(clone(message));
    const response = userSend ? await userSend(message) : await defaultSend(message);
    return response === undefined ? defaultSend(message) : response;
  };
  const env = {
    document: doc.document,
    location: doc.location,
    now: options.now ?? timers.now,    random: () => 0.5,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    MutationObserver: createFakeMutationObserverClass(doc),
    sendMessage,
    getConfig: async () => ({ ...config }),
    onConfigChanged(listener) {
      configListeners.push(listener);
    },
    isPageVisible: options.isPageVisible ?? (() => true),
    debounceMs: options.debounceMs ?? 600,
    maxWaitMs: options.maxWaitMs,
    promotionConfirmMs: options.promotionConfirmMs,
    tabSessionId: options.tabSessionId ?? "tab-test-1",
    selectorConfidence: options.selectorConfidence ?? 0.9,
    onRisk: options.onRisk,
  };
  // location is a live browser object: keep it a getter so route changes are
  // visible to adapters, matching window.location semantics.
  Object.defineProperty(env, "location", {
    enumerable: true,
    configurable: true,
    get() {
      return doc.location;
    },
  });
  const controller = {
    env,
    timers,
    sentMessages,
    riskMessages,
    fireMutation: () => doc.fireMutation(),
    advance: (ms) => timers.advance(ms),
    async advanceAsync(ms) {
      await timers.advanceAsync(ms);
      return sentMessages;
    },
    getConfig: () => ({ ...config }),
    setConfig(next) {
      config = { ...config, ...next };
      for (const listener of configListeners.slice()) {
        listener({ ...config });
      }
    },
    eventMessages() {
      return sentMessages.filter((message) => message && message.type === "cca.events");
    },
    allEvents() {
      return controller
        .eventMessages()
        .flatMap((message) => (Array.isArray(message.events) ? message.events : []));
    },
  };
  return controller;
}

// ---------------------------------------------------------------------------
// Fake fetch + envelopes
// ---------------------------------------------------------------------------
export function fakeResponse(status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? null);
  const normalizedHeaders = {};
  for (const key of Object.keys(headers)) normalizedHeaders[String(key).toLowerCase()] = headers[key];
  return {
    status,
    headers: {
      get(name) {
        if (name === undefined || name === null) return null;
        const key = String(name).toLowerCase();
        return Object.prototype.hasOwnProperty.call(normalizedHeaders, key) ? normalizedHeaders[key] : null;
      },
    },
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

/**
 * fetch double. `handler(call, calls)` may return a fakeResponse (or a plain
 * object {status, body, headers}) and may be async. Errors thrown become
 * network rejections.
 */
export function createFakeFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = {
      url,
      init,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
    };
    calls.push(call);
    const result = await handler(call, calls);
    if (result === undefined || result === null) return fakeResponse(200, { results: [] });
    if (typeof result.status === "number" && typeof result.text === "function") return result;
    return fakeResponse(result.status ?? 200, result.body ?? { results: [] }, result.headers ?? {});
  };
  return { fetch, calls };
}

let envelopeCounter = 0;
/** Build a valid schema_version=1 envelope for outbox/sender tests. */
export function makeEnvelope(overrides = {}) {
  envelopeCounter += 1;
  const suffix = String(envelopeCounter).padStart(4, "0");
  const eventId = overrides.event_id ?? `test-event-${suffix}`;
  const messageRef = overrides.message_ref !== undefined ? overrides.message_ref : "synthetic-m1";
  const base = {
    schema_version: 1,
    event_id: eventId,
    source: "synthetic_dom",
    account_scope: "local-profile-1",
    event_type: "message_observed",
    observed_at: "2026-10-20T00:00:00.000Z",
    conversation_ref: "conv-synthetic-1",
    message_ref: messageRef,
    source_revision: null,
    payload: {
      message_key: messageRef ?? "synthetic-m1",
      role: "assistant",
      text: `synthetic text ${suffix}`,
      content_kind: "text",
      stream_state: "settled",
      parent_key: null,
      sequence: 1,
      completeness: "visible_dom_only",
      warnings: [],
    },
    provenance: {
      page_path: "/c/conv-synthetic-1",
      capture_method: "dom",
      adapter_id: "synthetic_dom_v1",
      extractor_version: "0.1.0",
      selector_confidence: 0.9,
      tab_session_id: "tab-test",
      page_visible: true,
      observed_client_at: "2026-10-20T00:00:00.000Z",
    },
  };
  const merged = { ...base, ...overrides };
  if (overrides.payload === undefined) merged.payload = clone(base.payload);
  return merged;
}

/** Count events of a given type in a list of envelope-ish objects. */
export function eventsOfType(events, eventType) {
  return (events ?? []).filter((event) => event && event.event_type === eventType);
}
