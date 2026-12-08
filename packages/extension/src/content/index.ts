// Content-script bootstrap. It selects a page adapter (synthetic dev fixture or
// the live ChatGPT DOM adapter) and only scans while capture is enabled.
//
// Security boundary (docs/11 §4): the content script gets a projection of
// cca.config.v1 containing capture_enabled/account_scope only. It never reads
// the token, never calls the localhost API directly, and never persists events —
// chrome.runtime.sendMessage to the background worker is its only exit.
namespace CCA {
  export interface ContentBootstrapEnv {
    document: DocumentLike;
    location: LocationLike;
    /** Injected fake chrome in tests; falls back to globalThis.chrome. */
    chrome?: ChromeLike;
    storage?: ChromeStorageAreaLike;
    sendMessage?: (message: unknown) => Promise<unknown>;
    now?: () => number;
    random?: () => number;
    setTimeout: (handler: () => void, timeoutMs: number) => unknown;
    clearTimeout: (handle: unknown) => void;
    MutationObserver?: MutationObserverCtorLike;
    debounceMs?: number;
    tabSessionId?: string;
    selectorConfidence?: number;
  }

  /**
   * Ask the background for the content-safe config projection.
   *
   * Content scripts never read chrome.storage.local directly: the config key
   * also contains the bearer token, and M1.1 restricts storage.local to trusted
   * extension contexts.  The background validates the sender and returns only
   * these two fields.
   */
  export function readContentConfig(
    sendMessage: (message: unknown) => Promise<unknown>,
  ): Promise<ContentCaptureConfig> {
    return Promise.resolve(sendMessage({ type: "cca.content.config" }))
      .then((response) => {
        if (!isRecord(response) || response.ok !== true || !isRecord(response.config)) {
          return { capture_enabled: false, account_scope: DEFAULT_ACCOUNT_SCOPE };
        }
        const config = response.config;
        return {
          capture_enabled: config.capture_enabled === true,
          account_scope:
            typeof config.account_scope === "string" && config.account_scope.length > 0
              ? config.account_scope
              : DEFAULT_ACCOUNT_SCOPE,
        };
      })
      .catch(() => ({ capture_enabled: false, account_scope: DEFAULT_ACCOUNT_SCOPE }));
  }

  function resolveChrome(env: ContentBootstrapEnv): ChromeLike | null {
    if (env.chrome) return env.chrome;
    const globals = globalThis as unknown as Record<string, unknown>;
    const candidate = globals.chrome;
    if (isRecord(candidate)) return candidate as unknown as ChromeLike;
    return null;
  }

  function resolveSendMessage(env: ContentBootstrapEnv): ((message: unknown) => Promise<unknown>) | null {
    if (typeof env.sendMessage === "function") return env.sendMessage;
    const chromeRef = resolveChrome(env);
    if (!chromeRef || !chromeRef.runtime || typeof chromeRef.runtime.sendMessage !== "function") return null;
    return (message: unknown) => Promise.resolve(chromeRef.runtime.sendMessage(message));
  }

  /** Collect only stable /c/<uuid> links from the normal sidebar. */
  function collectHistoryLinks(document: DocumentLike): { links: Array<{ tail: string; url: string }>; atEnd: boolean; scrollHeight: number; scrollTop: number } {
    const showSidebar = Array.from(document.querySelectorAll("button")).find((button) => {
      const label = (button.getAttribute("aria-label") || button.textContent || "").trim();
      return label === "显示侧边栏" || label === "Show sidebar";
    });
    if (showSidebar && typeof (showSidebar as unknown as { click?: () => void }).click === "function") {
      (showSidebar as unknown as { click: () => void }).click();
    }
    const navs = Array.from(document.querySelectorAll("nav"));
    const links: Array<{ tail: string; url: string }> = [];
    const seen: Record<string, boolean> = {};
    for (const nav of navs) {
      for (const anchor of Array.from(nav.querySelectorAll('a[href*="/c/"]'))) {
        const href = anchor.getAttribute("href") || "";
        const match = href.match(/^\/c\/([a-z0-9-]+)(?:[?#]|$)/i);
        if (!match) continue;
        const tail = match[1].slice(-8);
        if (seen[tail]) continue;
        seen[tail] = true;
        links.push({ tail, url: `https://chatgpt.com/c/${match[1]}` });
      }
    }
    let scroller: { scrollHeight: number; clientHeight: number; scrollTop: number } | null = null;
    for (const nav of navs) {
      for (const candidate of Array.from(nav.querySelectorAll("*"))) {
        const metric = candidate as unknown as {
          scrollHeight?: number;
          clientHeight?: number;
          scrollTop?: number;
        };
        if (
          typeof metric.scrollHeight === "number" &&
          typeof metric.clientHeight === "number" &&
          typeof metric.scrollTop === "number" &&
          metric.scrollHeight > metric.clientHeight + 20
        ) {
          scroller = metric as { scrollHeight: number; clientHeight: number; scrollTop: number };
          break;
        }
      }
      if (scroller) break;
    }
    const scrollHeight = scroller ? scroller.scrollHeight : 0;
    const clientHeight = scroller ? scroller.clientHeight : 0;
    let atEnd = true;
    if (scroller) {
      atEnd = scroller.scrollTop + clientHeight >= scrollHeight - 4;
      scroller.scrollTop = Math.min(scroller.scrollTop + Math.max(120, clientHeight * 0.8), scrollHeight);
    }
    return { links, atEnd, scrollHeight, scrollTop: scroller ? scroller.scrollTop : 0 };
  }

  function historyPageInfo(document: DocumentLike, location: LocationLike): Record<string, unknown> {
    const path = typeof location.pathname === "string" ? decodeURIComponent(location.pathname) : "";
    const match = path.match(/^\/c\/([a-z0-9-]+)(?:\/|$)/i);
    return {
      ok: true,
      path_tail: match ? match[1].slice(-8) : null,
      turns: document.querySelectorAll("[data-turn-key]").length,
      main_count: document.querySelectorAll("main").length,
      main_visible: document.querySelector("main") !== null,
    };
  }

  /** Best-effort page-level diagnostics when no adapter can read the page. */
  function reportUnsupportedPage(env: ContentBootstrapEnv, state: AdapterState): void {
    const sendMessage = resolveSendMessage(env);
    if (!sendMessage) return;
    const status: AdapterStatus = {
      id: "none",
      version: "m2.0.0",
      state,
      recognized_page: false,
      message_count: 0,
      unsupported_count: 0,
      provisional_count: 0,
      last_observation_at: isoNow(typeof env.now === "function" ? env.now() : Date.now()),
      error_count: 0,
      last_error_code: state === "adapter_error" ? "adapter_error" : "unsupported_ui",
      completeness: COMPLETENESS_VISIBLE,
    };
    try {
      void Promise.resolve(sendMessage({ type: "cca.adapter.status", status })).catch(() => undefined);
    } catch {
      // Diagnostics are best effort.
    }
  }

  /**
   * Wire capture on this tab. Returns the engine (or null when the page is not
   * supported / no message channel exists). Testable entry point.
   */
  export function startContentCapture(env: ContentBootstrapEnv): Promise<CaptureEngine | null> {
    const adapter = selectContentPageAdapter(env.document, env.location, {
      tabSessionId: env.tabSessionId,
      selectorConfidence: env.selectorConfidence,
      pagePath: pagePathFromLocation(env.location),
    });
    if (adapter === null) return Promise.resolve(null);
    const sendMessage = resolveSendMessage(env);
    if (!sendMessage) return Promise.resolve(null);

    // Native window.setTimeout/clearTimeout are brand-checked: `env.setTimeout(...)`
    // would call them with `this === env` and throw "Illegal invocation" inside the
    // MutationObserver callback (the browser then swallows it and capture dies).
    // Wrap them so the isolated-world timer functions are invoked with the global
    // receiver. Tests inject plain functions, which are unaffected.
    const rawSetTimeout = env.setTimeout;
    const rawClearTimeout = env.clearTimeout;
    // Fresh projection at start: never pass the raw stored object to the engine.
    const engine = new CaptureEngine({
      document: env.document,
      location: env.location,
      now: env.now,
      random: env.random,
      setTimeout: (handler, timeoutMs) => rawSetTimeout.call(globalThis, handler, timeoutMs),
      clearTimeout: (handle) => rawClearTimeout.call(globalThis, handle),
      MutationObserver: env.MutationObserver,
      debounceMs: env.debounceMs,
      tabSessionId: env.tabSessionId,
      selectorConfidence: env.selectorConfidence,
      adapter,
      sendMessage,
      getConfig: () => readContentConfig(sendMessage),
      onAdapterStatus: (status) => {
        try {
          void Promise.resolve(sendMessage({ type: "cca.adapter.status", status })).catch(() => undefined);
        } catch {
          // Diagnostics are best effort.
        }
      },
      onConfigChanged: (listener) => {
        const chromeRef = resolveChrome(env);
        const onChanged = chromeRef && chromeRef.storage ? chromeRef.storage.onChanged : undefined;
        if (!onChanged || typeof onChanged.addListener !== "function") return;
        onChanged.addListener((changes, areaName) => {
          if (areaName !== "local") return;
          if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY_CONFIG)) return;
          void readContentConfig(sendMessage).then((config) => listener(config));
        });
      },
      isPageVisible: () => {
        const visibility = env.document.visibilityState;
        return visibility !== "hidden";
      },
    });
    return engine.start().then(() => engine);
  }

  /** Bootstrap the engine; it stays idle (no observer) while capture is disabled. */
  export function bootContentCapture(env: ContentBootstrapEnv): Promise<CaptureEngine | null> {
    const adapter = selectContentPageAdapter(env.document, env.location, {
      tabSessionId: env.tabSessionId,
      selectorConfidence: env.selectorConfidence,
      pagePath: pagePathFromLocation(env.location),
    });
    if (adapter === null) {
      if (isChatGptLocation(env.location)) reportUnsupportedPage(env, "unsupported_ui");
      return Promise.resolve(null);
    }
    if (isChatGptAuthLocation(env.location)) {
      reportUnsupportedPage(env, "unsupported_ui");
      return Promise.resolve(null);
    }
    // Starting even while disabled registers the config-change path so a popup
    // toggle can enable capture on an already-open tab.
    return startContentCapture(env);
  }

  // -- browser auto-boot -------------------------------------------------------
  // Only in a real content-script environment: a synthetic page marker must be
  // present, chrome runtime must exist, and tests set __CCA_NO_AUTOBOOT__.
  (function autoBootContentScript(): void {
    const globals = globalThis as unknown as Record<string, unknown>;
    if (globals.__CCA_NO_AUTOBOOT__ === true) return;
    const globalsDocument = globals.document as DocumentLike | undefined;
    const globalsChrome = globals.chrome as ChromeLike | undefined;
    const globalsLocation = (globals.location as LocationLike | undefined) ?? { pathname: "/" };
    if (!globalsDocument || !globalsChrome || !globalsChrome.runtime) return;
    if (!hasContentPage(globalsDocument, globalsLocation)) return;
    if (globals.ccaContentStarted === true) return;
    const globalsSetTimeout = globals.setTimeout;
    const globalsClearTimeout = globals.clearTimeout;
    const globalsMutationObserver = globals.MutationObserver as MutationObserverCtorLike | undefined;
    if (typeof globalsSetTimeout !== "function" || typeof globalsClearTimeout !== "function") return;
    globals.ccaContentStarted = true;

    const env: ContentBootstrapEnv = {
      document: globalsDocument,
      location: globalsLocation,
      chrome: globalsChrome,
      setTimeout: globalsSetTimeout as ContentBootstrapEnv["setTimeout"],
      clearTimeout: globalsClearTimeout as ContentBootstrapEnv["clearTimeout"],
      MutationObserver: globalsMutationObserver,
    };
    // MAIN-world bridge captures the page's own API auth headers. Keep them
    // transient: content forwards a validated minimal subset to the trusted
    // background only; they are never exposed to DOM, archive events or
    // diagnostics. The bridge deliberately offers no re-send request, so page
    // scripts cannot ask it to replay a captured credential.
    const historySendMessage = resolveSendMessage(env);
    const bridgeWindow = globals.window as {
      addEventListener?: (type: string, fn: (event: unknown) => void) => void;
      postMessage?: (message: unknown, targetOrigin: string) => void;
    } | undefined;
    if (historySendMessage && bridgeWindow && typeof bridgeWindow.addEventListener === "function") {
      bridgeWindow.addEventListener("message", (event) => {
        const messageEvent = event as { source?: unknown; origin?: unknown; data?: unknown } | undefined;
        if (!messageEvent || messageEvent.source !== bridgeWindow) return;
        if (typeof messageEvent.origin === "string" && messageEvent.origin !== "https://chatgpt.com") return;
        const data = messageEvent.data;
        if (!isRecord(data) || data.type !== "cca.page_auth" || !isRecord(data.headers)) return;
        const headers: Record<string, string> = {};
        for (const name of ["authorization", "chatgpt-account-id"]) {
          const value = data.headers[name];
          if (typeof value === "string" && value.length > 0 && value.length <= 8192) {
            headers[name] = value;
          }
        }
        if (headers.authorization === undefined) return;
        void Promise.resolve(
          historySendMessage({ type: "cca.history.auth", headers }),
        ).catch(() => undefined);
      });
    }
    // History discovery is page-level, not conversation-level: the dedicated
    // hidden tab starts on "/" before any adapter can report a conversation.
    const engineReady = bootContentCapture(env);
    if (globalsChrome.runtime && globalsChrome.runtime.onMessage) {
      globalsChrome.runtime.onMessage.addListener((
        message: unknown,
        sender: ChromeRuntimeSenderLike,
        sendResponse: ChromeSendResponse,
      ) => {
        if (!isRecord(message)) return;
        if (message.type === "cca.content.capture_window" && sender.id === globalsChrome.runtime.id &&
            typeof message.conversationId === "string") {
          const conversationId = message.conversationId;
          void engineReady.then((engine) => engine
            ? engine.captureWindow(conversationId)
            : { ok: false, reason: "capture_unavailable" })
            .then(sendResponse, () => sendResponse({ ok: false, reason: "capture_window_failed" }));
          return true;
        }
        if (message.type === "cca.history.collect") {
          try {
            sendResponse({ ok: true, ...collectHistoryLinks(globalsDocument) });
          } catch {
            sendResponse({ ok: false, error_code: "history_collect_failed" });
          }
          return true;
        }
        if (message.type === "cca.history.page") {
          try {
            sendResponse(historyPageInfo(globalsDocument, globalsLocation));
          } catch {
            sendResponse({ ok: false, error_code: "history_page_failed" });
          }
          return true;
        }
      });
    }
    void engineReady
      .then((engine) => {
        if (engine === null) return;
        const sendMessage = resolveSendMessage(env);
        // The background broadcasts this after pairing/capture toggles; the
        // content script then re-requests the whitelisted projection instead of
        // reading storage.local (which contains the bearer token).
        if (sendMessage && globalsChrome.runtime && globalsChrome.runtime.onMessage) {
          globalsChrome.runtime.onMessage.addListener((message) => {
            if (!isRecord(message)) return;
            if (message.type === "cca.content.config.changed") {
              void readContentConfig(sendMessage).then((config) => engine.handleConfigChanged(config));
            }
          });
        }
        // SPA route changes: cheapest notification available without polling.
        const globalsWindow = globals.window as {
          addEventListener?: (type: string, fn: () => void) => void;
        } | undefined;
        if (globalsWindow && typeof globalsWindow.addEventListener === "function") {
          globalsWindow.addEventListener("popstate", () => engine.requestRouteCheck());
          // Best effort only: an async sendMessage may not finish before unload,
          // but it gives a just-changed streaming turn one last chance.
          globalsWindow.addEventListener("pagehide", () => {
            void engine.scanNow("pagehide").catch(() => undefined);
          });
          if (globalsDocument.addEventListener) {
            (globalsDocument as unknown as Document).addEventListener("load", (event) => {
              const image = event.target;
              if (image instanceof HTMLImageElement && chatGptImageBlobUrl(image.currentSrc) &&
                  image.closest('[data-testid="generated-image-preview"]')) {
                void engine.scanNow("generated-image-load").catch(() => undefined);
              }
            }, true);
            globalsDocument.addEventListener("visibilitychange", () => {
              if (globalsDocument.visibilityState !== "hidden") engine.requestRouteCheck();
            });
          }
        }
      })
      .catch(() => undefined);
  })();
}
