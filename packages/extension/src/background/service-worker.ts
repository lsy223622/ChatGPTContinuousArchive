// MV3 background service worker wiring: storage-backed config + outbox, the
// single Sender, runtime message API, alarms and action badge.
//
// Message surface (all replies are plain JSON):
//   cca.events       {events:[Envelope]} -> {ok, queued, rejected, duplicates, capture_at_risk}
//     (durable dom_live message/conversation observations also request a throttled
//      provider re-capture of that conversation; never blocks the ACK)
//   cca.status       -> {ok, status: PopupStatus}
//   cca.pair         {server_url,pairing_code,client_name?,account_scope?} -> {ok,...} (never token)
//   cca.set_capture  {enabled} -> {ok, capture_enabled}
//   cca.flush        -> {ok, flush: FlushSummary}
//   cca.capture.risk {at_risk,reason,error_code} -> {ok, capture_at_risk}
//   cca.history.sync {conversationId} -> {ok, conversationId, title, queued, reason?}
//   cca.history.full_capture {conversationId?} -> {ok, conversationId, scroll, sync} | {ok:false, reason}
namespace CCA {
  export interface BackgroundEnv {
    chrome: ChromeLike;
    /** Injected in tests / integration; defaults to globalThis.fetch in a worker. */
    fetch?: FetchLike;
    now?: () => number;
    random?: () => number;
    timeoutMs?: number;
  }

  export interface PairOutcome {
    ok: boolean;
    paired?: boolean;
    error_code?: string;
    account_scope?: string;
    client_name?: string;
    server_time?: string;
  }

  type SenderKind = "internal" | "content" | "extension" | "unknown";

  /** Classify by platform-provided sender fields, never by message content. */
  function classifySender(sender: ChromeRuntimeSenderLike | undefined): SenderKind {
    if (!sender) return "internal"; // direct handleMessage() call in tests
    if (typeof sender.url === "string" && sender.url.startsWith("chrome-extension://")) {
      // Extension pages are trusted even when a test harness opens the popup as
      // a normal tab (sender.tab is present then).
      return "extension";
    }
    if (typeof (sender as { origin?: unknown }).origin === "string" && String((sender as { origin: string }).origin).startsWith("chrome-extension://")) {
      return "extension";
    }
    if (sender.tab && typeof sender.tab.id === "number") return "content";
    const globals = globalThis as unknown as { chrome?: ChromeLike };
    const runtimeId = globals.chrome && globals.chrome.runtime ? globals.chrome.runtime.id : undefined;
    if (typeof sender.id === "string" && typeof runtimeId === "string" && sender.id === runtimeId) {
      return "extension";
    }
    return "unknown";
  }

  /** Map a non-2xx asset-session reply to a short, log-safe error string. */
  function uploadErrorText(status: number, value: unknown): string {
    if (isRecord(value) && isRecord(value.error) && typeof value.error.code === "string") {
      if (value.error.code.length > 0) return value.error.code;
    }
    return `http_${status}`;
  }

  /** Content scripts may only submit observations and read the safe projection. */
  const CONTENT_MESSAGE_TYPES: Record<string, boolean> = {
    "cca.events": true,
    "cca.capture.risk": true,
    "cca.content.config": true,
    "cca.adapter.status": true,
    "cca.history.auth": true,
    "cca.inline_images": true,
  };

  const HISTORY_ALARM = "cca.history.tick";

  // The browser page capture shares one job between manual and scheduled work.
  interface CaptureTabLike {
    id?: number;
    windowId?: number;
    pendingUrl?: string;
    active?: boolean;
    url?: string;
    status?: string;
  }

  interface CaptureTabsLike {
    update?(tabId: number, properties: {url: string}): Promise<CaptureTabLike>;
    query(queryInfo: Record<string, unknown>): Promise<CaptureTabLike[]> | CaptureTabLike[];
    create?(createProperties: Record<string, unknown>): Promise<CaptureTabLike> | CaptureTabLike;
    get?(tabId: number): Promise<CaptureTabLike> | CaptureTabLike;
    remove?(tabId: number): Promise<void> | void;
  }

  interface CaptureScriptingLike {
    executeScript?(details: Record<string, unknown>): Promise<unknown> | unknown;
  }

  const CHATGPT_CONVERSATION_PREFIX = "https://chatgpt.com/c/";
  const CHATGPT_CONVERSATION_URL = /^https:\/\/chatgpt\.com(?:\/g\/g-[a-z0-9-]+)?\/c\/([a-z0-9_-]+)\/?(?:[?#]|$)/i;
  /** Max time to wait for a freshly opened conversation tab to finish loading. */
  const FULL_CAPTURE_TAB_TIMEOUT_MS = 20_000;
  const FULL_CAPTURE_TAB_POLL_MS = 500;
  const FULL_CAPTURE_TOP_LIMITS = { pollMs: 350, nudgeAfterMs: 1750, noProgressMs: 30_000, maxMs: 180_000 };
  const FULL_CAPTURE_MAX_WINDOWS = 2400;
  const FULL_CAPTURE_BOTTOM_WAIT_WINDOWS = 20;
  const FULL_CAPTURE_SESSION_KEY = "cca.full_capture";
  const SCAN_TAB_KEY = "cca.scan_tab";

  type FullCapturePhase = "opening" | "syncing" | "seeking_top" | "scrolling" | "waiting_visible" |
    "saving" | "attachments" | "completed" | "partial" | "failed" | "stopped";

  interface FullCaptureStatus {
    phase: FullCapturePhase;
    conversationId: string;
    title: string | null;
    windows: number;
    percent: number;
    messages: number;
    images: number;
    savedImages: number;
    pendingEvents: number;
    pendingAttachments: number;
    failedAttachments: number;
    reason: string | null;
    automatic?: boolean;
    tabId?: number;
  }

  /** Conversation ids in envelopes look like "chatgpt:<uuid>"; strip the ref prefix. */
  function conversationIdFromRef(ref: unknown): string | null {
    if (typeof ref !== "string" || ref.length === 0) return null;
    const value = ref.indexOf("chatgpt:") === 0 ? ref.slice("chatgpt:".length) : ref;
    if (value.length === 0 || value.length > 128) return null;
    return value;
  }

  /** Same id rules as cca.history.sync: a bounded, non-empty provider id. */
  function normalizeConversationId(value: unknown): string | null {
    if (typeof value !== "string" || value.length === 0 || value.length > 128) return null;
    return value;
  }

  export class BackgroundService {
    private readonly chrome: ChromeLike;
    private readonly fetchImpl: FetchLike;
    private readonly now: () => number;
    private readonly random: () => number;
    private readonly timeoutMs: number;
    private config: CaptureConfig;
    private outbox: Outbox | null;
    private sender: Sender | null;
    private history: HistoryApiSync | null;
    private captureRisk: boolean;
    private lastRiskReason: string | null;
    private contentPendingEvents: number;
    private securityState: SecurityState;
    private securityErrorCode: string | null;
    private adapterStatus: AdapterStatus | null;
    private started: boolean;
    private stopped: boolean;
    private startPromise: Promise<void> | null;
    private listenersRegistered: boolean;
    private readonly onRuntimeMessage: (
      message: unknown,
      senderLike: ChromeRuntimeSenderLike,
      sendResponse: ChromeSendResponse,
    ) => boolean;
    private readonly onAlarm: (alarm: ChromeAlarmLike) => void;
    private readonly onStorageChanged: (
      changes: Record<string, ChromeStorageChangeLike>,
      areaName: string,
    ) => void;
    private readonly onInstalled: (details: Record<string, unknown>) => void;

    constructor(env: BackgroundEnv) {
      if (!env || !env.chrome || !env.chrome.storage || !env.chrome.runtime) {
        throw new Error("BackgroundService requires a chrome-like environment");
      }
      this.chrome = env.chrome;
      const globalFetch = (globalThis as unknown as { fetch?: FetchLike }).fetch;
      const fetchCandidate = typeof env.fetch === "function" ? env.fetch : globalFetch;
      if (typeof fetchCandidate !== "function") {
        throw new Error("BackgroundService requires a fetch implementation");
      }
      // Native `fetch` is brand-checked when called as a method: in a real MV3
      // service worker `this.fetchImpl(url)` throws "Illegal invocation" unless
      // the function is bound to the global scope. Node's fetch is lenient, so
      // only the browser E2E can catch this — bind it explicitly.
      this.fetchImpl = fetchCandidate.bind(globalThis);
      this.now = typeof env.now === "function" ? env.now : () => Date.now();
      this.random = typeof env.random === "function" ? env.random : Math.random;
      this.timeoutMs =
        typeof env.timeoutMs === "number" && env.timeoutMs > 0 ? env.timeoutMs : LIMITS.requestTimeoutMs;
      this.config = createDefaultConfig();
      this.outbox = null;
      this.sender = null;
      this.history = null;
      this.captureRisk = false;
      this.lastRiskReason = null;
      this.contentPendingEvents = 0;
      this.securityState = "ok";
      this.securityErrorCode = null;
      this.adapterStatus = null;
      this.started = false;
      this.stopped = false;
      this.startPromise = null;
      this.listenersRegistered = false;
      this.onRuntimeMessage = (message, senderLike, sendResponse) => {
        void this.handleMessage(message, senderLike).then(
          (response) => {
            try {
              sendResponse(response);
            } catch {
              // Channel closed (page navigated) — response is best effort.
            }
          },
          () => {
            try {
              sendResponse({ ok: false, error_code: "internal_error" });
            } catch {
              // Ignore closed channel.
            }
          },
        );
        return true;
      };
      this.onAlarm = (alarm) => {
        if (!alarm) return;
        void this.start()
          .then(async () => {
            if (alarm.name === HISTORY_ALARM) {
              if (this.history) await this.history.tick();
              return;
            }
            if (alarm.name === ALARM_NAME_FLUSH) {
              await this.flushNow();
            }
          })
          .catch(() => undefined);
      };
      this.onStorageChanged = (changes, areaName) => {
        if (areaName !== "local") return;
        if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY_CONFIG)) return;
        if (!this.started) return;
        void this.reloadConfigFromStorage().catch(() => undefined);
      };
      this.onInstalled = (details) => {
        void this.start()
          .then(() => this.handleInstalled(details))
          .catch(() => undefined);
      };
    }

    /** Register listeners, load persisted state, schedule opportunistic flush. */
    start(): Promise<void> {
      this.registerListeners();
      if (this.startPromise !== null) return this.startPromise;
      this.startPromise = this.doStart().catch((error) => {
        this.startPromise = null;
        throw error;
      });
      return this.startPromise;
    }

    private async doStart(): Promise<void> {
      if (this.stopped) return;
      // The config key holds the bearer token.  Restrict storage.local to
      // trusted extension contexts (popup/background) before loading it.  A
      // content script gets only the whitelisted projection over messages.
      const isolated = await this.restrictStorageAccess();
      // Config: load persisted, or write defaults on first run.
      let stored: Record<string, unknown> | undefined;
      try {
        const items = await this.chrome.storage.local.get(STORAGE_KEY_CONFIG);
        stored = items ? (items[STORAGE_KEY_CONFIG] as Record<string, unknown> | undefined) : undefined;
      } catch {
        stored = undefined;
      }
      if (stored === undefined || stored === null) {
        this.config = createDefaultConfig();
        await this.saveConfig(this.config);
      } else {
        this.config = normalizeConfig(stored);
      }
      if (!isolated) {
        // Fail closed: if storage.local cannot be restricted, do not keep or use
        // a bearer token in a content-readable area.  Best effort removal is
        // reported as sanitize_failed if the storage write also fails.
        this.securityState = "blocked";
        this.securityErrorCode = "storage_isolation_unavailable";
        this.config = {
          ...this.config,
          token: null,
          token_id: null,
          paired_at: null,
          capture_enabled: false,
        };
        const sanitized = await this.saveConfig(this.config);
        if (!sanitized) this.securityErrorCode = "storage_isolation_sanitize_failed";
      }
      const storage = this.createStorageAdapter();
      const outbox = new Outbox({
        storage,
        now: this.now,
        random: this.random,
      });
      await outbox.load();
      this.outbox = outbox;
      this.sender = new Sender({
        outbox,
        getConfig: () => this.config,
        fetch: this.fetchImpl,
        now: this.now,
        random: this.random,
        timeoutMs: this.timeoutMs,
        eventsTimeoutMs: LIMITS.eventsTimeoutMs,
        setStatus: () => {
          void this.updateBadge().catch(() => undefined);
        },
      });
      const actionRequiredPaused = outbox.isPausedForActionRequired();
      if (this.config.token !== null && !actionRequiredPaused) {
        void Promise.resolve(this.sender.notifyPaired())
          .then(() => this.sender?.flush())
          .catch(() => undefined);
      }
      this.history = new HistoryApiSync({
        chrome: this.chrome,
        fetch: this.fetchImpl,
        accountScope: this.config.account_scope,
        capturePage: (item, interrupted) => this.captureScheduledPage(item, interrupted),
        finishPageBatch: () => this.closeScanWindow(),
        canCapturePage: () => this.config.capture_enabled && !!this.config.token,
        historyBusy: () => this.fullCaptureRunning,
        setAccountScope: async (scope: string) => {
          if (this.config.account_scope === scope) return;
          const nextConfig: CaptureConfig = {
            ...this.config,
            account_scope: scope,
          };
          if (await this.saveConfig(nextConfig)) {
            this.config = nextConfig;
            await this.notifyContentScripts();
          }
        },
        enqueue: async (events: Envelope[]) => {
          const outcome = await outbox.enqueue(events);
          return {
            ok: outcome.ok,
            queued: outcome.queued,
            duplicates: outcome.duplicates,
            rejected: outcome.rejected,
          };
        },
        lookupAsset: async (assetKey: string, accountScope?: string) => {
          if (!this.config.token) return null;
          try {
            const scopeQuery = accountScope
              ? `&account_scope=${encodeURIComponent(accountScope)}`
              : "";
            const response = await this.fetchImpl(
              `${this.config.server_url.replace(/\/$/, "")}/v1/assets/lookup?asset_key=${encodeURIComponent(assetKey)}${scopeQuery}`,
              {
                method: "GET",
                headers: {
                  Authorization: `Bearer ${this.config.token}`,
                  Accept: "application/json",
                },
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
              },
            );
            if (response.status !== 200) return null;
            const value = await response.json();
            if (!isRecord(value)) return null;
            return {
              asset_ref_id: typeof value.asset_ref_id === "string" ? value.asset_ref_id : null,
              status: typeof value.status === "string" ? value.status : null,
            };
          } catch {
            return null;
          }
        },
        uploadAsset: async (
          assetRefId: string,
          bytes: ArrayBuffer,
          mimeType: string,
          sha256: string,
        ) => {
          if (!this.config.token) return false;
          try {
            const response = await this.fetchImpl(
              `${this.config.server_url.replace(/\/$/, "")}/v1/assets?asset_ref_id=${encodeURIComponent(assetRefId)}`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${this.config.token}`,
                  "Content-Type": mimeType,
                  "X-CCA-Expected-SHA256": sha256,
                },
                body: bytes,
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
              },
            );
            return response.status === 200;
          } catch {
            return false;
          }
        },
        publishCatalog: async (
          items: CatalogItem[],
          complete: boolean,
          accountScope: string,
          accountEmail?: string,
        ) => {
          if (!this.config.token) return false;
          try {
            const response = await this.fetchImpl(
              `${this.config.server_url.replace(/\/$/, "")}/v1/catalog`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${this.config.token}`,
                  "Content-Type": "application/json",
                  Accept: "application/json",
                },
                body: JSON.stringify({
                  schema_version: 1,
                  account_scope: accountScope,
                  ...(accountEmail ? { account_email: accountEmail } : {}),
                  complete,
                  items,
                }),
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
              },
            );
            return response.status === 200;
          } catch {
            return false;
          }
        },
        // Chunked upload session protocol (large attachments). These bypass the
        // 8s request timeout used for pairing/events because a chunk can take
        // longer on a large file, and the history engine has its own retry loop.
        createAssetUpload: async (
          assetRefId: string,
          sizeBytes: number,
          mimeType: string | null,
        ) => {
          if (!this.config.token) {
            return { ok: false, sessionId: null, chunkSize: 0, error: "unpaired" };
          }
          try {
            const response = await this.fetchImpl(
              `${this.config.server_url.replace(/\/$/, "")}/v1/assets/sessions`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${this.config.token}`,
                  "Content-Type": "application/json",
                  Accept: "application/json",
                },
                body: JSON.stringify({
                  asset_ref_id: assetRefId,
                  size_bytes: sizeBytes,
                  mime_type: mimeType,
                }),
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
              },
            );
            const value: unknown = await response.json().catch(() => null);
            if (response.status !== 200) {
              return {
                ok: false,
                sessionId: null,
                chunkSize: 0,
                error: uploadErrorText(response.status, value),
              };
            }
            if (
              !isRecord(value) ||
              typeof value.session_id !== "string" ||
              value.session_id.length === 0
            ) {
              return { ok: false, sessionId: null, chunkSize: 0, error: "invalid_response" };
            }
            const chunkSize =
              typeof value.chunk_size === "number" && value.chunk_size > 0 ? value.chunk_size : 0;
            return { ok: true, sessionId: value.session_id, chunkSize, error: null };
          } catch {
            return { ok: false, sessionId: null, chunkSize: 0, error: "network_error" };
          }
        },
        uploadAssetChunk: async (
          _assetRefId: string,
          sessionId: string,
          index: number,
          bytes: ArrayBuffer,
        ) => {
          if (!this.config.token) {
            return { ok: false, receivedBytes: 0, nextIndex: index, error: "unpaired" };
          }
          try {
            const response = await this.fetchImpl(
              `${this.config.server_url.replace(/\/$/, "")}/v1/assets/sessions/${encodeURIComponent(sessionId)}/chunks?index=${encodeURIComponent(String(index))}`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${this.config.token}`,
                  "Content-Type": "application/octet-stream",
                  Accept: "application/json",
                },
                body: bytes,
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
              },
            );
            const value: unknown = await response.json().catch(() => null);
            if (response.status !== 200) {
              return {
                ok: false,
                receivedBytes: 0,
                nextIndex: index,
                error: uploadErrorText(response.status, value),
              };
            }
            if (!isRecord(value)) {
              return { ok: false, receivedBytes: 0, nextIndex: index, error: "invalid_response" };
            }
            const receivedBytes =
              typeof value.received_bytes === "number" ? value.received_bytes : 0;
            const nextIndex =
              typeof value.next_index === "number" ? value.next_index : index + 1;
            return { ok: true, receivedBytes, nextIndex, error: null };
          } catch {
            return { ok: false, receivedBytes: 0, nextIndex: index, error: "network_error" };
          }
        },
        completeAssetUpload: async (_assetRefId: string, sessionId: string) => {
          if (!this.config.token) {
            return { ok: false, status: null, error: "unpaired" };
          }
          try {
            const response = await this.fetchImpl(
              `${this.config.server_url.replace(/\/$/, "")}/v1/assets/sessions/${encodeURIComponent(sessionId)}/complete`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${this.config.token}`,
                  Accept: "application/json",
                },
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
              },
            );
            const value: unknown = await response.json().catch(() => null);
            if (response.status !== 200) {
              return { ok: false, status: null, error: uploadErrorText(response.status, value) };
            }
            if (!isRecord(value)) {
              return { ok: false, status: null, error: "invalid_response" };
            }
            return {
              ok: true,
              status: typeof value.status === "string" ? value.status : null,
              error: null,
            };
          } catch {
            return { ok: false, status: null, error: "network_error" };
          }
        },
        abandonAssetUpload: async (_assetRefId: string, sessionId: string) => {
          if (!this.config.token) return;
          try {
            await this.fetchImpl(
              `${this.config.server_url.replace(/\/$/, "")}/v1/assets/sessions/${encodeURIComponent(sessionId)}`,
              {
                method: "DELETE",
                headers: {
                  Authorization: `Bearer ${this.config.token}`,
                  Accept: "application/json",
                },
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
              },
            );
          } catch {
            // Abandon failures are not retried; the session TTL cleans them up.
          }
        },
        now: this.now,
        random: this.random,
      });
      if (this.config.token !== null) {
        void this.history
          .autoStart()
          .then(() => this.history?.tick())
          .catch(() => undefined);
      }
      try {
        await this.ensureAlarm(ALARM_NAME_FLUSH, { periodInMinutes: 1, delayInMinutes: 1 });
        // Poll more often than the incremental action interval, so actions
        // taken between alarms don't wait almost two intervals for the next job.
        await this.ensureAlarm(HISTORY_ALARM, { periodInMinutes: 0.5, delayInMinutes: 0.5 });
      } catch {
        // Alarms are opportunistic only; outbox durability does not depend on it.
      }
      this.started = true;
      await this.updateBadge();
      if (this.config.token && this.securityState === "ok" && !actionRequiredPaused) {
        void this.flushNow().catch(() => undefined);
      }
    }

    stop(): void {
      this.stopped = true;
      this.started = false;
    }

    private async ensureAlarm(name: string, alarmInfo: { periodInMinutes: number; delayInMinutes: number }): Promise<void> {
      const alarms = this.chrome.alarms as { get?: (n: string) => Promise<unknown>; create: (n: string, info: unknown) => Promise<void> | void } | undefined;
      if (!alarms) return;
      if (typeof alarms.get === "function") {
        const existing = await Promise.resolve(alarms.get(name));
        if (existing) return;
      }
      await Promise.resolve(alarms.create(name, alarmInfo));
    }

    private registerListeners(): void {
      if (this.listenersRegistered) return;
      this.listenersRegistered = true;
      this.chrome.runtime.onMessage.addListener(this.onRuntimeMessage);
      if (this.chrome.alarms && this.chrome.alarms.onAlarm) {
        this.chrome.alarms.onAlarm.addListener(this.onAlarm);
      }
      if (this.chrome.storage && this.chrome.storage.onChanged) {
        this.chrome.storage.onChanged.addListener(this.onStorageChanged);
      }
      if (this.chrome.runtime.onInstalled) {
        this.chrome.runtime.onInstalled.addListener(this.onInstalled);
      }
    }

    private createStorageAdapter(): OutboxStorageLike {
      const local = this.chrome.storage.local;
      return {
        get: async (key: string) => {
          const items = await local.get(key);
          if (!items) return undefined;
          const value = items[key];
          return isRecord(value) ? value : undefined;
        },
        set: async (key: string, value: unknown) => {
          await local.set({ [key]: value });
        },
      };
    }

    private async saveConfig(config: CaptureConfig): Promise<boolean> {
      try {
        await this.chrome.storage.local.set({ [STORAGE_KEY_CONFIG]: cloneJson(config) });
        return true;
      } catch {
        return false;
      }
    }

    private async restrictStorageAccess(): Promise<boolean> {
      const local = this.chrome.storage.local as ChromeStorageAreaLike & {
        setAccessLevel?: (options: { accessLevel: string }) => Promise<void> | void;
      };
      if (typeof local.setAccessLevel !== "function") {
        this.securityState = "blocked";
        this.securityErrorCode = "storage_isolation_unavailable";
        return false;
      }
      try {
        // A service-worker restart can race with extension startup; retry a
        // transient failure a couple of times before failing closed.
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await Promise.resolve(local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }));
            this.securityState = "ok";
            this.securityErrorCode = null;
            return true;
          } catch (error) {
            lastError = error;
            if (attempt < 2) {
              await new Promise<void>((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
            }
          }
        }
        void lastError;
        // Fail closed: no token/pair/send while content scripts could read the
        // credential-bearing key.  The caller sanitizes the stored config.
        this.securityState = "blocked";
        this.securityErrorCode = "storage_isolation_unavailable";
        return false;
      } catch {
        this.securityState = "blocked";
        this.securityErrorCode = "storage_isolation_unavailable";
        return false;
      }
    }

    /** Tell open content scripts to re-request the safe config projection. */
    private async notifyContentScripts(): Promise<void> {
      const tabs = this.chrome.tabs;
      if (!tabs) return;
      try {
        let openTabs: Array<{ id?: number }>;
        try {
          openTabs = await Promise.resolve(
            tabs.query({ url: ["https://chatgpt.com/*", "http://127.0.0.1/*"] }),
          );
        } catch {
          openTabs = await Promise.resolve(tabs.query({}));
        }
        for (const tab of openTabs) {
          if (!tab || typeof tab.id !== "number") continue;
          try {
            await Promise.resolve(
              tabs.sendMessage(tab.id, { type: "cca.content.config.changed" }),
            );
          } catch {
            // Tabs without this content script reject; harmless.
          }
        }
      } catch {
        // Tab notification is best effort; storage.onChanged is the fallback.
      }
    }

    private async reloadConfigFromStorage(): Promise<void> {
      // While blocked, never reload a token from content-readable storage.
      if (this.securityState === "blocked") return;
      try {
        const prevToken = this.config.token;
        const items = await this.chrome.storage.local.get(STORAGE_KEY_CONFIG);
        const raw = items ? items[STORAGE_KEY_CONFIG] : undefined;
        this.config = normalizeConfig(raw);
        if (this.sender && this.config.token && this.config.token !== prevToken) {
          await this.sender.notifyPaired();
        }
        await this.updateBadge();
      } catch {
        // Storage may be unavailable; keep the in-memory config.
      }
    }

    private async handleInstalled(_details: Record<string, unknown>): Promise<void> {
      // start() always seeds defaults when storage is empty.  Do not write
      // config here: an onInstalled event can race with a pairing save and
      // overwrite a just-issued token with defaults.
      await this.updateBadge();
    }

    /** Runtime message dispatcher (also called directly by tests). */
    async handleMessage(message: unknown, senderLike?: ChromeRuntimeSenderLike): Promise<unknown> {
      if (!this.started) {
        try {
          await this.start();
        } catch {
          return { ok: false, error_code: "not_started" };
        }
      }
      const type = isRecord(message) && typeof message.type === "string" ? message.type : null;
      if (type === null) return { ok: false, error_code: "invalid_request" };
      const senderKind = classifySender(senderLike);
      if (senderKind === "unknown") {
        return { ok: false, error_code: "forbidden_sender" };
      }
      if (senderKind === "content" && !CONTENT_MESSAGE_TYPES[type]) {
        // A page-adjacent content script may only submit observations and ask
        // for its config projection; pairing/capture/flush/export are admin.
        return { ok: false, error_code: "forbidden_sender" };
      }
      try {
        switch (type) {
          case "cca.inline_images": {
            if (senderKind !== "content" || !senderLike?.url?.startsWith("https://chatgpt.com/")) {
              return { ok: false, error_code: "forbidden_sender" };
            }
            return await this.handleInlineImages(message as Record<string, unknown>);
          }
          case "cca.events":
            return await this.handleEvents(message as Record<string, unknown>);
          case "cca.content.config":
            return {
              ok: true,
              config: {
                capture_enabled: this.config.capture_enabled === true,
                account_scope: this.config.account_scope,
              },
            };
          case "cca.status":
            return { ok: true, status: await this.getStatus() };
          case "cca.pair":
            return await this.handlePair(message as Record<string, unknown>);
          case "cca.set_capture":
            return await this.handleSetCapture(message as Record<string, unknown>);
          case "cca.flush":
            return { ok: true, flush: await this.flushNow() };
          case "cca.capture.risk":
            return await this.handleCaptureRisk(message as Record<string, unknown>);
          case "cca.adapter.status":
            return await this.handleAdapterStatus(message as Record<string, unknown>);
          case "cca.history.auth":
            if (
              senderKind !== "content" ||
              typeof senderLike?.url !== "string" ||
              !senderLike.url.startsWith("https://chatgpt.com/")
            ) {
              return { ok: false, error_code: "forbidden_sender" };
            }
            if (!isRecord((message as Record<string, unknown>).headers)) {
              return { ok: false, error_code: "invalid_request" };
            }
            return await this.history?.onAuth(
              (message as Record<string, unknown>).headers as Record<string, unknown>,
            );
          case "cca.security.retry":
            return await this.retryStorageIsolation();
          case "cca.quarantine.export":
            if (!this.outbox) return { ok: false, error_code: "not_started" };
            return await this.outbox.exportRejected();
          case "cca.quarantine.retry":
            if (!this.outbox) return { ok: false, error_code: "not_started" };
            return await this.outbox.retryRejected();
          case "cca.quarantine.clear":
            if (!this.outbox) return { ok: false, error_code: "not_started" };
            return await this.outbox.clearRejected();
          case "cca.history.status": {
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            const capture = await this.getFullCaptureStatus();
            return { ok: true, status: { ...await this.history?.status(capture?.automatic ? capture.conversationId : undefined), full_capture: capture } };
          }
          case "cca.history.start":
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            if (!this.config.capture_enabled) return { ok: false, error_code: "capture_disabled" };
            return await this.history?.start();
          case "cca.history.full_scan":
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            if (!this.config.capture_enabled) return { ok: false, error_code: "capture_disabled" };
            return await this.history?.fullScan();
          case "cca.history.sync": {
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            const conversationId = isRecord(message) ? message.conversationId : null;
            if (
              typeof conversationId !== "string" ||
              conversationId.length === 0 ||
              conversationId.length > 128
            ) {
              return { ok: false, error_code: "invalid_request" };
            }
            if (!this.history) return { ok: false, reason: "history_unavailable" };
            return await this.history.syncNow(conversationId);
          }
          case "cca.history.full_capture":
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            return await this.captureFullThread(message as Record<string, unknown>);
          case "cca.history.full_capture.stop":
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            this.fullCaptureStop = true;
            if (this.fullCaptureRunning && this.fullCaptureStatus?.automatic) await this.history?.stop();
            return { ok: true };
          case "cca.history.stop":
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            if (this.fullCaptureStatus?.automatic) this.fullCaptureStop = true;
            return await this.history?.stop();
          case "cca.history.tick":
            if (senderKind !== "extension") return { ok: false, error_code: "forbidden_sender" };
            return await this.history?.tick();
          default:
            return { ok: false, error_code: "unknown_message_type" };
        }
      } catch {
        return { ok: false, error_code: "internal_error" };
      }
    }

    async getStatus(): Promise<PopupStatus> {
      if (!this.outbox || !this.sender) {
        return buildStatus({
          config: this.config,
          stats: emptyOutboxStats(),
          sender: {
            auth_state: "unpaired",
            stopped: false,
            last_flush_at: null,
            last_http_status: null,
            last_error_code: null,
          },
          captureRisk: this.captureRisk,
          contentPendingEvents: this.contentPendingEvents,
          securityState: this.securityState,
          securityErrorCode: this.securityErrorCode,
          adapter: this.adapterStatus,
        });
      }
      return buildStatus({
        config: this.config,
        stats: this.outbox.stats(),
        sender: this.sender.getStatus(),
        captureRisk: this.captureRisk,
        contentPendingEvents: this.contentPendingEvents,
        securityState: this.securityState,
        securityErrorCode: this.securityErrorCode,
        adapter: this.adapterStatus,
      });
    }

    async flushNow(): Promise<FlushSummary> {
      if (this.securityState === "blocked") {
        return {
          attempted: 0,
          sent: 0,
          durable: 0,
          duplicate: 0,
          invalid: 0,
          retryable: 0,
          http_status: null,
          stopped: true,
          error_code: "storage_isolation_unavailable",
          next_attempt_at: null,
        };
      }
      if (!this.sender) {
        return {
          attempted: 0,
          sent: 0,
          durable: 0,
          duplicate: 0,
          invalid: 0,
          retryable: 0,
          http_status: null,
          stopped: false,
          error_code: "not_started",
          next_attempt_at: null,
        };
      }
      const summary = await this.sender.flush();
      await this.updateBadge();
      return summary;
    }

    private inlineImagesTail: Promise<void> = Promise.resolve();

    private handleInlineImages(message: Record<string, unknown>): Promise<unknown> {
      const next = this.inlineImagesTail.then(() => this.captureInlineImages(message));
      this.inlineImagesTail = next.then(() => undefined, () => undefined);
      return next;
    }

    private async captureInlineImages(message: Record<string, unknown>): Promise<unknown> {
      const scope = message.scope;
      if (!this.history || !this.sender || !this.config.token || !this.config.capture_enabled ||
          scope !== this.config.account_scope || !Array.isArray(message.items)) return {ok: false};
      const singleImage = message.items.length === 1;
      const items = message.items.slice(0, 12).filter((item) =>
        isRecord(item) && typeof item.key === "string" && /^chatgpt:[A-Za-z0-9_-]{1,96}:inline:[a-f0-9]{16}$/.test(item.key) &&
        (inlineImageUrl(item.url) || (singleImage &&
          typeof item.encoded === "string" && typeof item.mime === "string")));
      await this.sender.flush();
      const saved: string[] = [];
      for (const item of items) {
        if (scope !== this.config.account_scope) break;
        const stored = typeof item.encoded === "string"
          ? await this.history.captureInlineImageBytes(item.key, item.encoded, item.mime, scope)
          : await this.history.captureInlineImage(item.key, item.url, scope);
        if (stored) saved.push(item.key as string);
      }
      return {ok: true, archived: saved.length, saved};
    }

    private async handleEvents(message: Record<string, unknown>): Promise<unknown> {
      const events = message.events;
      if (!Array.isArray(events)) {
        return { ok: false, error_code: "invalid_request" };
      }
      if (events.length > LIMITS.maxContentEventsPerMessage) {
        return { ok: false, error_code: "too_many_events", max_events: LIMITS.maxContentEventsPerMessage };
      }
      if (!this.outbox) return { ok: false, error_code: "not_started" };
      const outcome = await this.outbox.enqueue(events as Envelope[]);
      if (!outcome.ok) {
        return {
          ok: false,
          error_code: outcome.error_code,
          queued: 0,
          rejected: 0,
          capture_at_risk: outcome.capture_at_risk,
          results: outcome.results,
        };
      }
      if (outcome.queued > 0) {
        // Provider-first: the live DOM event is durable already, so ask the
        // provider for the authoritative text of the same conversation. This is
        // best effort and must not delay the page ACK.
        this.requestRealtimeHistorySync(events as Envelope[]);
        if (this.sender) {
          // Durability happened before this response; flushing is opportunistic.
          void this.flushNow().catch(() => undefined);
        }
      }
      return {
        ok: true,
        queued: outcome.queued,
        rejected: outcome.rejected,
        duplicates: outcome.duplicates,
        pending: outcome.pending,
        capture_at_risk: outcome.capture_at_risk,
        results: outcome.results,
      };
    }

    /**
     * Provider-first: after live DOM events are durable, let the history API
     * re-capture the authoritative provider text for those conversations.
     * Best effort and non-blocking — the DOM fallback already preserves the
     * observation, and unknown conversations are ignored by the history engine.
     */
    private requestRealtimeHistorySync(events: Envelope[]): void {
      try {
        if (!this.history) return;
        const ids = new Set<string>();
        for (const event of events) {
          if (!event || event.source !== SOURCE_DOM_LIVE) continue;
          if (event.event_type !== "message_observed" && event.event_type !== "conversation_observed") continue;
          const id = conversationIdFromRef(event.conversation_ref);
          if (id !== null) ids.add(id);
        }
        for (const id of ids) {
          if (this.fullCaptureRunning && id === this.fullCaptureStatus?.conversationId) continue;
          try {
            this.history.requestRealtimeSync(id);
          } catch {
            // One conversation must not stop the rest of the batch.
          }
        }
      } catch {
        // Never let provider-first capture break the page ACK path.
      }
    }

    private fullCaptureStatus: FullCaptureStatus | null = null;
    private fullCaptureRunning = false;
    private fullCaptureStop = false;

    private async getFullCaptureStatus(): Promise<FullCaptureStatus | null> {
      if (this.fullCaptureStatus) return this.fullCaptureStatus;
      const session = await this.chrome.storage.session?.get(FULL_CAPTURE_SESSION_KEY);
      const previous = session?.[FULL_CAPTURE_SESSION_KEY] as FullCaptureStatus | undefined;
      if (previous && !["completed", "partial", "failed", "stopped"].includes(previous.phase)) {
        return { ...previous, phase: "partial", reason: "capture_interrupted" };
      }
      return previous ?? null;
    }

    private async updateFullCapture(update: Partial<FullCaptureStatus>): Promise<void> {
      if (!this.fullCaptureStatus) return;
      const status = { ...this.fullCaptureStatus, ...update };
      this.fullCaptureStatus = status;
      try {
        await this.chrome.storage.session?.set({ [FULL_CAPTURE_SESSION_KEY]: status });
      } catch {
        // Progress remains available for the lifetime of the worker.
      }
    }

    private async captureFullThread(message: Record<string, unknown>): Promise<Record<string, unknown>> {
      const raw = isRecord(message) ? message.conversationId : undefined;
      let conversationId: string | null = null;
      if (typeof raw === "string") {
        conversationId = normalizeConversationId(raw);
        if (conversationId === null) return { ok: false, error_code: "invalid_request" };
      } else if (raw !== undefined && raw !== null) {
        return { ok: false, error_code: "invalid_request" };
      }
      const tabs = (this.chrome as unknown as { tabs?: CaptureTabsLike }).tabs;
      if (!tabs || typeof tabs.query !== "function") {
        return { ok: false, error_code: "tabs_unavailable", conversationId };
      }
      if (this.fullCaptureRunning) return { ok: false, reason: "capture_busy" };
      if (message.background === true && (!this.config.capture_enabled || !this.config.token)) {
        return { ok: false, reason: this.config.capture_enabled ? "not_paired" : "capture_disabled" };
      }
      if (conversationId === null) conversationId = await this.activeConversationId(tabs);
      if (conversationId === null) return { ok: false, reason: "not_chatgpt_tab", conversationId };
      if (this.fullCaptureRunning) return { ok: false, reason: "capture_busy" };
      const id = conversationId;
      const work = this.startFullCapture(id, null, false, () => this.runFullCapture(tabs, id))
        .finally(() => this.closeScanWindow());
      if (message.background === true) {
        void work.catch(() => undefined);
        return { ok: true, started: true, conversationId };
      }
      return work;
    }

    private startFullCapture(
      conversationId: string, title: string | null, automatic: boolean, work: () => Promise<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> {
      this.fullCaptureRunning = true;
      this.fullCaptureStop = false;
      this.fullCaptureStatus = {
        phase: "opening", conversationId, title, automatic, windows: 0, percent: 0,
        messages: 0, images: 0, savedImages: 0, pendingEvents: 0, reason: null,
        pendingAttachments: 0, failedAttachments: 0,
      };
      return work().then(async (result) => {
        const reason = typeof result.reason === "string" ? result.reason : null;
        await this.updateFullCapture({
          reason,
          phase: reason === "capture_stopped" ? "stopped" :
            result.ok === true ? "completed" : this.fullCaptureStatus?.windows ? "partial" : "failed",
        });
        return result;
      }).finally(() => { this.fullCaptureRunning = false; });
    }

    private async ownedScanTab(tabs: CaptureTabsLike): Promise<number | null> {
      const saved = (await this.chrome.storage.session?.get(SCAN_TAB_KEY))?.[SCAN_TAB_KEY];
      if (!isRecord(saved) || typeof saved.id !== "number" || typeof saved.windowId !== "number") return null;
      try {
        const tab = await tabs.get?.(saved.id);
        const current = (tab?.pendingUrl || tab?.url || "").match(CHATGPT_CONVERSATION_URL)?.[1];
        if (current && tab?.windowId === saved.windowId && CHATGPT_CONVERSATION_PREFIX + current === saved.url) return saved.id;
      } catch { /* User closed the scan window. */ }
      return null;
    }

    private async openScanWindow(tabs: CaptureTabsLike, conversationId: string): Promise<number | null> {
      const url = CHATGPT_CONVERSATION_PREFIX + conversationId;
      const id = await this.ownedScanTab(tabs);
      const windows = (this.chrome as unknown as { windows: {
        create(options: Record<string, unknown>): Promise<{tabs?: CaptureTabLike[]}>;
      } }).windows;
      const tab = id !== null && tabs.update ? await tabs.update(id, {url}) :
        (await windows.create({url, type: "popup", focused: true, width: 1040, height: 880})).tabs?.[0];
      if (tab?.id === undefined || tab.windowId === undefined) return null;
      await this.chrome.storage.session?.set({[SCAN_TAB_KEY]: {id: tab.id, windowId: tab.windowId, url}});
      return tab.id;
    }

    private async closeScanWindow(): Promise<void> {
      if (this.fullCaptureRunning) return;
      const tabs = (this.chrome as unknown as { tabs?: CaptureTabsLike }).tabs;
      if (!tabs?.remove) return;
      const id = await this.ownedScanTab(tabs);
      if (id === null || this.fullCaptureRunning) return;
      await this.chrome.storage.session?.set({[SCAN_TAB_KEY]: null});
      try { await tabs.remove(id); } catch { /* Already closed. */ }
    }

    private async captureScheduledPage(item: HistoryApiItem, interrupted: () => string | null): Promise<string | null> {
      const tabs = (this.chrome as unknown as { tabs?: CaptureTabsLike }).tabs;
      if (!tabs?.get || !tabs.remove) return "capture_unavailable";
      const id = normalizeConversationId(item.id);
      if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return "thread_not_ready";
      if (this.fullCaptureRunning) return "capture_busy";
      const scope = this.config.account_scope;
      const stop = () => interrupted() ?? (this.config.capture_enabled && this.config.token ? null : "capture_disabled");
      const deferred = stop();
      if (deferred) return deferred;
      const result = await this.startFullCapture(id, item.title ?? null, true, async () => {
        try {
          await this.updateFullCapture({ phase: "opening" });
          const tabId = await this.openScanWindow(tabs, id);
          if (typeof tabId !== "number") return { ok: false, reason: "thread_not_ready" };
          await this.updateFullCapture({ tabId });
          await this.waitForTabComplete(tabs, tabId);
          const reason = stop() ?? (await this.capturePageWindow(
            tabId, id, item.firstVisibleMessageId ?? null, item.lastVisibleMessageId ?? null, scope, stop, item.mediaMessageRefs,
          )).reason;
          return { ok: reason === null, reason };
        } catch {
          return { ok: false, reason: "capture_failed" };
        } finally {
          await this.updateFullCapture({ tabId: undefined });
        }
      });
      return result.ok === true ? null : typeof result.reason === "string" ? result.reason : "capture_failed";
    }

    private async runFullCapture(tabs: CaptureTabsLike, conversationId: string): Promise<Record<string, unknown>> {
      const scope = this.config.account_scope;
      try {
        await this.updateFullCapture({ phase: "opening" });
        const tabId = await this.findOrOpenConversationTab(tabs, conversationId);
        if (tabId === null) {
          return { ok: false, conversationId, reason: "not_chatgpt_tab" };
        }
        let sync: unknown = null;
        await this.updateFullCapture({ phase: "syncing" });
        if (this.history) {
          try {
            sync = await this.history.syncNow(conversationId, true);
          } catch {
            sync = { ok: false, reason: "sync_failed" };
          }
        }
        const firstMessageId = isRecord(sync) && typeof sync.firstVisibleMessageId === "string"
          ? sync.firstVisibleMessageId : null;
        const lastMessageId = isRecord(sync) && typeof sync.lastVisibleMessageId === "string"
          ? sync.lastVisibleMessageId : null;
        if (this.fullCaptureStop) return { ok: false, reason: "capture_stopped" };
        await this.updateFullCapture({
          phase: "seeking_top", title: isRecord(sync) && typeof sync.title === "string" ? sync.title : null,
        });
        const capture = await this.capturePageWindow(tabId, conversationId, firstMessageId, lastMessageId, scope, () => null,
          isRecord(sync) && Array.isArray(sync.mediaMessageRefs) ? sync.mediaMessageRefs : []);
        if (capture.reason && !["media_message_missing", "media_incomplete", "top_unverified", "bottom_unverified"].includes(capture.reason)) {
          return { ok: false, conversationId, reason: capture.reason, sync };
        }
        if (!capture.reason) await this.history?.pageCaptured(conversationId);
        let attachmentReason: string | null = null;
        if (this.history) {
          for (;;) {
            const attachments = await this.history.threadAttachments(conversationId);
            await this.updateFullCapture({ pendingAttachments: attachments.pending, failedAttachments: attachments.failed });
            if (this.fullCaptureStop) return { ok: false, conversationId, reason: "capture_stopped", sync };
            if (scope !== this.config.account_scope) return { ok: false, conversationId, reason: "account_changed", sync };
            if (!attachments.pending) {
              if (attachments.failed) attachmentReason = "attachments_incomplete";
              break;
            }
            await this.updateFullCapture({ phase: "attachments" });
            if (!await this.history.captureThreadAttachment(conversationId)) {
              attachmentReason = "attachments_incomplete";
              break;
            }
          }
        }
        const reason = capture.reason ?? attachmentReason ?? (
          isRecord(sync) && sync.queued === false && sync.ok === true && !sync.reason ? null : "history_pending"
        );
        return { ok: reason === null, conversationId, reason, ...(capture.scroll ? { scroll: capture.scroll } : {}), sync };
      } catch {
        return { ok: false, reason: "capture_failed" };
      }
    }

    private async capturePageWindow(
      tabId: number, conversationId: string, firstMessageId: string | null, lastMessageId: string | null,
      scope: string, interrupted: () => string | null,
      mediaRefs: string[] = [],
    ): Promise<{ reason: string | null; scroll?: { scrolled: boolean; rounds: number; height: number } }> {
      await this.updateFullCapture({ phase: "seeking_top" });
      let scroll = await this.scrollConversationToTop(tabId, conversationId, firstMessageId);
      while (!scroll.ok && scroll.reason === "capture_hidden") {
        await this.waitForScanWindow(tabId, "seeking_top", interrupted);
        const stopped = interrupted() ?? (this.fullCaptureStop ? "capture_stopped" : null);
        if (stopped || scope !== this.config.account_scope) return { reason: stopped ?? "account_changed" };
        scroll = await this.scrollConversationToTop(tabId, conversationId, firstMessageId);
      }
      if (!scroll.ok && scroll.reason !== "top_unverified") return { reason: scroll.reason };
      const result = await this.sweepFullThread(tabId, conversationId, lastMessageId, scope, interrupted, mediaRefs);
      return scroll.ok ? { reason: result, scroll: scroll.scroll } : { reason: result ?? scroll.reason };
    }

    private async waitForScanWindow(
      tabId: number, resume: FullCapturePhase, interrupted: () => string | null,
    ): Promise<void> {
      await this.updateFullCapture({phase: "waiting_visible"});
      const scripting = (this.chrome as unknown as { scripting: CaptureScriptingLike }).scripting;
      do {
        await new Promise(resolve => setTimeout(resolve, 1500));
        const result = await scripting.executeScript?.({target: {tabId}, func: () => document.hidden});
        if (!Array.isArray(result) || result[0]?.result !== true) break;
      } while (!this.fullCaptureStop && !interrupted());
      await this.updateFullCapture({phase: resume});
    }

    private async sweepFullThread(
      tabId: number, conversationId: string, lastMessageId: string | null, scope: string, interrupted: () => string | null,
      mediaRefs: string[] = [],
    ): Promise<string | null> {
      const tabs = this.chrome.tabs;
      const scripting = (this.chrome as unknown as { scripting?: CaptureScriptingLike }).scripting;
      if (!tabs?.sendMessage || !scripting?.executeScript) return "capture_unavailable";
      const messages = new Set<string>();
      const images = new Set<string>();
      const saved = new Set<string>();
      const rejectedBefore = (await this.getStatus()).rejected;
      let bottomHeight: number | null = null;
      let bottomWaits = 0;
      let lastTop: number | null = null;
      let stalled = 0;
      let loading = false;
      let reconnected = false;
      let previousMessages: string[] | null = null;
      await this.updateFullCapture({ phase: "scrolling" });
      for (let window = 0; window < FULL_CAPTURE_MAX_WINDOWS; window++) {
        if (this.fullCaptureStop) return "capture_stopped";
        const deferred = interrupted();
        if (deferred) return deferred;
        if (scope !== this.config.account_scope) return "account_changed";
        const results = await scripting.executeScript({
          target: { tabId }, args: [conversationId, previousMessages],
          func: async (id: string, captured: string[] | null) => {
            if (document.hidden) return { reason: "capture_hidden" };
            const onThread = () => /^\/(?:g\/g-[a-z0-9-]+\/)?c\/([a-z0-9_-]+)\/?$/i.exec(location.pathname)?.[1]
              ?.toLowerCase() === id.toLowerCase();
            if (!onThread()) return { reason: "thread_changed" };
            const main = Array.from(document.querySelectorAll<HTMLElement>("main")).find((candidate) =>
              candidate.clientHeight && !candidate.closest('[hidden], [aria-hidden="true"], [inert]') &&
              candidate.querySelector("[data-turn-key], [data-message-author-role]"));
            const turn = main?.querySelector<HTMLElement>("[data-turn-key], [data-message-author-role]");
            let host = turn?.closest<HTMLElement>("[data-thread-frame-scrollbar], .thread-scroll-container");
            if (!host) {
              for (let parent = turn?.parentElement; parent; parent = parent.parentElement) {
                if (
                  parent === document.scrollingElement ||
                  (/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY) &&
                    parent.scrollHeight > parent.clientHeight + 4)
                ) {
                  host = parent;
                  break;
                }
              }
            }
            if (!host?.clientHeight || !main) return { reason: "thread_not_ready" };
            const mediaSelector = '[data-turn-key] img, [data-message-author-role] img, [data-d-component="image"], [data-testid="generated-image-preview"]';
            if (captured) {
              const viewport = host.clientHeight;
              const top = host.getBoundingClientRect().top;
              let distance = viewport * 0.75;
              // Only cross contiguous, already captured turns. Stop before lazy media.
              for (const row of main.querySelectorAll<HTMLElement>("[data-turn-key]")) {
                const rect = row.getBoundingClientRect();
                if (!rect.height || rect.bottom <= top) continue;
                if (rect.top > top + distance + viewport * 0.25 ||
                    !captured.includes("chatgpt:" + row.dataset.turnKey)) break;
                const replies = row.querySelectorAll<HTMLElement>("[data-dil-message-id], [data-chatgpt-selection-message-id]");
                if (!replies.length || !Array.from(replies).every(reply =>
                  captured.includes("chatgpt:" + (reply.dataset.chatgptSelectionMessageId || reply.dataset.dilMessageId)))) break;
                distance = Math.max(distance, rect.bottom - top - viewport * 0.25);
              }
              for (const media of main.querySelectorAll<HTMLElement>(mediaSelector)) {
                const rect = media.getBoundingClientRect();
                if (rect.width >= 32 && rect.height >= 32 && rect.top >= top + viewport) {
                  distance = Math.min(distance, rect.top - top - viewport * 0.25);
                }
              }
              host.scrollTo({ top: host.scrollTop + distance, behavior: "instant" });
            }
            const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
            const pendingMedia = () => {
              const bounds = host.getBoundingClientRect();
              return Array.from(main.querySelectorAll<HTMLElement>(mediaSelector)).some((media) => {
                const rect = media.getBoundingClientRect();
                if (rect.width < 32 || rect.height < 32 || rect.bottom <= bounds.top ||
                    rect.top >= bounds.top + host.clientHeight) return false;
                const image = media instanceof HTMLImageElement ? media : media.querySelector("img");
                return !image || !image.complete || !image.naturalWidth;
              });
            };
            const atBottom = host.scrollTop + host.clientHeight >= host.scrollHeight - 2;
            await wait(!captured || atBottom ? 1100 : 350);
            for (let retry = 0; retry < 5 && onThread() && pendingMedia(); retry++) await wait(500);
            if (document.hidden) return { reason: "capture_hidden" };
            if (!onThread()) return { reason: "thread_changed" };
            const height = host.scrollHeight;
            const range = Math.max(0, height - host.clientHeight);
            return {
              top: host.scrollTop, height, bottom: range - host.scrollTop <= 2,
              title: document.title,
              percent: range ? Math.min(99, Math.round(100 * host.scrollTop / range)) : 99,
              loading: pendingMedia(),
            };
          },
        });
        const point = Array.isArray(results) ? results[0]?.result : null;
        if (isRecord(point) && point.reason === "capture_hidden") {
          await this.waitForScanWindow(tabId, "scrolling", interrupted);
          previousMessages = null;
          bottomHeight = null;
          window--;
          continue;
        }
        if (!isRecord(point) || typeof point.top !== "number") {
          return isRecord(point) && typeof point.reason === "string" ? point.reason : "thread_not_ready";
        }
        if (this.fullCaptureStop) return "capture_stopped";
        const afterScroll = interrupted();
        if (afterScroll) return afterScroll;
        loading ||= point.loading === true;
        const request = { type: "cca.content.capture_window", conversationId };
        let response: unknown;
        try {
          response = await tabs.sendMessage(tabId, request);
        } catch (error) {
          if (reconnected || !isRecord(error) || typeof error.message !== "string" ||
              !error.message.includes("Receiving end does not exist")) return "capture_connection_lost";
          reconnected = true;
          try {
            await scripting.executeScript({ target: { tabId }, files: ["content.js"] });
            response = await tabs.sendMessage(tabId, request);
          } catch {
            return "capture_connection_lost";
          }
        }
        if (!isRecord(response) || response.ok !== true) {
          return isRecord(response) && typeof response.reason === "string" ? response.reason : "capture_unavailable";
        }
        const afterScan = interrupted();
        if (afterScan) return afterScan;
        previousMessages = Array.isArray(response.messages) ? response.messages.filter((key): key is string => typeof key === "string") : [];
        for (const [list, keys] of [[response.messages, messages], [response.images, images], [response.saved, saved]] as const) {
          if (Array.isArray(list)) for (const key of list) if (typeof key === "string") keys.add(key);
        }
        await this.updateFullCapture({
          windows: window + 1, percent: typeof point.percent === "number" ? point.percent : 0,
          messages: messages.size, images: images.size, savedImages: saved.size,
          title: this.fullCaptureStatus?.title ?? (typeof point.title === "string" ? point.title.slice(0, 256) : null),
        });
        if (point.bottom === true && typeof point.height === "number") {
          if (bottomHeight === point.height) {
            // A virtual list can reach its temporary bottom while the remaining
            // turns are still loading. Require the thread's known final turn.
            if (lastMessageId !== null && !messages.has(`chatgpt:${lastMessageId}`)) {
              if (++bottomWaits >= FULL_CAPTURE_BOTTOM_WAIT_WINDOWS) return "bottom_unverified";
              continue;
            }
            await this.updateFullCapture({ phase: "saving", percent: 100 });
            await this.flushNow();
            const delivery = await this.getStatus();
            const pendingEvents = delivery.pending;
            await this.updateFullCapture({ pendingEvents });
            if (pendingEvents) return "delivery_pending";
            if (delivery.rejected > rejectedBefore) return "delivery_rejected";
            if (mediaRefs.some(ref => !messages.has(ref))) return "media_message_missing";
            if (images.size > saved.size || loading) return "media_incomplete";
            return null;
          }
          bottomHeight = point.height;
        } else {
          bottomHeight = null;
          bottomWaits = 0;
          stalled = lastTop !== null && Math.abs(lastTop - point.top) < 2 ? stalled + 1 : 0;
          if (stalled >= 4) return "scroll_stalled";
        }
        lastTop = point.top;
      }
      return "scroll_limit";
    }

    /** Conversation id of the active tab when it is a ChatGPT /c/<uuid> page. */
    private async activeConversationId(tabs: CaptureTabsLike): Promise<string | null> {
      try {
        const active = await Promise.resolve(tabs.query({ active: true, currentWindow: true }));
        const tab = Array.isArray(active) && active.length > 0 ? active[0] : null;
        const url = tab && typeof tab.url === "string" ? tab.url : null;
        if (url === null) return null;
        return CHATGPT_CONVERSATION_URL.exec(url)?.[1] ?? null;
      } catch {
        return null;
      }
    }

    /** Reuse an open tab for the conversation, else open and wait for it (bounded). */
    private async findOrOpenConversationTab(
      tabs: CaptureTabsLike,
      conversationId: string,
    ): Promise<number | null> {
      let openTabs: CaptureTabLike[] = [];
      try {
        openTabs = await Promise.resolve(tabs.query({}));
      } catch {
        openTabs = [];
      }
      const candidates = Array.isArray(openTabs) ? [...openTabs] : [];
      candidates.sort((left, right) => Number(!!right?.active) - Number(!!left?.active));
      for (const tab of candidates) {
        if (!tab || typeof tab.id !== "number" || typeof tab.url !== "string") continue;
        const match = CHATGPT_CONVERSATION_URL.exec(tab.url);
        if (!match || match[1].toLowerCase() !== conversationId.toLowerCase()) continue;
        await this.waitForTabComplete(tabs, tab.id);
        return tab.id;
      }
      const tabId = await this.openScanWindow(tabs, conversationId);
      if (tabId === null) return null;
      await this.waitForTabComplete(tabs, tabId);
      return tabId;
    }

    /** Poll tabs.get until the tab finished loading; bounded, best effort. */
    private async waitForTabComplete(tabs: CaptureTabsLike, tabId: number): Promise<boolean> {
      if (typeof tabs.get !== "function") return false;
      const deadline = this.now() + FULL_CAPTURE_TAB_TIMEOUT_MS;
      for (;;) {
        let tab: CaptureTabLike | null = null;
        try {
          tab = await Promise.resolve(tabs.get(tabId));
        } catch {
          return false;
        }
        if (tab && tab.status === "complete") return true;
        if (this.now() >= deadline) return false;
        await new Promise<void>((resolve) => setTimeout(resolve, FULL_CAPTURE_TAB_POLL_MS));
      }
    }

    /**
     * Scroll the conversation transcript to the top so a virtualized list mounts
     * the earliest messages. Verify that the transcript stays at the top
     * while its virtualized first turn mounts.
     */
    private async scrollConversationToTop(
      tabId: number,
      conversationId: string,
      firstMessageId: string | null,
    ): Promise<
      | { ok: true; scroll: { scrolled: boolean; rounds: number; height: number } }
      | { ok: false; reason: string }
    > {
      const scripting = (this.chrome as unknown as { scripting?: CaptureScriptingLike }).scripting;
      if (!scripting || typeof scripting.executeScript !== "function") {
        return { ok: false, reason: "execute_failed" };
      }
      let injected: unknown = null;
      try {
        injected = await Promise.resolve(
          scripting.executeScript({
            target: { tabId },
            args: [FULL_CAPTURE_TOP_LIMITS, conversationId, firstMessageId],
            func: async (limits: typeof FULL_CAPTURE_TOP_LIMITS, expectedId: string, expectedFirst: string | null) => {
              const turnSelector = "[data-turn-key], [data-message-author-role]";
              const findTranscript = (): { container: HTMLElement; first: HTMLElement } | null => {
                for (const main of document.querySelectorAll<HTMLElement>("main")) {
                  if (!main.clientHeight || main.closest('[hidden], [aria-hidden="true"], [inert]')) continue;
                  const first = Array.from(main.querySelectorAll<HTMLElement>(turnSelector))
                    .find((turn) => turn.getClientRects().length > 0 && turn.getBoundingClientRect().height > 0);
                  if (!first) continue;
                  const host = first.closest<HTMLElement>("[data-thread-frame-scrollbar], .thread-scroll-container");
                  if (host?.clientHeight) return { container: host, first };
                  for (let container = first.parentElement; container; container = container.parentElement) {
                    if (!container.clientHeight) continue;
                    if (container === document.scrollingElement || (
                      container.scrollHeight > container.clientHeight + 4 &&
                      /^(auto|scroll)$/.test(getComputedStyle(container).overflowY)
                    )) return { container, first };
                  }
                }
                return null;
              };
              const onThread = () => /^\/(?:g\/g-[a-z0-9-]+\/)?c\/([a-z0-9_-]+)\/?$/i.exec(location.pathname)?.[1]
                ?.toLowerCase() === expectedId.toLowerCase();
              let scrolled = false;
              let ready = false;
              let matchingSamples = 0;
              let retries = 0;
              let previousContainer: HTMLElement | undefined;
              let previousKey: string | null = null;
              const seenHeadKeys = new Set<string>();
              let progressHeight = 0;
              const startedAt = Date.now();
              let lastProgressAt = startedAt;
              let stationarySince = startedAt;
              for (let round = 1;
                Date.now() - startedAt < limits.maxMs && Date.now() - lastProgressAt < limits.noProgressMs; round += 1) {
                if (document.hidden) return { reason: "capture_hidden" };
                if (!onThread()) return { reason: "thread_changed" };
                const transcript = findTranscript();
                if (transcript) {
                  ready = true;
                  if (transcript.container.scrollTop > 2) {
                    transcript.container.scrollTo({ top: 0, behavior: "instant" });
                    scrolled = true;
                  }
                }
                await new Promise((resolve) => setTimeout(resolve, limits.pollMs));
                if (document.hidden) return { reason: "capture_hidden" };
                if (!onThread()) return { reason: "thread_changed" };
                const current = findTranscript();
                if (!current) {
                  previousContainer = undefined;
                  matchingSamples = 0;
                  continue;
                }
                const { container, first } = current;
                const rect = first.getBoundingClientRect();
                const top = container === document.scrollingElement ? 0 : container.getBoundingClientRect().top;
                const visible = rect.bottom > top && rect.top < top + container.clientHeight;
                const user = first.querySelector("[data-user-message-bubble]")?.closest("[data-chatgpt-search-message-ids]");
                const firstId = user?.getAttribute("data-chatgpt-search-message-ids")?.trim().split(/[,\s]+/)[0] ||
                  first.getAttribute("data-message-id") ||
                  first.querySelector("[data-message-id]")?.getAttribute("data-message-id") || null;
                const key = first.getAttribute("data-turn-key") ?? firstId;
                const now = Date.now();
                // A prepended page can move scrollTop away from zero as the
                // browser anchors the old viewport. Its new head is still progress.
                // Virtualized threads can grow by entire screens before swapping the first turn.
                const growing = container.scrollHeight >= progressHeight + container.clientHeight;
                if (growing || (key !== null && !seenHeadKeys.has(key))) {
                  if (key !== null) seenHeadKeys.add(key);
                  progressHeight = Math.max(progressHeight, container.scrollHeight);
                  lastProgressAt = now;
                  retries = 0;
                }
                if (container.scrollTop > 2) {
                  previousContainer = undefined;
                  matchingSamples = 0;
                  continue;
                }
                if (previousContainer !== container || previousKey !== key) {
                  matchingSamples = 0;
                  stationarySince = now;
                  previousContainer = container;
                  previousKey = key;
                }
                const matches = visible && expectedFirst !== null && (key === expectedFirst || firstId === expectedFirst);
                if (matches) {
                  matchingSamples += 1;
                  if (matchingSamples >= 3) return { atTop: true, scrolled, rounds: round, height: container.scrollHeight };
                  continue;
                }
                matchingSamples = 0;
                if (now - stationarySince < limits.nudgeAfterMs * Math.min(4, retries + 1)) continue;
                const height = container.scrollHeight;
                if (expectedFirst === null && (retries >= 4 || height <= container.clientHeight + 2)) {
                  return { reason: "top_unverified" };
                }
                // A zero offset can be the top of only the loaded page. Cross
                // the loading threshold again if the older page has not mounted.
                const nudge = Math.min(container.clientHeight * 2, height - container.clientHeight);
                if (nudge > 2) {
                  container.scrollTo({ top: nudge, behavior: "instant" });
                  retries += 1;
                  previousContainer = undefined;
                }
              }
              return { reason: ready ? "top_not_reached" : "thread_not_ready" };
            },
          }),
        );
      } catch {
        return { ok: false, reason: "execute_failed" };
      }
      const first = Array.isArray(injected) && injected.length > 0 ? injected[0] : null;
      const result = isRecord(first) ? first.result : null;
      if (!isRecord(result)) return { ok: false, reason: "execute_failed" };
      if (result.atTop !== true) return {
        ok: false, reason: typeof result.reason === "string" ? result.reason : "top_not_reached",
      };
      return {
        ok: true,
        scroll: {
          scrolled: result.scrolled === true,
          rounds: typeof result.rounds === "number" ? result.rounds : 0,
          height: typeof result.height === "number" ? result.height : 0,
        },
      };
    }

    private async handlePair(message: Record<string, unknown>): Promise<PairOutcome> {
      if (this.securityState === "blocked") {
        return { ok: false, error_code: this.securityErrorCode ?? "storage_isolation_unavailable" };
      }
      const serverUrl = normalizeServerUrl(message.server_url);
      if (serverUrl === null) {
        return { ok: false, error_code: "invalid_server_url" };
      }
      const pairingCode =
        typeof message.pairing_code === "string" ? message.pairing_code.trim() : "";
      if (pairingCode.length === 0 || pairingCode.length > 128) {
        return { ok: false, error_code: "invalid_pairing_code" };
      }
      const clientName =
        typeof message.client_name === "string" && message.client_name.trim().length > 0
          ? message.client_name.trim().slice(0, 80)
          : this.config.client_name ?? "synthetic-harness-client";
      const accountScope =
        typeof message.account_scope === "string" && message.account_scope.trim().length > 0
          ? message.account_scope.trim().slice(0, 128)
          : this.config.account_scope;
      const result = await this.postJson(`${serverUrl}/v1/pair`, {
        pairing_code: pairingCode,
        client_name: clientName,
        account_scope: accountScope,
      });
      if (result.response === null) {
        return { ok: false, error_code: result.error_code ?? "pairing_network_error" };
      }
      const status = result.response.status;
      if (status !== 200) {
        return { ok: false, error_code: this.mapPairingError(status) };
      }
      const body = result.json;
      if (!isRecord(body) || !isNonEmptyString(body.token)) {
        return { ok: false, error_code: "invalid_pairing_response" };
      }
      const scopeLabel =
        isRecord(body.scope) && isNonEmptyString(body.scope.label) ? body.scope.label : accountScope;
      const nextConfig: CaptureConfig = {
        ...this.config,
        server_url: serverUrl,
        token: body.token,
        token_id: isNonEmptyString(body.token_id) ? body.token_id : null,
        account_scope: scopeLabel,
        paired_at: isoNow(this.now()),
        client_name: clientName,
      };
      const saved = await this.saveConfig(nextConfig);
      if (!saved) {
        // Do not keep an unpersisted token in memory; pairing must be durable.
        return { ok: false, error_code: "storage_write_failed" };
      }
      this.config = nextConfig;
      if (this.sender) await this.sender.notifyPaired();
      await this.notifyContentScripts();
      await this.updateBadge();
      void this.history
        ?.autoStart()
        .then(() => this.history?.tick())
        .catch(() => undefined);
      return {
        ok: true,
        paired: true,
        account_scope: nextConfig.account_scope,
        client_name: clientName,
        server_time: isNonEmptyString(body.server_time) ? body.server_time : undefined,
      };
    }

    private mapPairingError(status: number): string {
      switch (status) {
        case 400:
          return "invalid_request";
        case 401:
          return "invalid_pairing_code";
        case 409:
          return "pairing_code_used";
        case 429:
          return "too_many_attempts";
        default:
          return `pairing_http_${status}`;
      }
    }

    private async handleSetCapture(message: Record<string, unknown>): Promise<unknown> {
      if (this.securityState === "blocked") {
        return { ok: false, error_code: this.securityErrorCode ?? "storage_isolation_unavailable" };
      }
      const enabled = message.enabled === true;
      const nextConfig: CaptureConfig = { ...this.config, capture_enabled: enabled };
      const saved = await this.saveConfig(nextConfig);
      if (!saved) return { ok: false, error_code: "storage_write_failed" };
      this.config = nextConfig;
      await this.notifyContentScripts();
      await this.updateBadge();
      return { ok: true, capture_enabled: enabled };
    }

    private async handleCaptureRisk(message: Record<string, unknown>): Promise<unknown> {
      this.captureRisk = message.at_risk === true;
      this.lastRiskReason =
        typeof message.reason === "string" && message.reason.length > 0 ? message.reason : null;
      const pending = message.pending_events;
      this.contentPendingEvents =
        typeof pending === "number" && Number.isFinite(pending) && pending > 0
          ? Math.min(Math.floor(pending), 1000000)
          : 0;
      let persisted = true;
      if (this.outbox) {
        // Advisory only; persistence failure must not be reported as success.
        persisted = await this.outbox.setCaptureAtRisk(this.captureRisk);
      }
      await this.updateBadge();
      if (!persisted) {
        return {
          ok: false,
          error_code: "storage_write_failed",
          persisted: false,
          capture_at_risk: this.captureRisk,
          reason: this.lastRiskReason,
        };
      }
      return { ok: true, persisted: true, capture_at_risk: this.captureRisk, reason: this.lastRiskReason };
    }

    /** M2: store adapter diagnostics from the content script. Content-free. */
    private async handleAdapterStatus(message: Record<string, unknown>): Promise<unknown> {
      const raw = message.status;
      if (!isRecord(raw)) return { ok: false, error_code: "invalid_request" };
      const allowedStates: Record<AdapterState, boolean> = {
        supported: true,
        partially_supported: true,
        unsupported_ui: true,
        adapter_error: true,
        untested: true,
      };
      const state =
        typeof raw.state === "string" && allowedStates[raw.state as AdapterState]
          ? (raw.state as AdapterState)
          : "adapter_error";
      const number = (value: unknown): number =>
        typeof value === "number" && Number.isFinite(value) && value >= 0
          ? Math.min(Math.floor(value), 1000000)
          : 0;
      const text = (value: unknown, max: number): string | null =>
        typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
      const allowedIdentityStates: Record<string, boolean> = {
        pending: true,
        stable: true,
        transitioning: true,
        ambiguous: true,
      };
      const identityState =
        typeof raw.identity_state === "string" && allowedIdentityStates[raw.identity_state]
          ? (raw.identity_state as "pending" | "stable" | "transitioning" | "ambiguous")
          : undefined;
      this.adapterStatus = {
        id: text(raw.id, 64) ?? "unknown",
        version: text(raw.version, 32) ?? "unknown",
        state,
        recognized_page: raw.recognized_page === true,
        message_count: number(raw.message_count),
        unsupported_count: number(raw.unsupported_count),
        provisional_count: number(raw.provisional_count),
        last_observation_at: text(raw.last_observation_at, 64),
        error_count: number(raw.error_count),
        last_error_code: text(raw.last_error_code, 64),
        completeness: "visible_dom_only",
        identity_state: identityState,
        identity_alias_emitted: number(raw.identity_alias_emitted),
        identity_alias_rejected: number(raw.identity_alias_rejected),
        identity_unresolved_scans: number(raw.identity_unresolved_scans),
      };
      await this.updateBadge();
      return { ok: true };
    }

    /** M1.2: retry the platform storage isolation after an explicit admin action. */
    private async retryStorageIsolation(): Promise<unknown> {
      const isolated = await this.restrictStorageAccess();
      if (!isolated) {
        await this.updateBadge();
        return {
          ok: false,
          error_code: this.securityErrorCode ?? "storage_isolation_unavailable",
          security_state: this.securityState,
        };
      }
      this.securityState = "ok";
      this.securityErrorCode = null;
      // The blocked start removed any token; do not silently resurrect one.
      await this.reloadConfigFromStorage();
      await this.updateBadge();
      return {
        ok: true,
        security_state: "ok",
        re_pair_required: !this.config.token,
      };
    }

    /** Badge: "" ok, pending count, "!" at risk, "off" unpaired/paused. */
    async updateBadge(): Promise<void> {
      if (!this.chrome.action) return;
      const status = await this.getStatus();
      let text = "";
      let color = "#1e8e3e";
      if (status.security_state === "blocked") {
        text = "!";
        color = "#b3261e";
      } else if (status.needs_attention) {
        text = "!";
        color = "#b3261e";
      } else if (!status.paired || status.paused) {
        text = "off";
        color = "#5f6368";
      } else if (status.pending > 0) {
        text = status.pending > 999 ? "999+" : String(status.pending);
        color = "#1a73e8";
      }
      try {
        await Promise.resolve(this.chrome.action.setBadgeText({ text }));
        await Promise.resolve(this.chrome.action.setBadgeBackgroundColor({ color }));
        if (this.chrome.action.setTitle) {
          await Promise.resolve(
            this.chrome.action.setTitle({
              title: status.security_state === "blocked"
                ? "ChatGPT Continuous Archive — security blocked"
                : status.needs_attention
                  ? "ChatGPT Continuous Archive — some events are not archived"
                  : status.paired
                    ? "ChatGPT Continuous Archive"
                    : "ChatGPT Continuous Archive — not paired",
            }),
          );
        }
      } catch {
        // Badge is cosmetic; never let it break capture/sending.
      }
    }

    private async postJson(
      url: string,
      body: Record<string, unknown>,
    ): Promise<{ response: HttpResponseLike | null; json: unknown; error_code: string | null }> {
      const AbortCtor = (globalThis as unknown as { AbortController?: AbortControllerCtorLike }).AbortController;
      const controller = typeof AbortCtor === "function" ? new AbortCtor() : null;
      let timedOut = false;
      const timer = (globalThis as unknown as { setTimeout: (h: () => void, ms: number) => unknown }).setTimeout(
        () => {
          timedOut = true;
          if (controller) {
            try {
              controller.abort();
            } catch {
              // Ignore abort races.
            }
          }
        },
        this.timeoutMs,
      );
      try {
        const init: Record<string, unknown> = {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
        };
        if (controller) init.signal = controller.signal;
        const response = await this.fetchImpl(url, init);
        let json: unknown = null;
        try {
          json = JSON.parse(await response.text());
        } catch {
          json = null;
        }
        return { response, json, error_code: null };
      } catch {
        return { response: null, json: null, error_code: timedOut ? "pairing_timeout" : "pairing_network_error" };
      } finally {
        try {
          (globalThis as unknown as { clearTimeout: (h: unknown) => void }).clearTimeout(timer);
        } catch {
          // Ignore timer cleanup races.
        }
      }
    }
  }

  function emptyOutboxStats(): OutboxStats {
    return {
      pending: 0,
      pending_bytes: 0,
      rejected: 0,
      rejected_total: 0,
      rejected_bytes: 0,
      rejected_limit_bytes: LIMITS.outboxRejectedMaxBytes,
      capture_at_risk: false,
      paused: false,
      last_durable_at: null,
      last_error_code: null,
      queue_limit: LIMITS.outboxMaxEntries,
      queue_bytes_limit: LIMITS.outboxMaxBytes,
      queue_used_ratio: 0,
      rejected_limit: LIMITS.outboxRejectedMax,
      enqueued_total: 0,
      durable_total: 0,
      invalid_total: 0,
    };
  }

  export function startBackgroundService(env: BackgroundEnv): BackgroundService {
    const service = new BackgroundService(env);
    void service.start().catch(() => undefined);
    return service;
  }

  // Auto-boot only in a real extension service worker. Tests and the Lead's
  // integration harness set globalThis.__CCA_NO_AUTOBOOT__ = true first.
  (function autoBootBackgroundService(): void {
    const globals = globalThis as unknown as Record<string, unknown>;
    if (globals.__CCA_NO_AUTOBOOT__ === true) return;
    const chromeCandidate = globals.chrome as ChromeLike | undefined;
    if (!chromeCandidate || !chromeCandidate.runtime || !chromeCandidate.runtime.onMessage) return;
    if (typeof chromeCandidate.runtime.onMessage.addListener !== "function") return;
    try {
      const service = new BackgroundService({ chrome: chromeCandidate });
      void service.start().catch(() => undefined);
    } catch {
      // Missing fetch/storage in an unsupported context: stay inert.
    }
  })();
}
