// Same-origin ChatGPT history sync.
//
// The page's own request headers are captured by page_bridge.js in the MAIN
// world and handed to the content script, then here. They are kept only in
// chrome.storage.local (trusted extension context) for API requests; they are
// never written to archive events, diagnostics, logs or Markdown.
namespace CCA {
  const HISTORY_KEY = "cca.history.v1";
  const AUTH_KEY = "cca.history.auth.v1";
  const MIN_ACTION_INTERVAL_MS = 60_000;
  const MIN_REQUEST_INTERVAL_MS = 2_000;
  // Live DOM observations may ask for a provider re-capture of the same
  // conversation on every message batch. Bound that traffic per conversation
  // (60s); the global MIN_ACTION_INTERVAL_MS and 429 backoff still apply on top.
  const REALTIME_SYNC_THROTTLE_MS = 60_000;
  const MAX_PER_SESSION = 10;
  const PROVIDER_COMPLETENESS = "provider_history_api";
  const ALLOWED_AUTH_HEADERS = ["authorization", "chatgpt-account-id"] as const;
  const TRUSTED_API_ORIGIN = "https://chatgpt.com";
  const MAX_DOWNLOAD_REDIRECTS = 5;
  const DEFAULT_RETRY_AFTER_MS = 5 * 60_000;
  const MIN_RETRY_AFTER_MS = 30_000;
  // docs/04-SYNC-AND-ASSETS.md: incremental checks default to about every four
  // hours with a random offset. Automatic checks are deliberately low-frequency;
  // Start only enables them and a user-triggered full scan is the only way to
  // re-enumerate every conversation. 15 minutes was too aggressive and, together
  // with the worker-restart path, caused sustained 429s.
  const DISCOVERY_INTERVAL_MS = 4 * 60 * 60_000;
  const DISCOVERY_JITTER = 0.15;
  const RATE_LIMIT_BASE_MS = 5 * 60_000;
  const RATE_LIMIT_CAP_MS = 2 * 60 * 60_000;
  const RATE_LIMIT_JITTER = 0.15;
  const MAX_RETRY_AFTER_RAW_LENGTH = 128;
  // The conversation detail endpoint reports an update_time ~1s later than the
  // list endpoint for the same revision; a captured conversation that is not
  // newer than this slack must not be fetched again.
  const RECAPTURE_SLACK_SECONDS = 2;
  // Attachment transfer limits (docs/04-SYNC-AND-ASSETS.md): one GiB per file.
  // Large files are fetched with Range requests and streamed through a local
  // service upload session in 16 MiB chunks, so the MV3 worker never holds a
  // whole attachment body in memory. Errors are retried with exponential
  // backoff and persisted (notBefore) across worker restarts.
  const MAX_ASSET_BYTES = LIMITS.assetMaxBytes;
  const ASSET_CHUNK_BYTES = 16 * 1024 * 1024;
  const ASSET_SINGLE_SHOT_MAX_BYTES = 32 * 1024 * 1024;
  const ASSET_MAX_ATTEMPTS = 4;
  const ASSET_RETRY_BASE_MS = 15 * 60_000;
  const ASSET_RETRY_CAP_MS = 6 * 60 * 60_000;
  const ITEM_MAX_ATTEMPTS = 3;
  const ITEM_RETRY_BASE_MS = 30 * 60_000;
  const ITEM_RETRY_CAP_MS = 6 * 60 * 60_000;
  /** Retry delay after a failed catalog publish (catalog freshness is a
   *  derived view; the server also rebuilds it from its database, but the
   *  extension's provider titles/order should still not be lost silently). */
  const CATALOG_RETRY_MS = 5 * 60_000;

  export type DownloadTarget =
    | { ok: true; url: string; authenticated: boolean }
    | { ok: false; error_code: "invalid_download_url" | "insecure_download_url" | "untrusted_download_host" };

  function isSignedDownloadHost(host: string): boolean {
    return (
      host === "chatgpt.com"
      || host === "oaiusercontent.com"
      || host.endsWith(".oaiusercontent.com")
    );
  }

  /** Resolve a provider download URL and decide whether ChatGPT credentials may be sent. */
  export function resolveDownloadTarget(raw: string, base = TRUSTED_API_ORIGIN): DownloadTarget {
    if (!raw.startsWith("/") && !/^https:\/\//i.test(raw)) {
      return { ok: false, error_code: "invalid_download_url" };
    }
    let url: URL;
    try {
      url = new URL(raw, base);
    } catch {
      return { ok: false, error_code: "invalid_download_url" };
    }
    if (url.protocol !== "https:") return { ok: false, error_code: "insecure_download_url" };
    if (url.username.length > 0 || url.password.length > 0) {
      return { ok: false, error_code: "invalid_download_url" };
    }
    const host = url.hostname.toLowerCase();
    const authenticated =
      url.origin === TRUSTED_API_ORIGIN && url.pathname.startsWith("/backend-api/");
    if (!authenticated && !isSignedDownloadHost(host)) {
      return { ok: false, error_code: "untrusted_download_host" };
    }
    return { ok: true, url: url.toString(), authenticated };
  }

  /** Parse Retry-After seconds or HTTP-date. Never shortens a valid server delay. */
  export function parseRetryAfterMs(raw: string | null | undefined, now = Date.now()): number {
    if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_RETRY_AFTER_MS;
    const value = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(value)) {
      const seconds = Number(value);
      if (!Number.isFinite(seconds)) return DEFAULT_RETRY_AFTER_MS;
      const delay = Math.max(seconds * 1000, MIN_RETRY_AFTER_MS);
      return Number.isSafeInteger(Math.ceil(delay)) ? Math.ceil(delay) : DEFAULT_RETRY_AFTER_MS;
    }
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return DEFAULT_RETRY_AFTER_MS;
    const delay = at - now;
    return Math.max(delay, MIN_RETRY_AFTER_MS);
  }

  export interface CatalogItem {
    conversation_ref: string;
    title: string | null;
    update_time: string | null;
  }

  export interface AssetUploadSession {
    ok: boolean;
    sessionId: string | null;
    chunkSize: number;
    error: string | null;
  }

  export interface AssetChunkResult {
    ok: boolean;
    receivedBytes: number;
    nextIndex: number;
    error: string | null;
  }

  export interface AssetCompleteResult {
    ok: boolean;
    status: string | null;
    error: string | null;
  }

  export interface HistoryApiEnv {
    chrome: ChromeLike;
    fetch: FetchLike;
    sleep?(ms: number): Promise<void>;
    accountScope: string;
    setAccountScope?(scope: string): void | Promise<void>;
    capturePage?(item: HistoryApiItem, interrupted: () => string | null): Promise<string | null>;
    finishPageBatch?(): Promise<void>;
    canCapturePage?(): boolean;
    historyBusy?(): boolean;
    enqueue(events: Envelope[]): Promise<{
      ok: boolean;
      queued: number;
      duplicates: number;
      rejected: number;
    }>;
    lookupAsset?(assetKey: string, accountScope?: string): Promise<{ asset_ref_id: string | null; status: string | null } | null>;
    publishCatalog?(items: CatalogItem[], complete: boolean, accountScope: string, accountEmail?: string): boolean | void | Promise<boolean | void>;
    uploadAsset?(
      assetRefId: string,
      bytes: ArrayBuffer,
      mimeType: string,
      sha256: string,
    ): Promise<boolean>;
    /** Chunked upload session used for attachments above the single-shot limit. */
    createAssetUpload?(
      assetRefId: string,
      sizeBytes: number,
      mimeType: string | null,
    ): Promise<AssetUploadSession>;
    uploadAssetChunk?(
      assetRefId: string,
      sessionId: string,
      index: number,
      bytes: ArrayBuffer,
    ): Promise<AssetChunkResult>;
    completeAssetUpload?(assetRefId: string, sessionId: string): Promise<AssetCompleteResult>;
    abandonAssetUpload?(assetRefId: string, sessionId: string): Promise<void>;
    now?: () => number;
    /** Injectable 0..1 source for schedule/backoff jitter (tests pass a fixed value). */
    random?: () => number;
  }

  export function accountScopeForId(accountId: string): Promise<string> {
    // Keep the raw ChatGPT account id out of public scope labels/directories.
    // The service maps this opaque scope to a hashed archive directory too.
    const fallback = () => `acct-${accountId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "unknown"}`;
    return (async () => {
      try {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle || typeof TextEncoder === "undefined") return fallback();
        const digest = await subtle.digest(
          "SHA-256",
          new TextEncoder().encode(accountId),
        );
        const hex = Array.from(new Uint8Array(digest))
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
        return `acct-${hex.slice(0, 24)}`;
      } catch {
        return fallback();
      }
    })();
  }

  interface HistoryAssetTask {
    assetKey: string;
    providerFileId: string;
    mimeType: string;
    displayName: string | null;
    status: "queued" | "done" | "failed";
    attempts: number;
    /** Conversation this reference belongs to (used by manual sync recovery). */
    conversationId?: string | null;
    title?: string | null;
    lastError?: string | null;
    /** Earliest retry time after a transient failure; null means immediately. */
    notBefore?: number | null;
  }

  export interface HistoryApiItem {
    id: string;
    updateTime: string | null;
    /** Provider detail update_time at the last successful capture (seconds). */
    capturedUpdateTime: string | null;
    firstVisibleMessageId?: string;
    lastVisibleMessageId?: string;
    mediaMessageRefs?: string[];
    pageCapture?: { status: "queued" | "done" | "partial"; attempts: number; notBefore: number | null; reason: string | null };
    status: "queued" | "done" | "failed";
    attempts: number;
    title?: string | null;
    lastError?: string | null;
    /** Earliest retry time after a transient failure; null means immediately. */
    notBefore?: number | null;
  }

  export type HistoryRequestKind = "list" | "detail" | "asset";

  interface HistoryApiState {
    historyOptIn: boolean;
    phase: "discover" | "capture" | "idle" | "paused";
    items: Record<string, HistoryApiItem>;
    assetTasks: Record<string, HistoryAssetTask>;
    fullDiscoveryDone: boolean;
    catalogInitialized: boolean;
    /** Earliest retry time after a failed catalog publish (null = no pending retry). */
    catalogRetryAt: number | null;
    accountScope: string | null;
    discoveredCount: number;
    doneCount: number;
    failedCount: number;
    lastActionAt: number | null;
    lastDiscoveryAt: number | null;
    /** Earliest time the next automatic incremental check should run. */
    nextDiscoveryAt: number | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    pausedReason: string | null;
    resumeAt: number | null;
    /** True while a user-requested full paged discovery is pending. */
    pendingFullScan: boolean;
    fullScanActive: boolean;
    lastRequestAt: number | null;
    consecutive429: number;
    total429: number;
    last429At: string | null;
    last429Endpoint: HistoryRequestKind | null;
    lastRetryAfterRaw: string | null;
    day: string;
    usedToday: number;
    sessionCaptures: number;
    /** Last live-triggered provider sync request per conversation (epoch ms). */
    lastRealtimeRequestAt: Record<string, number>;
  }

  interface StoredAuth {
    headers: Record<string, string>;
    updatedAt: string;
  }

  function defaultState(now: number): HistoryApiState {
    return {
      historyOptIn: false,
      phase: "idle",
      items: {},
      assetTasks: {},
      fullDiscoveryDone: false,
      catalogInitialized: false,
      catalogRetryAt: null,
      accountScope: null,
      discoveredCount: 0,
      doneCount: 0,
      failedCount: 0,
      lastActionAt: null,
      lastDiscoveryAt: null,
      nextDiscoveryAt: null,
      lastSuccessAt: null,
      lastError: null,
      pausedReason: null,
      resumeAt: null,
      pendingFullScan: false,
      fullScanActive: false,
      lastRequestAt: null,
      consecutive429: 0,
      total429: 0,
      last429At: null,
      last429Endpoint: null,
      lastRetryAfterRaw: null,
      day: new Date(now).toISOString().slice(0, 10),
      usedToday: 0,
      sessionCaptures: 0,
      lastRealtimeRequestAt: {},
    };
  }

  export class HistoryApiSync {
    private readonly env: HistoryApiEnv;
    private state: HistoryApiState | null = null;
    private auth: StoredAuth | null = null;
    private accountScope: string;
    private accountId: string | null = null;
    private accountEmail: string | undefined;
    /** Serializes tick() so an alarm, a worker start and a popup click cannot
     *  start overlapping discovery/capture requests. */
    private tickInFlight: Promise<Record<string, unknown>> | null = null;
    private loadPromise: Promise<HistoryApiState> | null = null;
    private currentTask: { kind: "catalog" | "conversation" | "attachment"; title: string | null } | null = null;
    private requestGate: Promise<void> = Promise.resolve();

    constructor(env: HistoryApiEnv) {
      this.env = env;
      this.accountScope = env.accountScope;
    }

    private now(): number {
      return typeof this.env.now === "function" ? this.env.now() : Date.now();
    }

    private random(): number {
      const value = typeof this.env.random === "function" ? this.env.random() : Math.random();
      if (typeof value !== "number" || !Number.isFinite(value)) return 0.5;
      return Math.min(Math.max(value, 0), 1);
    }

    private load(): Promise<HistoryApiState> {
      if (this.state !== null) return Promise.resolve(this.state);
      if (this.loadPromise !== null) return this.loadPromise;
      this.loadPromise = this.doLoad().finally(() => {
        this.loadPromise = null;
      });
      return this.loadPromise;
    }

    private async doLoad(): Promise<HistoryApiState> {
      if (this.state !== null) return this.state;
      const raw = await this.env.chrome.storage.local.get([HISTORY_KEY, AUTH_KEY]);
      const base = defaultState(this.now());
      const stored = raw[HISTORY_KEY];
      let recheckAssets = false;
      if (isRecord(stored)) {
        this.state = {
          ...base,
          // Older versions also set enabled automatically on pairing.
          historyOptIn: stored.historyOptIn === true,
          phase: (["discover", "capture", "idle", "paused"].indexOf(String(stored.phase)) >= 0
            ? stored.phase
            : "idle") as HistoryApiState["phase"],
          items: isRecord(stored.items)
            ? Object.fromEntries(
                Object.entries(stored.items)
                  .filter(([, value]) => isRecord(value) && isNonEmptyString((value as Record<string, unknown>).id))
                  .map(([id, value]) => {
                    const item = value as Record<string, unknown>;
                    const page = isRecord(item.pageCapture) ? item.pageCapture : null;
                    return [id, {
                      id,
                      updateTime: typeof item.updateTime === "string" ? item.updateTime : null,
                      capturedUpdateTime: typeof item.capturedUpdateTime === "string"
                        ? item.capturedUpdateTime
                        : null,
                      firstVisibleMessageId: typeof item.firstVisibleMessageId === "string"
                        ? item.firstVisibleMessageId : undefined,
                      mediaMessageRefs: Array.isArray(item.mediaMessageRefs)
                        ? item.mediaMessageRefs.filter((ref): ref is string => typeof ref === "string") : undefined,
                      lastVisibleMessageId: typeof item.lastVisibleMessageId === "string"
                        ? item.lastVisibleMessageId : undefined,
                      pageCapture: page && (page.status === "queued" || page.status === "done" || page.status === "partial") ? {
                        status: page.status,
                        attempts: typeof page.attempts === "number" ? page.attempts : 0,
                        notBefore: typeof page.notBefore === "number" ? page.notBefore : null,
                        reason: typeof page.reason === "string" ? page.reason : null,
                      } : undefined,
                      status: (["queued", "done", "failed"].indexOf(String(item.status)) >= 0
                        ? item.status
                        : "queued") as HistoryApiItem["status"],
                      attempts: typeof item.attempts === "number" ? item.attempts : 0,
                      title: typeof item.title === "string" ? item.title : null,
                      lastError: typeof item.lastError === "string" ? item.lastError : null,
                      notBefore: typeof item.notBefore === "number" ? item.notBefore : null,
                    }];
                  }),
              )
            : {},
          assetTasks: isRecord(stored.assetTasks)
            ? Object.fromEntries(
                Object.entries(stored.assetTasks)
                  .filter(([, value]) => isRecord(value) && isNonEmptyString((value as Record<string, unknown>).assetKey))
                  .map(([key, value]) => {
                    const task = value as Record<string, unknown>;
                    // The old records lost the download stage or combined 401 and 403.
                    const recheck = task.status === "failed" && ["auth_required", "http_401", "http_403", "rate_limited"]
                      .includes(String(task.lastError));
                    recheckAssets ||= recheck;
                    return [key, {
                      assetKey: key,
                      providerFileId: typeof task.providerFileId === "string" ? task.providerFileId : "",
                      mimeType: typeof task.mimeType === "string" ? task.mimeType : "application/octet-stream",
                      displayName: typeof task.displayName === "string" ? task.displayName : null,
                      status: (!recheck && ["queued", "done", "failed"].indexOf(String(task.status)) >= 0
                        ? task.status
                        : "queued") as HistoryAssetTask["status"],
                      attempts: !recheck && typeof task.attempts === "number" ? task.attempts : 0,
                      conversationId: typeof task.conversationId === "string" ? task.conversationId : null,
                      title: typeof task.title === "string" ? task.title : null,
                      lastError: recheck && task.lastError !== "rate_limited" ? "file_access_unverified" :
                        typeof task.lastError === "string" ? task.lastError : null,
                      notBefore: !recheck && typeof task.notBefore === "number" ? task.notBefore : null,
                    }];
                  }),
              )
            : {},
          fullDiscoveryDone: stored.fullDiscoveryDone === true,
          catalogInitialized: stored.catalogInitialized === true,
          catalogRetryAt: typeof stored.catalogRetryAt === "number" ? stored.catalogRetryAt : null,
          accountScope: typeof stored.accountScope === "string" ? stored.accountScope : null,
          discoveredCount: typeof stored.discoveredCount === "number" ? stored.discoveredCount : 0,
          doneCount: typeof stored.doneCount === "number" ? stored.doneCount : 0,
          failedCount: typeof stored.failedCount === "number" ? stored.failedCount : 0,
          lastActionAt: typeof stored.lastActionAt === "number" ? stored.lastActionAt : null,
          lastDiscoveryAt: typeof stored.lastDiscoveryAt === "number" ? stored.lastDiscoveryAt : null,
          nextDiscoveryAt: Object.prototype.hasOwnProperty.call(stored, "nextDiscoveryAt")
            ? (typeof stored.nextDiscoveryAt === "number" ? stored.nextDiscoveryAt : null)
            : (typeof stored.lastDiscoveryAt === "number"
                ? stored.lastDiscoveryAt + DISCOVERY_INTERVAL_MS
                : null),
          lastSuccessAt: typeof stored.lastSuccessAt === "string" ? stored.lastSuccessAt : null,
          lastError: typeof stored.lastError === "string" ? stored.lastError : null,
          pausedReason: typeof stored.pausedReason === "string" ? stored.pausedReason : null,
          resumeAt: typeof stored.resumeAt === "number" ? stored.resumeAt : null,
          pendingFullScan: stored.historyOptIn === true && stored.pendingFullScan === true,
          fullScanActive: stored.historyOptIn === true && stored.fullScanActive === true,
          lastRequestAt: typeof stored.lastRequestAt === 'number' ? stored.lastRequestAt : null,
          consecutive429: typeof stored.consecutive429 === "number" && Number.isFinite(stored.consecutive429)
            ? Math.max(0, Math.floor(stored.consecutive429))
            : 0,
          total429: typeof stored.total429 === "number" && Number.isFinite(stored.total429)
            ? Math.max(0, Math.floor(stored.total429))
            : 0,
          last429At: typeof stored.last429At === "string" ? stored.last429At : null,
          last429Endpoint: (["list", "detail", "asset"].indexOf(String(stored.last429Endpoint)) >= 0
            ? stored.last429Endpoint
            : null) as HistoryRequestKind | null,
          lastRetryAfterRaw: typeof stored.lastRetryAfterRaw === "string"
            ? stored.lastRetryAfterRaw.slice(0, MAX_RETRY_AFTER_RAW_LENGTH)
            : null,
          day: typeof stored.day === "string" ? stored.day : base.day,
          usedToday: typeof stored.usedToday === "number" ? stored.usedToday : 0,
          sessionCaptures: typeof stored.sessionCaptures === "number" ? stored.sessionCaptures : 0,
          lastRealtimeRequestAt: isRecord(stored.lastRealtimeRequestAt)
            ? Object.fromEntries(
                Object.entries(stored.lastRealtimeRequestAt).filter(
                  (entry): entry is [string, number] =>
                    typeof entry[1] === "number" && Number.isFinite(entry[1]),
                ),
              )
            : {},
        };
      } else {
        this.state = base;
      }
      if (this.state.accountScope === null) {
        // Migrate older state in place. The next explicit account switch will
        // carry the new scope and reset the queue.
        this.state.accountScope = this.accountScope;
      } else if (this.state.accountScope !== this.accountScope) {
        // Never reuse "done" flags from another account root: mark the state
        // for the new scope and let discovery rebuild it.
        this.state.items = {};
        this.state.assetTasks = {};
        this.state.fullDiscoveryDone = false;
        this.state.catalogInitialized = false;
        this.state.discoveredCount = 0;
        this.state.doneCount = 0;
        this.state.failedCount = 0;
        this.state.lastActionAt = 0;
        this.state.lastDiscoveryAt = null;
        this.state.nextDiscoveryAt = null;
        this.state.lastSuccessAt = null;
        this.state.lastError = null;
        this.state.pausedReason = this.state.pausedReason === "user" ? "user" : null;
        this.state.resumeAt = null;
        this.state.pendingFullScan = false;
        this.state.fullScanActive = false;
        this.state.consecutive429 = 0;
        this.state.total429 = 0;
        this.state.last429At = null;
        this.state.last429Endpoint = null;
        this.state.lastRetryAfterRaw = null;
        this.state.lastRealtimeRequestAt = {};
        this.state.phase = this.state.historyOptIn ? "discover" : "paused";
        this.state.accountScope = this.accountScope;
        await this.save();
      }
      const auth = raw[AUTH_KEY];
      if (isRecord(auth) && isRecord(auth.headers)) {
        const headers: Record<string, string> = {};
        for (const name of ALLOWED_AUTH_HEADERS) {
          const value = auth.headers[name];
          if (typeof value === "string" && value.length > 0 && value.length <= 8192) {
            headers[name] = value;
          }
        }
        if (headers.authorization) {
          this.auth = {
            headers,
            updatedAt: typeof auth.updatedAt === "string" ? auth.updatedAt : new Date(this.now()).toISOString(),
          };
        }
      }
      if (recheckAssets) await this.save();
      return this.state;
    }

    private async save(): Promise<void> {
      if (this.state === null) return;
      await this.env.chrome.storage.local.set({ [HISTORY_KEY]: this.state });
    }

    private emailFromAuth(): string | undefined {
      const token = this.auth?.headers.authorization?.split(" ")[1];
      if (!token) return undefined;
      try {
        const encoded = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
        const claims = JSON.parse(new TextDecoder().decode(
          Uint8Array.from(atob(padded), (char) => char.charCodeAt(0)),
        ));
        const email = claims?.["https://api.openai.com/profile"]?.email;
        return typeof email === "string" && email.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(email)
          ? email : undefined;
      } catch {
        return undefined;
      }
    }

    async onAuth(headers: Record<string, unknown>): Promise<{ ok: boolean }> {
      const safe: Record<string, string> = {};
      for (const name of ALLOWED_AUTH_HEADERS) {
        const value = headers[name];
        if (typeof value === "string" && value.length > 0 && value.length <= 8192) safe[name] = value;
      }
      if (!safe.authorization) return { ok: false };
      await this.load();
      const newCredential = this.auth?.headers.authorization !== safe.authorization;
      this.auth = { headers: safe, updatedAt: new Date(this.now()).toISOString() };
      await this.env.chrome.storage.local.set({ [AUTH_KEY]: this.auth });
      const accountId = safe["chatgpt-account-id"];
      if (accountId && accountId !== this.accountId) {
        this.accountEmail = undefined;
        this.accountId = accountId;
        const scope = await accountScopeForId(accountId);
        if (scope !== this.accountScope) {
          this.accountScope = scope;
          await this.resetForAccount();
          try {
            await Promise.resolve(this.env.setAccountScope?.(scope));
          } catch {
            // Persisting/notifying the new scope is best effort; subsequent
            // authentication events retry it.
          }
        }
      }
      const email = this.emailFromAuth();
      if (accountId && email && email !== this.accountEmail) {
        try {
          const published = await this.env.publishCatalog?.([], false, this.accountScope, email);
          if (published !== false && this.env.publishCatalog) this.accountEmail = email;
        } catch {
          // A later authentication or catalog publish retries the display label.
        }
      }
      // A fresh page credential resumes history paused on 401/403, but never
      // bypasses an explicit user Pause or an active Retry-After window.
      const state = await this.load();
      if (
        state.pausedReason === "auth_required"
        && newCredential
        && (state.resumeAt === null || this.now() >= state.resumeAt)
      ) {
        const queued = Object.values(state.items).some((item) => item.status === "queued");
        state.phase = state.historyOptIn ? (state.pendingFullScan ? "discover" : queued ? "capture" : "idle") : "paused";
        if (state.historyOptIn) state.nextDiscoveryAt = this.now();
        state.pausedReason = state.historyOptIn ? null : "user";
        state.lastError = null;
        await this.save();
      }
      return { ok: true };
    }

    async status(lastCapturedPageId?: string): Promise<Record<string, unknown>> {
      const state = await this.load();
      const items = Object.values(state.items);
      const assets = Object.values(state.assetTasks);
      const pageQueued = items.filter((item) => item.status === "done" && item.pageCapture?.status === "queued").length;
      const running = state.historyOptIn && state.pausedReason === null;
      const now = this.now();
      const pendingTimes = [
        ...items.filter((item) => item.status === "queued").map((item) => item.notBefore),
        ...items.filter((item) => item.status === "done" && item.pageCapture?.status === "queued")
          .map((item) => item.pageCapture?.notBefore),
        ...assets.filter((asset) => asset.status === "queued").map((asset) => asset.notBefore),
      ];
      const deferred = pendingTimes.filter((time): time is number => typeof time === "number" && time > now);
      const nextRetryAt = running && deferred.length > 0 && deferred.length === pendingTimes.length
        ? new Date(Math.min(...deferred)).toISOString() : null;
      const last = lastCapturedPageId === undefined ? undefined : state.items[lastCapturedPageId];
      const page = last?.status === "done" ? last.pageCapture : undefined;
      const captureRetryAt = running && page?.status === "queued" && page.notBefore !== null
        ? new Date(page.notBefore).toISOString() : null;
      return {
        enabled: state.historyOptIn,
        phase: state.phase,
        paused_reason: state.pausedReason,
        discovered: state.discoveredCount,
        queued: items.filter((item) => item.status === "queued").length,
        pages_queued: pageQueued,
        pages_partial: items.filter((item) => item.status === "done" && item.pageCapture?.status === "partial").length,
        processing: 0,
        current_task: this.currentTask,
        done: state.doneCount,
        failed: state.failedCount,
        used_today: state.usedToday,
        daily_limit: null,
        session_captures: state.sessionCaptures,
        session_limit: state.fullScanActive ? null : MAX_PER_SESSION,
        full_scan_active: state.fullScanActive,
        last_success_at: state.lastSuccessAt,
        last_error: state.lastError,
        last_discovery_at: state.lastDiscoveryAt ? new Date(state.lastDiscoveryAt).toISOString() : null,
        next_discovery_at: state.nextDiscoveryAt ? new Date(state.nextDiscoveryAt).toISOString() : null,
        full_scan_pending: state.pendingFullScan === true,
        discovery_interval_ms: DISCOVERY_INTERVAL_MS,
        consecutive_429: state.consecutive429,
        total_429: state.total429,
        last_429_at: state.last429At,
        last_429_endpoint: state.last429Endpoint,
        last_retry_after: state.lastRetryAfterRaw,
        rate_limited_until: state.pausedReason === "rate_limited" && state.resumeAt
          ? new Date(state.resumeAt).toISOString()
          : null,
        resume_at: state.resumeAt ? new Date(state.resumeAt).toISOString() : null,
        next_check_at: this.nextCheckAt(state),
        next_retry_at: nextRetryAt,
        capture_retry_at: captureRetryAt,
        scrolls: 0,
        coverage: state.phase === "idle" ? "provider_list_exhausted" : "in_progress",
        auth_ready: this.auth !== null,
        assets_queued: assets.filter((item) => item.status === "queued").length,
        assets_done: assets.filter((item) => item.status === "done").length,
        assets_failed: assets.filter((item) => item.status === "failed").length,
        assetsDone: assets.filter((item) => item.status === "done").length,
        assetsFailed: assets.filter((item) => item.status === "failed").length,
        // Popup retry UI: per-item state, including why the last attempt failed.
        failedItems: items
          .filter((item) => item.status === "failed" || (item.status === "done" && item.pageCapture?.status === "partial"))
          .sort((a, b) => Number(b.updateTime ?? 0) - Number(a.updateTime ?? 0))
          .map((item) => ({
            id: item.id,
            title: item.title ?? null,
            lastError: item.status === "done" ? item.pageCapture?.reason ?? null : item.lastError ?? null,
            attempts: item.status === "done" ? item.pageCapture?.attempts ?? 0 : item.attempts,
            updateTime: item.updateTime,
          })),
        queuedItems: items
          .filter((item) => item.status === "queued")
          .map((item) => ({ id: item.id, title: item.title ?? null })),
        assetIssues: assets
          .filter((item) => item.status === "failed" || (item.status === "queued" && item.lastError))
          .map((item) => ({
            assetKey: item.assetKey,
            displayName: item.displayName ?? null,
            status: item.status,
            lastError: item.lastError ?? null,
            attempts: item.attempts,
          })),
      };
    }

    private nextCheckAt(state: HistoryApiState): string | null {
      if (
        state.phase === "paused"
        && (state.pausedReason === "rate_limited" || state.pausedReason === "session_budget")
        && state.resumeAt !== null
      ) {
        return new Date(state.resumeAt).toISOString();
      }
      if (state.phase === "discover") {
        return new Date(this.now()).toISOString();
      }
      if (state.phase === "idle" && state.nextDiscoveryAt !== null) {
        return new Date(state.nextDiscoveryAt).toISOString();
      }
      return null;
    }

    private async resetForAccount(): Promise<void> {
      const state = await this.load();
      const now = this.now();
      state.items = {};
      state.assetTasks = {};
      state.fullDiscoveryDone = false;
      state.catalogInitialized = false;
      state.accountScope = this.accountScope;
      state.discoveredCount = 0;
      state.doneCount = 0;
      state.failedCount = 0;
      state.lastActionAt = 0;
      state.lastDiscoveryAt = null;
      state.nextDiscoveryAt = null;
      state.lastSuccessAt = null;
      state.lastError = null;
      state.pausedReason = state.pausedReason === "user" ? "user" : null;
      state.resumeAt = null;
      state.pendingFullScan = false;
      state.fullScanActive = false;
      state.consecutive429 = 0;
      state.total429 = 0;
      state.last429At = null;
      state.last429Endpoint = null;
      state.lastRetryAfterRaw = null;
      state.phase = state.historyOptIn ? "discover" : "paused";
      state.day = new Date(now).toISOString().slice(0, 10);
      state.usedToday = 0;
      state.sessionCaptures = 0;
      state.lastRealtimeRequestAt = {};
      await this.save();
    }

    /**
     * Resume the persisted worker state after a service-worker restart.
     *
     * MV3 workers are stopped after ~30s idle and the one-minute alarms restart
     * them. This method must therefore never turn a persisted `idle` phase into
     * `discover`: doing so bypassed the discovery interval and made every worker
     * restart issue a full four-request discovery (the observed 429 storm).
     * Only a paused queue may be resumed here; the interval is enforced by
     * tick() via `nextDiscoveryAt`.
     */
    async autoStart(): Promise<Record<string, unknown>> {
      const state = await this.load();
      const now = this.now();
      if (!state.historyOptIn) return { ok: true, skipped: "disabled" };
      if (state.pausedReason === "auth_required") return { ok: true, skipped: "auth_required" };
      if (state.pausedReason === "session_budget") {
        return { ok: true, skipped: "session_budget" };
      }
      if (state.pausedReason === "rate_limited" && state.resumeAt !== null && now < state.resumeAt) {
        return { ok: true, skipped: "rate_limited" };
      }
      if (state.phase === "paused") {
        const queued = Object.values(state.items).some((item) => item.status === "queued");
        state.phase = state.pendingFullScan ? "discover" : queued ? "capture" : "idle";
      }
      state.pausedReason = null;
      state.resumeAt = null;
      // A stale auth_required marker from a previous pause must not keep the
      // popup telling the user to reload a ChatGPT tab while the worker runs.
      if (state.lastError === "auth_required") state.lastError = null;
      await this.save();
      return { ok: true, status: await this.status() };
    }

    /**
     * Enable automatic (incremental, low-frequency) history scanning.
     *
     * This is the popup "Start" action: it never forces a discovery. The next
     * check only happens when `nextDiscoveryAt` is due, and a check queries one
     * page of recently updated conversations. A complete paged scan (including
     * archived/tpp variants) requires the explicit `fullScan()` action.
     */
    async start(): Promise<Record<string, unknown>> {
      const state = await this.load();
      const now = this.now();
      if (state.pausedReason === "rate_limited" && state.resumeAt !== null && now < state.resumeAt) {
        return {
          ok: false,
          error_code: "rate_limited",
          rate_limited_until: new Date(state.resumeAt).toISOString(),
          status: await this.status(),
        };
      }
      const queued = Object.values(state.items).some((item) => item.status === "queued");
      state.historyOptIn = true;
      if (state.phase === "paused") state.phase = state.pendingFullScan ? "discover" : queued ? "capture" : "idle";
      state.pausedReason = null;
      state.resumeAt = null;
      state.lastError = this.auth === null ? "auth_headers_missing" : null;
      state.lastActionAt = 0;
      state.sessionCaptures = 0;
      await this.save();
      return { ok: true, status: await this.status() };
    }

    /**
     * Explicit user action: request one complete paged discovery (all
     * archived/tpp variants, up to MAX_DISCOVERY_PAGES). It also enables
     * automatic scanning so the discovered queue is captured, but it does not
     * clear an active 429 backoff window.
     */
    async fullScan(): Promise<Record<string, unknown>> {
      const state = await this.load();
      if (state.fullScanActive) return { ok: true, status: await this.status() };
      const now = this.now();
      if (state.pausedReason === "rate_limited" && state.resumeAt !== null && now < state.resumeAt) {
        return {
          ok: false,
          error_code: "rate_limited",
          rate_limited_until: new Date(state.resumeAt).toISOString(),
          status: await this.status(),
        };
      }
      state.historyOptIn = true;
      state.phase = "discover";
      state.pausedReason = null;
      state.resumeAt = null;
      state.pendingFullScan = true;
      state.fullScanActive = true;
      state.fullDiscoveryDone = false;
      state.catalogInitialized = false;
      state.lastActionAt = 0;
      state.sessionCaptures = 0;
      state.lastError = this.auth === null ? "auth_headers_missing" : null;
      await this.save();
      return { ok: true, status: await this.status() };
    }

    async stop(): Promise<Record<string, unknown>> {
      const state = await this.load();
      state.historyOptIn = false;
      state.phase = "paused";
      state.pausedReason = "user";
      state.resumeAt = null;
      // An explicit Pause cancels a queued manual full scan; Start must not
      // silently re-run it later.
      state.pendingFullScan = false;
      state.fullScanActive = false;
      await this.save();
      await this.env.finishPageBatch?.();
      return { ok: true, status: await this.status() };
    }

    /**
     * Manual "retry this conversation" action from the popup.
     *
     * Resets the item and its failed attachment tasks, clears a session-budget
     * pause (the user explicitly asked for this retry), then runs one serialized
     * tick so the capture happens as soon as possible. A user Pause, missing
     * credentials or an active Retry-After window are still respected by tick();
     * the returned reason reports why a queued item was not captured yet.
     */
    async syncNow(conversationId: string, includeFirstMessage = false): Promise<{
      ok: boolean;
      conversationId: string;
      title: string | null;
      queued: boolean;
      firstVisibleMessageId?: string;
      lastVisibleMessageId?: string;
      mediaMessageRefs?: string[];
      reason?: string;
    }> {
      if (includeFirstMessage && this.tickInFlight) await this.tickInFlight;
      const state = await this.load();
      const item = state.items[conversationId];
      if (item === undefined) {
        return { ok: false, conversationId, title: null, queued: false, reason: "not_discovered" };
      }
      item.status = "queued";
      item.attempts = 0;
      item.lastError = null;
      item.notBefore = null;
      for (const task of Object.values(state.assetTasks)) {
        if ((task.conversationId ?? null) !== conversationId || task.status !== "failed") continue;
        task.status = "queued";
        task.attempts = 0;
        task.lastError = null;
        task.notBefore = null;
      }
      if (state.pausedReason === "session_budget") {
        state.pausedReason = null;
        state.resumeAt = null;
        state.sessionCaptures = 0;
      }
      if (state.historyOptIn && (state.phase === "idle" || state.phase === "paused")) {
        state.phase = "capture";
      }
      state.lastActionAt = 0;
      await this.save();
      const tick = await this.tick(includeFirstMessage ? conversationId : undefined);
      const reason = typeof tick.skipped === "string"
        ? tick.skipped
        : (typeof tick.error_code === "string" ? tick.error_code : item.lastError ?? undefined);
      return {
        ok: true,
        conversationId,
        title: item.title ?? null,
        queued: item.status === "queued",
        ...(includeFirstMessage && item.firstVisibleMessageId
          ? { firstVisibleMessageId: item.firstVisibleMessageId } : {}),
        ...(includeFirstMessage ? { mediaMessageRefs: item.mediaMessageRefs } : {}),
        ...(includeFirstMessage && item.lastVisibleMessageId
          ? { lastVisibleMessageId: item.lastVisibleMessageId } : {}),
        ...(reason === undefined ? {} : { reason }),
      };
    }

    async threadAttachments(conversationId: string): Promise<{ pending: number; failed: number }> {
      const state = await this.load();
      const tasks = Object.values(state.assetTasks).filter((task) => task.conversationId === conversationId);
      return {
        pending: tasks.filter((task) => task.status === "queued").length,
        failed: tasks.filter((task) => task.status === "failed").length,
      };
    }

    /** An explicit thread capture may finish that thread's attachment tasks. */
    async captureThreadAttachment(conversationId: string): Promise<boolean> {
      while (this.tickInFlight) await this.tickInFlight;
      const run = (async () => {
        const state = await this.load();
        if (state.pausedReason === "auth_required" ||
            (state.pausedReason === "rate_limited" && (state.resumeAt ?? Infinity) > this.now())) {
          return { asset: false };
        }
        return { asset: await this.processAsset(state, conversationId) };
      })().finally(() => {
        this.currentTask = null;
        this.tickInFlight = null;
      });
      this.tickInFlight = run;
      return (await run).asset;
    }

    /**
     * Provider-first live capture hook: after the page reports newly observed
     * DOM messages, ask the provider for the authoritative text of that
     * conversation. Fire-and-forget — the content-script ACK must never wait on
     * the provider — and throttled per conversation (60s).
     *
     * Unlike syncNow(): the queued item keeps its attempts/lastError (only the
     * retry gate notBefore is cleared), and an explicit Pause, a session-budget
     * pause or an active Retry-After window is never cleared here. An idle
     * engine is switched to "capture" so the queued detail is picked up now
     * (a paused engine stays paused). tick() still enforces
     * MIN_ACTION_INTERVAL_MS and 429 backoff, so a throttled request simply
     * leaves the item queued for the next alarm. Unknown conversations and an
     * auth_required pause are ignored silently.
     */
    requestRealtimeSync(conversationId: string): void {
      void this.queueRealtimeSync(conversationId).catch(() => undefined);
    }

    private async queueRealtimeSync(conversationId: string): Promise<void> {
      const state = await this.load();
      if (state.pausedReason === "auth_required") return;
      let item = state.items[conversationId];
      if (item === undefined) {
        if (!state.historyOptIn || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) {
          return;
        }
        item = {
          id: conversationId,
          updateTime: null,
          capturedUpdateTime: null,
          status: "queued",
          attempts: 0,
          title: null,
          lastError: null,
          notBefore: null,
        };
        state.items[conversationId] = item;
        state.discoveredCount = Object.keys(state.items).length;
      }
      const now = this.now();
      const recent = state.lastRealtimeRequestAt;
      // Only timestamps inside the throttle window matter; dropping the rest
      // keeps the persisted map bounded by live activity per minute.
      for (const [id, at] of Object.entries(recent)) {
        if (!Number.isFinite(at) || now - at >= REALTIME_SYNC_THROTTLE_MS) delete recent[id];
      }
      if (Object.prototype.hasOwnProperty.call(recent, conversationId)) return;
      recent[conversationId] = now;
      item.status = "queued";
      item.notBefore = null;
      if (state.historyOptIn && state.phase === "idle") state.phase = "capture";
      await this.save();
      await this.tick();
    }

    tick(conversationId?: string): Promise<Record<string, unknown>> {
      if (this.tickInFlight !== null) return this.tickInFlight;
      const run = this.tickOnce(conversationId).finally(async () => {
        this.currentTask = null;
        if (this.tickInFlight === run) this.tickInFlight = null;
        const state = this.state;
        if (state && (state.pausedReason || !state.historyOptIn || !Object.values(state.items).some(item =>
          (item.status === "queued" && this.isDue(item.notBefore, this.now())) ||
          (item.status === "done" && item.pageCapture?.status === "queued" &&
            this.isDue(item.pageCapture.notBefore, this.now()))))) {
          await this.env.finishPageBatch?.();
        }
      });
      this.tickInFlight = run;
      return run;
    }

    private async tickOnce(conversationId?: string): Promise<Record<string, unknown>> {
      const state = await this.load();
      const scopeAtStart = this.accountScope;
      const now = this.now();
      if (!state.historyOptIn && conversationId === undefined) return { ok: true, skipped: "disabled" };
      if (conversationId === undefined && this.env.historyBusy?.()) return { ok: true, skipped: "capture_busy" };
      if (this.auth === null) {
        state.lastError = "auth_headers_missing";
        await this.save();
        return { ok: false, error_code: "auth_headers_missing" };
      }
      const today = new Date(now).toISOString().slice(0, 10);
      if (state.day !== today) {
        state.day = today;
        state.usedToday = 0;
      }
      if (state.catalogRetryAt !== null && now >= state.catalogRetryAt) {
        // A previous catalog publish failed. Retry it on a normal tick so the
        // failure cannot sit unresolved forever; capture/discovery continues
        // regardless (the server also derives its catalog from the database).
        const published = await this.retryCatalogPublish(state);
        if (this.accountScope !== scopeAtStart) return { ok: true, skipped: "account_switched" };
        if (!published) state.catalogRetryAt = now + CATALOG_RETRY_MS;
        await this.save();
      }
      if (state.phase === "paused") {
        if (
          state.pausedReason === "rate_limited"
          && state.resumeAt !== null
          && now < state.resumeAt
        ) {
          return {
            ok: true,
            skipped: "rate_limited",
            rate_limited_until: new Date(state.resumeAt).toISOString(),
          };
        }
        if (state.pausedReason === "rate_limited" && state.historyOptIn) {
          // Backoff window elapsed: resume. If no details are queued, wait for
          // the normal (jittered) discovery interval instead of immediately
          // retrying discovery, so a persistent 429 cannot turn into a 5-minute
          // retry loop.
          const queued = Object.values(state.items).some((item) => item.status === "queued");
          state.phase = state.pendingFullScan ? "discover" : queued ? "capture" : "idle";
          state.pausedReason = null;
          state.resumeAt = null;
          state.lastError = null;
        } else if (
          state.pausedReason === "session_budget"
          && state.resumeAt !== null
          && now >= state.resumeAt
        ) {
          // A worker session is capped at 10 details; automatically open the
          // next session after the cooldown instead of requiring manual Start.
          state.sessionCaptures = 0;
          state.pausedReason = null;
          state.resumeAt = null;
          state.phase = Object.values(state.items).some((item) => item.status === "queued")
            ? "capture"
            : "idle";
        } else if (state.pausedReason === "daily_budget") {
          // Legacy state from the removed daily cap: resume immediately.
          state.pausedReason = null;
          state.resumeAt = null;
          state.phase = Object.values(state.items).some((item) => item.status === "queued")
            ? "capture"
            : "idle";
        } else if (conversationId === undefined || state.pausedReason !== "user") {
          return { ok: true, skipped: "paused", paused_reason: state.pausedReason };
        }
      }
      const actionInterval = state.fullScanActive ? 30_000 : MIN_ACTION_INTERVAL_MS;
      if (state.lastActionAt !== null && now - state.lastActionAt < actionInterval) {
        return { ok: true, skipped: "interval" };
      }
      const queuedItems = Object.values(state.items).filter((item) => item.status === "queued");
      const dueItems = queuedItems.filter((item) => this.isDue(item.notBefore, now));
      const hasPendingHistory = dueItems.length > 0;
      const queuedPages = Object.values(state.items).filter((item) =>
        item.status === "done" && item.pageCapture?.status === "queued");
      if (conversationId === undefined && state.phase !== "discover") {
        const nextPage = queuedPages.find((item) => this.isDue(item.pageCapture?.notBefore, now));
        if (nextPage && this.env.capturePage && this.env.canCapturePage?.() !== false) {
          return this.captureQueuedPage(state, nextPage);
        }
      }
      if (!state.fullScanActive && state.sessionCaptures >= MAX_PER_SESSION) {
        state.phase = "paused";
        state.pausedReason = "session_budget";
        state.resumeAt = now + 60 * 60_000;
        await this.save();
        return { ok: true, skipped: "session_budget" };
      }
      if (conversationId === undefined && state.phase !== "discover" && !hasPendingHistory && await this.processAsset(state)) {
        // Asset lookup/download/upload is one rate-limited action. Do not let
        // the next tick start another until the same 60s spacing has elapsed.
        state.lastActionAt = now;
        await this.save();
        return { ok: true, asset: true };
      }

      if (conversationId === undefined && state.phase === "idle") {
        const due = state.nextDiscoveryAt === null || now >= state.nextDiscoveryAt;
        if (!due) return { ok: true, skipped: "idle" };
        state.phase = "discover";
        await this.save();
        return { ok: true, phase: "discover" };
      }

      if (conversationId === undefined && state.phase === "discover") {
        this.currentTask = { kind: "catalog", title: null };
        // Persist the action time before the request: if the worker is killed
        // mid-request the action is not replayed immediately on restart.
        state.lastActionAt = now;
        await this.save();
        const result = await this.discover(state);
        if (!result.ok) {
          state.lastError = result.error_code;
          if (result.error_code === "rate_limited") {
            this.recordRateLimit(
              state,
              "list",
              result.retry_after_ms ?? null,
              result.retry_after_raw ?? null,
            );
          } else if (result.error_code === "auth_required") {
            state.phase = "paused";
            state.pausedReason = "auth_required";
            state.resumeAt = null;
          } else if (result.error_code === "history_catalog_pagination_incomplete") {
            state.pendingFullScan = false;
            state.fullScanActive = false;
            state.phase = "idle";
            state.nextDiscoveryAt = now + this.discoveryDelayMs();
          }
          await this.save();
          return result;
        }
        state.lastDiscoveryAt = now;
        state.nextDiscoveryAt = now + this.discoveryDelayMs();
        state.consecutive429 = 0;
        state.lastError = null;
        state.phase = "capture";
        await this.save();
        return { ok: true, phase: "capture", discovered: state.discoveredCount };
      }

      const next = dueItems
        .filter((item) => conversationId === undefined || item.id === conversationId)
        .sort((a, b) => Number(b.updateTime ?? 0) - Number(a.updateTime ?? 0))[0];
      if (next === undefined) {
        if (queuedItems.length > 0 || (state.fullScanActive && (queuedPages.length > 0 ||
          Object.values(state.assetTasks).some((task) => task.status === "queued")))) {
          // Everything runnable is waiting out a retry backoff. Stay in
          // "capture" so status still reports in-progress work; a later tick
          // picks the item up when notBefore has passed.
          return { ok: true, skipped: "not_before" };
        }
        state.phase = "idle";
        if (state.fullScanActive) state.sessionCaptures = 0;
        state.fullScanActive = false;
        await this.save();
        return { ok: true, phase: "idle", done: state.doneCount };
      }
      state.lastActionAt = now;
      await this.save();
      this.currentTask = { kind: "conversation", title: next.title ?? null };
      const detail = await this.fetchConversationDetail(next.id);
      state.usedToday += 1;
      state.sessionCaptures += 1;
      if (!detail.ok) {
        if (detail.error_code === "rate_limited") {
          this.recordRateLimit(
            state,
            "detail",
            detail.retry_after_ms ?? null,
            detail.retry_after_raw ?? null,
          );
        } else if (detail.error_code === "auth_required") {
          state.lastError = "auth_required";
          state.phase = "paused";
          state.pausedReason = "auth_required";
          state.resumeAt = null;
        } else {
          this.recordItemFailure(state, next, detail.error_code, now);
        }
        await this.save();
        return { ok: false, error_code: detail.error_code };
      }
      const events = this.eventsForConversation(next.id, detail.value, now);
      if (events.length === 0) {
        this.recordItemFailure(state, next, "history_detail_empty", now);
        await this.save();
        return { ok: false, error_code: "history_detail_empty" };
      }
      const enqueued = await this.env.enqueue(events);
      if (!enqueued.ok || enqueued.rejected > 0) {
        this.recordItemFailure(state, next, "history_enqueue_failed", now);
        await this.save();
        return { ok: false, error_code: "history_enqueue_failed" };
      }
      next.status = "done";
      const observation = events[0]?.payload;
      const refs = isRecord(observation) &&
        Array.isArray(observation.visible_message_refs) &&
        Array.isArray(observation.warnings) &&
        !observation.warnings.includes("history_api_branch_unresolved")
        ? observation.visible_message_refs : [];
      const firstRef = refs[0];
      const lastRef = refs[refs.length - 1];
      const media = new Set<string>();
      for (const event of events) {
        const payload = event.payload;
        if (event.event_type === "message_observed" && isRecord(payload) && payload.role === "assistant" &&
            typeof payload.message_key === "string" && typeof payload.text === "string" &&
            /<(?:AsyncImage|AsyncImageGroup|ImageCollage)\b/i.test(payload.text)) {
          media.add(payload.message_key);
        }
      }
      const required = refs.filter((ref): ref is string => typeof ref === "string" && media.has(ref));
      const unchangedPage = JSON.stringify(next.mediaMessageRefs) === JSON.stringify(required) &&
        next.pageCapture?.status === "done" && next.capturedUpdateTime !== null &&
        next.capturedUpdateTime === this.updateTime(detail.value) &&
        lastRef === "chatgpt:" + next.lastVisibleMessageId && firstRef === "chatgpt:" + next.firstVisibleMessageId;
      next.mediaMessageRefs = required;
      next.firstVisibleMessageId = typeof firstRef === "string" ? firstRef.slice("chatgpt:".length) : undefined;
      next.lastVisibleMessageId = typeof lastRef === "string" ? lastRef.slice("chatgpt:".length) : undefined;
      if (conversationId === undefined && this.env.capturePage && (required.length > 0 || (!refs.length && media.size > 0))) {
        if (!unchangedPage) next.pageCapture = { status: "queued", attempts: 0, notBefore: null, reason: null };
      } else if (conversationId === undefined) {
        next.pageCapture = undefined;
      }
      next.lastError = null;
      next.notBefore = null;
      if (isRecord(detail.value) && typeof detail.value.title === "string") {
        next.title = detail.value.title;
      }
      // Keep the list-derived updateTime used by discovery and remember the
      // provider detail update_time separately so a later discovery can tell
      // "changed after this capture" from "already captured" (avoids duplicate
      // detail fetches).
      next.capturedUpdateTime = this.updateTime(detail.value) ?? next.capturedUpdateTime;
      next.updateTime = next.updateTime ?? this.updateTime(detail.value);
      this.trackAssets(events, state);
      state.doneCount = Object.values(state.items).filter((item) => item.status === "done").length;
      state.failedCount = Object.values(state.items).filter((item) => item.status === "failed").length;
      state.consecutive429 = 0;
      state.lastSuccessAt = new Date(now).toISOString();
      state.lastError = null;
      await this.save();
      return { ok: true, captured: next.id, done: state.doneCount };
    }

    private async captureQueuedPage(state: HistoryApiState, item: HistoryApiItem): Promise<Record<string, unknown>> {
      const page = item.pageCapture!;
      const scope = this.accountScope;
      const interrupted = () => {
        if (scope !== this.accountScope) return "account_changed";
        if (!state.historyOptIn) return "capture_stopped";
        return state.pausedReason === "rate_limited" || state.pausedReason === "auth_required"
          ? state.pausedReason : null;
      };
      state.lastActionAt = this.now();
      await this.save();
      const reason = await this.env.capturePage!(item, interrupted).catch(() => "capture_failed");
      if (scope !== this.accountScope || state.items[item.id] !== item || item.pageCapture !== page) {
        return { ok: false, skipped: "account_changed" };
      }
      page.reason = reason;
      if (reason === null) {
        page.status = "done";
        page.notBefore = null;
      } else if (interrupted() === null && reason !== "capture_disabled" && reason !== "capture_busy") {
        page.attempts += 1;
        page.status = page.attempts >= ITEM_MAX_ATTEMPTS ? "partial" : "queued";
        page.notBefore = page.status === "queued" ? this.now() + this.itemRetryDelayMs(page.attempts) : null;
      }
      await this.save();
      return { ok: reason === null, captured_page: item.id, ...(reason ? { skipped: reason } : {}) };
    }

    async pageCaptured(conversationId: string): Promise<void> {
      const state = await this.load();
      const item = state.items[conversationId];
      if (item?.status !== "done" || item.pageCapture?.status === "done") return;
      item.pageCapture = { status: "done", attempts: 0, notBefore: null, reason: null };
      await this.save();
    }

    private async discover(state: HistoryApiState): Promise<
      | { ok: true }
      | { ok: false; error_code: string; retry_after_ms?: number; retry_after_raw?: string | null }
    > {
      const scopeAtStart = this.accountScope;
      const full = state.pendingFullScan === true;
      const seen: Record<string, string | null> = {};
      const catalog: CatalogItem[] = [];
      const catalogIndex: Record<string, number> = {};
      // Incremental checks request the first page of the normal and tpp lists
      // only (two requests). A complete paged scan covering the archived/tpp
      // variants is an explicit user action (fullScan) and is never triggered
      // by Start or by a worker restart.
      const variants: Array<{ archived: boolean; origin: "exclude" | "tpp" }> = full
        ? [
            { archived: false, origin: "exclude" },
            { archived: false, origin: "tpp" },
            { archived: true, origin: "exclude" },
            { archived: true, origin: "tpp" },
          ]
        : [
            { archived: false, origin: "exclude" },
            { archived: false, origin: "tpp" },
          ];
      const maxPages = full ? 200 : 1;
      for (const variant of variants) {
        let offset = 0;
        for (let page = 0; page < maxPages; page++) {
          const originParam = variant.origin === "tpp"
            ? "conversation_origin=tpp"
            : "exclude_conversation_origin=tpp";
          const response = await this.fetchJson(
            `/backend-api/conversations?${originParam}&expand=false&hide_snorlax=false&is_archived=${variant.archived}&is_starred=false&limit=100&order=updated&offset=${offset}`,
          );
          if (!response.ok) {
            return {
              ok: false,
              error_code: response.error_code,
              retry_after_ms: response.retry_after_ms,
              retry_after_raw: response.retry_after_raw ?? null,
            };
          }
          const envelope = response.value;
          const items = isRecord(envelope) && Array.isArray(envelope.items) ? envelope.items : [];
          for (const raw of items) {
            if (!isRecord(raw) || !isNonEmptyString(raw.id)) continue;
            const updateTime = this.updateTime(raw);
            const title = typeof raw.title === "string" ? raw.title : null;
            const ref = `chatgpt:${raw.id}`;
            const existingIndex = catalogIndex[raw.id];
            if (existingIndex === undefined) {
              catalogIndex[raw.id] = catalog.length;
              catalog.push({ conversation_ref: ref, title, update_time: updateTime });
            } else {
              const entry = catalog[existingIndex];
              if (title !== null) entry.title = title;
              if (updateTime !== null) entry.update_time = updateTime;
            }
            const current = seen[raw.id];
            if (current === undefined || current === null) {
              seen[raw.id] = updateTime;
            } else if (updateTime !== null && Number(updateTime) > Number(current)) {
              // The same conversation can appear in both the normal and tpp
              // list with different timestamps; keep the newest.
              seen[raw.id] = updateTime;
            }
          }
          const total = isRecord(envelope) && typeof envelope.total === "number" ? envelope.total : offset + items.length;
          offset += items.length;
          if (full && offset < total && (items.length === 0 || page + 1 === maxPages)) {
            return { ok: false, error_code: "history_catalog_pagination_incomplete" };
          }
          if (items.length === 0 || offset >= total) break;
        }
      }
      if (this.accountScope !== scopeAtStart) {
        return { ok: false, error_code: "account_switched" };
      }
      for (const [id, updateTime] of Object.entries(seen)) {
        const catalogEntry = catalogIndex[id] === undefined ? undefined : catalog[catalogIndex[id]];
        const title = catalogEntry === undefined ? null : catalogEntry.title;
        const existing = state.items[id];
        if (existing === undefined) {
          state.items[id] = {
            id,
            updateTime,
            capturedUpdateTime: null,
            status: "queued",
            attempts: 0,
            title,
            lastError: null,
            notBefore: null,
          };
          state.discoveredCount += 1;
        } else {
          if (title !== null) existing.title = title;
          const previous = existing.updateTime === null
            ? null
            : this.updateTime({ update_time: existing.updateTime });
          if (full) {
            existing.status = "queued";
            existing.attempts = 0;
            existing.lastError = null;
            existing.notBefore = null;
            existing.pageCapture = undefined;
          } else if (updateTime !== null && previous !== updateTime) {
            if (existing.status === "done") {
              // The detail endpoint's update_time is a moment later than the list
              // value for the same revision. If the list change is not newer than
              // what the last capture already contained, do not fetch it again.
              const captured = existing.capturedUpdateTime === null
                ? null
                : this.updateTime({ update_time: existing.capturedUpdateTime });
              const alreadyCaptured = captured !== null
                && Number(updateTime) <= Number(captured) + RECAPTURE_SLACK_SECONDS;
              if (!alreadyCaptured) {
                existing.status = "queued";
                existing.attempts = 0;
                existing.lastError = null;
                existing.notBefore = null;
              }
            } else if (existing.status === "failed") {
              // A conversation that failed capture is retried automatically once
              // the provider reports a newer revision.
              existing.status = "queued";
              existing.attempts = 0;
              existing.lastError = null;
              existing.notBefore = null;
            }
          }
          existing.updateTime = updateTime ?? previous;
        }
      }
      state.discoveredCount = Object.keys(state.items).length;
      if (full) {
        state.doneCount = Object.values(state.items).filter((item) => item.status === "done").length;
        state.failedCount = Object.values(state.items).filter((item) => item.status === "failed").length;
        // Rebuild transfers from the newly discovered details. Verified bytes are
        // still resolved by the archive, but previous failures cannot veto a scan.
        state.assetTasks = {};
        state.fullDiscoveryDone = true;
        state.pendingFullScan = false;
      }
      if (this.env.publishCatalog) {
        try {
          const published = await Promise.resolve(
            this.env.publishCatalog(catalog, full, this.accountScope, this.emailFromAuth()),
          );
          if (published !== false) {
            state.catalogInitialized = true;
            if (state.lastError === "catalog_publish_failed") state.lastError = null;
          } else {
            // Keep discovery/capture running, but make the failure visible and
            // retry on the next tick instead of silently never publishing again.
            state.catalogInitialized = false;
            state.lastError = "catalog_publish_failed";
            state.catalogRetryAt = this.now() + CATALOG_RETRY_MS;
          }
        } catch {
          state.catalogInitialized = false;
          state.lastError = "catalog_publish_failed";
          state.catalogRetryAt = this.now() + CATALOG_RETRY_MS;
        }
      } else {
        state.catalogInitialized = true;
      }
      return { ok: true };
    }

    /** Publish the catalog derived from the persisted item list (retry path). */
    private async retryCatalogPublish(state: HistoryApiState): Promise<boolean> {
      if (!this.env.publishCatalog) return true;
      const items: CatalogItem[] = Object.values(state.items).map((item) => ({
        conversation_ref: `chatgpt:${item.id}`,
        title: item.title ?? null,
        update_time: item.updateTime,
      }));
      try {
        const published = await Promise.resolve(
          this.env.publishCatalog(items, state.fullDiscoveryDone === true, this.accountScope, this.emailFromAuth()),
        );
        if (published === false) return false;
        state.catalogInitialized = true;
        state.catalogRetryAt = null;
        if (state.lastError === "catalog_publish_failed") state.lastError = null;
        return true;
      } catch {
        return false;
      }
    }

    /** Next incremental check time with +/-15% jitter (docs/04 requires jitter). */
    private discoveryDelayMs(): number {
      const factor = 1 + (this.random() * 2 - 1) * DISCOVERY_JITTER;
      return Math.round(DISCOVERY_INTERVAL_MS * factor);
    }

    /** Exponential backoff for consecutive 429s, never shorter than Retry-After. */
    private rateLimitDelayMs(retryAfterMs: number | null, consecutive429: number): number {
      const exponent = Math.min(Math.max(consecutive429, 1) - 1, 10);
      const backoff = Math.min(RATE_LIMIT_BASE_MS * Math.pow(2, exponent), RATE_LIMIT_CAP_MS);
      const base = Math.max(retryAfterMs ?? 0, backoff);
      // Jitter only extends the wait, so a server Retry-After is never shortened.
      return Math.round(base * (1 + RATE_LIMIT_JITTER * this.random()));
    }

    private recordRateLimit(
      state: HistoryApiState,
      endpoint: HistoryRequestKind,
      retryAfterMs: number | null,
      retryAfterRaw: string | null,
    ): void {
      state.consecutive429 += 1;
      state.total429 += 1;
      state.last429At = isoNow(this.now());
      state.last429Endpoint = endpoint;
      state.lastRetryAfterRaw = typeof retryAfterRaw === "string"
        ? retryAfterRaw.slice(0, MAX_RETRY_AFTER_RAW_LENGTH)
        : null;
      state.phase = "paused";
      state.pausedReason = "rate_limited";
      state.resumeAt = this.now() + this.rateLimitDelayMs(retryAfterMs, state.consecutive429);
      state.lastError = "rate_limited";
    }

    /** True when a queued item/task may be attempted at `now`. */
    private isDue(notBefore: number | null | undefined, now: number): boolean {
      return notBefore === null || notBefore === undefined || now >= notBefore;
    }

    private itemRetryDelayMs(attempts: number): number {
      return Math.min(
        ITEM_RETRY_BASE_MS * Math.pow(2, Math.max(attempts - 1, 0)),
        ITEM_RETRY_CAP_MS,
      );
    }

    /** Record a transient capture failure; failed items stay failed until a
     *  provider update or an explicit syncNow requeues them. */
    private recordItemFailure(
      state: HistoryApiState,
      item: HistoryApiItem,
      errorCode: string,
      now: number,
    ): void {
      item.attempts += 1;
      item.lastError = errorCode;
      item.status = item.attempts >= ITEM_MAX_ATTEMPTS ? "failed" : "queued";
      item.notBefore = item.status === "failed" ? null : now + this.itemRetryDelayMs(item.attempts);
      if (item.status === "failed") state.failedCount += 1;
      state.lastError = errorCode;
    }

    private assetRetryDelayMs(attempts: number): number {
      return Math.min(
        ASSET_RETRY_BASE_MS * Math.pow(2, Math.max(attempts - 1, 0)),
        ASSET_RETRY_CAP_MS,
      );
    }

    private recordAssetFailure(
      task: HistoryAssetTask,
      state: HistoryApiState,
      errorCode: string,
      stopRetrying = false,
    ): void {
      task.attempts += 1;
      task.lastError = errorCode;
      if (stopRetrying || task.attempts >= ASSET_MAX_ATTEMPTS) {
        task.status = "failed";
        task.notBefore = null;
      } else {
        task.status = "queued";
        task.notBefore = this.now() + this.assetRetryDelayMs(task.attempts);
      }
      state.lastError = errorCode;
    }

    private recordAssetSuccess(task: HistoryAssetTask, state: HistoryApiState): void {
      task.status = "done";
      task.lastError = null;
      task.notBefore = null;
      state.consecutive429 = 0;
      state.lastSuccessAt = new Date(this.now()).toISOString();
      state.lastError = null;
    }

    private async abandonAssetUpload(assetRefId: string, sessionId: string): Promise<void> {
      if (typeof this.env.abandonAssetUpload !== "function") return;
      try {
        await this.env.abandonAssetUpload(assetRefId, sessionId);
      } catch {
        // Abandoning a partially stored session is best effort; the local
        // service cleans up orphaned sessions/chunks itself.
      }
    }

    private retryAfter(response: { headers: { get(name: string): string | null } }): {
      ms: number;
      raw: string | null;
    } {
      let raw: string | null = null;
      try {
        raw = response.headers.get("retry-after");
      } catch {
        raw = null;
      }
      return {
        ms: parseRetryAfterMs(raw, this.now()),
        raw: typeof raw === "string" ? raw : null,
      };
    }

    private updateTime(raw: unknown): string | null {
      if (!isRecord(raw)) return null;
      const value = raw.update_time ?? raw.updateTime;
      let ms: number | null = null;
      if (typeof value === "number" && Number.isFinite(value)) {
        ms = value >= 1e12 ? value : value * 1000;
      } else if (typeof value === "string" && value.length > 0) {
        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
          ms = numeric >= 1e12 ? numeric : numeric * 1000;
        } else {
          const parsed = Date.parse(value);
          if (Number.isFinite(parsed)) ms = parsed;
        }
      }
      if (ms === null) return null;
      // Second precision is enough for requeue detection and avoids comparing
      // the same timestamp represented as seconds vs milliseconds.
      return String(Math.round(ms / 1000));
    }

    private async fetchConversationDetail(
      id: string,
    ): Promise<
      | { ok: true; value: unknown }
      | { ok: false; error_code: string; retry_after_ms?: number; retry_after_raw?: string | null }
    > {
      const base = `/backend-api/conversations/${encodeURIComponent(id)}?num_turns=10&include_has_versions=true`;
      const first = await this.fetchJson(base);
      if (!first.ok || !isRecord(first.value)) return first;
      const messages = Array.isArray(first.value.messages) ? first.value.messages.filter(isRecord) : [];
      const seen: Record<string, boolean> = {};
      for (const message of messages) {
        if (isNonEmptyString(message.id)) seen[message.id] = true;
      }
      const all = messages.slice();
      let pageInfo = isRecord(first.value.page_info) ? first.value.page_info : null;
      const visitedCursors = new Set<string>();
      for (let page = 0; page < 200 && pageInfo?.has_previous_page === true; page++) {
        const cursor = pageInfo.start_cursor;
        if (!isNonEmptyString(cursor) || visitedCursors.has(cursor)) {
          return { ok: false, error_code: "history_detail_pagination_incomplete" };
        }
        visitedCursors.add(cursor);
        const older = await this.fetchJson(
          `${base}&before=${encodeURIComponent(cursor)}`,
        );
        if (!older.ok || !isRecord(older.value)) {
          return older.ok
            ? { ok: false, error_code: "history_detail_page_failed" }
            : {
                ok: false,
                error_code: older.error_code,
                retry_after_ms: older.retry_after_ms,
                retry_after_raw: older.retry_after_raw ?? null,
              };
        }
        const olderMessages = Array.isArray(older.value.messages)
          ? older.value.messages.filter(isRecord)
          : [];
        const fresh = olderMessages.filter(
          (message) => isNonEmptyString(message.id) && seen[message.id] !== true,
        );
        for (const message of fresh) seen[message.id as string] = true;
        all.unshift(...fresh);
        pageInfo = isRecord(older.value.page_info) ? older.value.page_info : null;
      }
      if (pageInfo?.has_previous_page === true) {
        return { ok: false, error_code: "history_detail_pagination_incomplete" };
      }
      return { ok: true, value: { ...first.value, messages: all } };
    }

    private visibleMessage(message: Record<string, unknown>): boolean {
      const role = isRecord(message.author) && typeof message.author.role === "string"
        ? message.author.role
        : "unknown";
      const content = isRecord(message.content) ? message.content : null;
      const contentType = content && typeof content.content_type === "string"
        ? content.content_type
        : "unknown";
      const metadata = isRecord(message.metadata) ? message.metadata : null;
      if (metadata && metadata.is_visually_hidden_from_conversation === true) return false;
      const hasAttachments = Boolean(metadata && Array.isArray(metadata.attachments) && metadata.attachments.length > 0);
      const hasAssetPointer = content && Array.isArray(content.parts)
        ? content.parts.some((part) => isRecord(part) && isNonEmptyString(part.asset_pointer))
        : false;
      if (role === "tool") {
        if (contentType === "multimodal_text") return hasAssetPointer || hasAttachments;
        if (contentType === "execution_output") return this.messageText(message).length > 0;
        return false;
      }
      if (role !== "user" && role !== "assistant") return false;
      if (contentType === "text" || contentType === "multimodal_text") {
        if (typeof message.recipient === "string" && message.recipient !== "all") return false;
        return this.messageText(message).length > 0 || hasAttachments || hasAssetPointer;
      }
      if (role === "assistant" && contentType === "code" && (
        message.recipient === "python" || (content !== null && typeof content.language === "string")
      )) {
        return this.messageText(message).length > 0;
      }
      if (role === "assistant" && contentType === "tether_quote") {
        return this.messageText(message).length > 0;
      }
      return false;
    }

    /**
     * Remember attachment references from a captured conversation. Each task
     * keeps the conversation id/title so the popup can retry a whole
     * conversation's failed attachments via syncNow().
     */
    private trackAssets(events: Envelope[], state: HistoryApiState): void {
      let conversationId: string | null = null;
      let conversationTitle: string | null = null;
      for (const event of events) {
        if (!isRecord(event.payload)) continue;
        if (event.event_type === "conversation_observed") {
          const payload = event.payload as Record<string, unknown>;
          const key = payload.conversation_key;
          if (isNonEmptyString(key) && key.indexOf("chatgpt:") === 0) {
            conversationId = key.slice("chatgpt:".length);
          } else if (typeof event.conversation_ref === "string" && event.conversation_ref.length > 0) {
            conversationId = event.conversation_ref;
          }
          if (typeof payload.title === "string") conversationTitle = payload.title;
          continue;
        }
        if (event.event_type !== "asset_referenced") continue;
        const payload = event.payload as Record<string, unknown>;
        const assetKey = payload.asset_key;
        const providerFileId = payload.provider_file_id;
        if (!isNonEmptyString(assetKey) || !isNonEmptyString(providerFileId)) continue;
        const existing = state.assetTasks[assetKey];
        if (existing !== undefined) {
          // Later captures may improve the metadata of an already known asset
          // without resetting its transfer progress.
          if (existing.conversationId === undefined || existing.conversationId === null) {
            existing.conversationId = conversationId;
          }
          if ((existing.title === undefined || existing.title === null) && conversationTitle !== null) {
            existing.title = conversationTitle;
          }
          if (existing.mimeType.length === 0 && typeof payload.mime_hint === "string") {
            existing.mimeType = payload.mime_hint;
          }
          if (existing.displayName === null && typeof payload.display_name === "string") {
            existing.displayName = payload.display_name;
          }
          if (existing.providerFileId.length === 0) existing.providerFileId = providerFileId;
          // Migrate legacy size-cap failures: the old 64 MiB guard marked a
          // download "failed" before it ever attempted an upload (attempts 0,
          // no error), so those tasks would otherwise stay failed forever.
          // Genuine HTTP/chunk failures always recorded attempts > 0.
          if (
            existing.status === "failed"
            && existing.attempts === 0
            && (existing.lastError ?? null) === null
          ) {
            existing.status = "queued";
            existing.lastError = null;
            existing.notBefore = null;
          }
          continue;
        }
        state.assetTasks[assetKey] = {
          assetKey,
          providerFileId,
          mimeType: typeof payload.mime_hint === "string" ? payload.mime_hint : "application/octet-stream",
          displayName: typeof payload.display_name === "string" ? payload.display_name : null,
          status: "queued",
          attempts: 0,
          conversationId,
          title: conversationTitle,
          lastError: null,
          notBefore: null,
        };
      }
    }

    private async fetchDownloadResponse(
      rawUrl: string,
      extraHeaders: Record<string, string> = {},
    ): Promise<
      | { ok: true; response: HttpResponseLike; authenticated: boolean }
      | { ok: false; error_code: string }
    > {
      let current = rawUrl;
      for (let redirects = 0; redirects <= MAX_DOWNLOAD_REDIRECTS; redirects++) {
        const target = resolveDownloadTarget(current);
        if (!target.ok) return { ok: false, error_code: target.error_code };
        const headers: Record<string, string> = { accept: "*/*", ...extraHeaders };
        if (target.authenticated) {
          if (this.auth === null) return { ok: false, error_code: "auth_headers_missing" };
          Object.assign(headers, this.auth.headers);
        }
        const response = await this.fetchProvider(target.url, {
          method: "GET",
          headers,
          redirect: "manual",
        });
        if ([301, 302, 303, 307, 308].indexOf(response.status) < 0) {
          return { ok: true, response, authenticated: target.authenticated };
        }
        let location: string | null = null;
        try {
          location = response.headers.get("location");
        } catch {
          location = null;
        }
        if (location === null || location.length === 0) {
          return { ok: false, error_code: "redirect_location_missing" };
        }
        try {
          current = new URL(location, target.url).toString();
        } catch {
          return { ok: false, error_code: "invalid_download_url" };
        }
      }
      return { ok: false, error_code: "too_many_redirects" };
    }

    /** Materialize an already-observed inline image through the usual verified blob path. */
    async captureInlineImage(assetKey: string, url: string, scope: string): Promise<boolean> {
      const source = inlineImageUrl(url);
      if (!source || !this.env.lookupAsset || !this.env.uploadAsset) return false;
      const reference = await this.env.lookupAsset(assetKey, scope);
      if (reference?.status === "verified_blob") return true;
      if (!reference?.asset_ref_id) return false;
      try {
        const limit = INLINE_IMAGE_MAX_BYTES;
        const response = await this.fetchProvider(source, {
          credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
          signal: AbortSignal.timeout(15000),
        }, "asset");
        const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() || "";
        if (response.status !== 200 || !response.body || !INLINE_IMAGE_MIME.test(mime) ||
          Number(response.headers.get("content-length")) > limit) {
          await response.body?.cancel();
          return false;
        }
        const chunks: Uint8Array[] = [];
        const reader = response.body.getReader();
        let total = 0;
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > limit) {
            await reader.cancel();
            return false;
          }
          chunks.push(part.value);
        }
        if (!total) return false;
        const buffer = new ArrayBuffer(total);
        const bytes = new Uint8Array(buffer);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return await this.uploadInlineImage(reference.asset_ref_id, buffer, mime);
      } catch {
        return false;
      }
    }

    async captureInlineImageBytes(assetKey: string, encoded: string, mime: string, scope: string): Promise<boolean> {
      if (!INLINE_IMAGE_MIME.test(mime) || !encoded || encoded.length > Math.ceil(INLINE_IMAGE_MAX_BYTES / 3) * 4 ||
          !this.env.lookupAsset || !this.env.uploadAsset) return false;
      const reference = await this.env.lookupAsset(assetKey, scope);
      if (reference?.status === "verified_blob") return true;
      if (!reference?.asset_ref_id) return false;
      try {
        const decoded = atob(encoded);
        if (!decoded.length || decoded.length > INLINE_IMAGE_MAX_BYTES) return false;
        const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
        return await this.uploadInlineImage(reference.asset_ref_id, bytes.buffer, mime);
      } catch {
        return false;
      }
    }

    private async uploadInlineImage(referenceId: string, bytes: ArrayBuffer, mime: string): Promise<boolean> {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
      return this.env.uploadAsset!(referenceId, bytes, mime, sha);
    }

    private async processAsset(state: HistoryApiState, conversationId?: string): Promise<boolean> {
      const env = this.env;
      if (!env.lookupAsset || this.auth === null) return false;
      const canSingleShot = typeof env.uploadAsset === "function";
      const canChunked = typeof env.createAssetUpload === "function"
        && typeof env.uploadAssetChunk === "function"
        && typeof env.completeAssetUpload === "function";
      if (!canSingleShot && !canChunked) return false;
      const scopeAtStart = this.accountScope;
      const now = this.now();
      const task = Object.values(state.assetTasks).find(
        (item) => item.status === "queued" && this.isDue(item.notBefore, now) &&
          (conversationId === undefined || item.conversationId === conversationId),
      );
      if (task === undefined) return false;
      this.currentTask = { kind: "attachment", title: task.displayName ?? task.title ?? null };
      state.lastActionAt = now;
      await this.save();
      const lookup = await env.lookupAsset(task.assetKey, this.accountScope);
      if (this.accountScope !== scopeAtStart) return false;
      if (lookup === null || lookup.asset_ref_id === null) {
        this.recordAssetFailure(task, state, "asset_lookup_unavailable");
        await this.save();
        return true;
      }
      const assetRefId = lookup.asset_ref_id;
      if (lookup.status === "verified_blob") {
        this.recordAssetSuccess(task, state);
        await this.save();
        return true;
      }
      if (task.providerFileId.length === 0) {
        task.status = "failed";
        task.attempts += 1;
        task.lastError = "provider_file_id_missing";
        task.notBefore = null;
        state.lastError = "provider_file_id_missing";
        await this.save();
        return true;
      }
      try {
        const info = await this.fetchJson(
          `/backend-api/files/${encodeURIComponent(task.providerFileId.replace(/^[a-z][a-z0-9_-]*:\/\//i, ""))}/download`,
        );
        if (this.accountScope !== scopeAtStart) return false;
        if (!info.ok || !isRecord(info.value) || !isNonEmptyString(info.value.download_url)) {
          if (info.ok || !this.handleAssetHttpRejection(task, state, info.http_status, true,
            info.retry_after_ms, info.retry_after_raw)) {
            this.recordAssetFailure(task, state, info.ok ? "asset_download_info_invalid" : info.error_code);
          }
          await this.save();
          return true;
        }
        const rawUrl = info.value.download_url;
        const mimeType = typeof info.value.mime_type === "string"
          ? info.value.mime_type
          : task.mimeType;
        const sizeBytes = this.byteSize(info.value.file_size_bytes);
        if (sizeBytes !== null && sizeBytes > MAX_ASSET_BYTES) {
          // Above the local ceiling is a permanent condition for this provider
          // file; retrying cannot help, so fail it with a clear error.
          task.status = "failed";
          task.attempts += 1;
          task.lastError = "asset_too_large";
          task.notBefore = null;
          state.lastError = "asset_too_large";
          await this.save();
          return true;
        }
        if (sizeBytes !== null && sizeBytes > ASSET_SINGLE_SHOT_MAX_BYTES && canChunked) {
          await this.chunkedAssetUpload(task, state, assetRefId, sizeBytes, rawUrl, mimeType);
        } else {
          await this.singleShotAssetUpload(task, state, assetRefId, rawUrl, mimeType);
        }
      } catch {
        this.recordAssetFailure(task, state, "asset_transfer_failed");
      }
      await this.save();
      return true;
    }

    /** Parse the provider's file_size_bytes (number or numeric string). */
    private byteSize(value: unknown): number | null {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
      }
      if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
      return null;
    }

    private handleDownloadRejection(
      task: HistoryAssetTask,
      state: HistoryApiState,
      download: { response: HttpResponseLike; authenticated: boolean },
    ): boolean {
      const { response, authenticated } = download;
      const retry = response.status === 429 ? this.retryAfter(response) : null;
      return this.handleAssetHttpRejection(task, state, response.status, authenticated, retry?.ms, retry?.raw);
    }

    private handleAssetHttpRejection(
      task: HistoryAssetTask,
      state: HistoryApiState,
      status: number | undefined,
      authenticated: boolean,
      retryAfterMs?: number | null,
      retryAfterRaw?: string | null,
    ): boolean {
      if (status === 429) {
        this.recordRateLimit(state, "asset", retryAfterMs ?? null, retryAfterRaw ?? null);
        task.lastError = "rate_limited";
        task.notBefore = state.resumeAt;
        return true;
      }
      if (status !== 401 && status !== 403 && status !== 404 && status !== 410) return false;
      if (!authenticated) {
        // The next attempt obtains a fresh URL. A signed link says nothing about account access.
        this.recordAssetFailure(task, state, `download_link_http_${status}`);
      } else if (status === 401) {
        task.lastError = "file_auth_required";
        state.lastError = "auth_required";
        state.phase = "paused";
        state.pausedReason = "auth_required";
        state.resumeAt = null;
      } else if (status === 403) {
        this.recordAssetFailure(task, state, "file_access_denied", true);
      } else {
        this.recordAssetFailure(task, state, status === 410 ? "file_gone" : "file_not_found", true);
      }
      return true;
    }

    /** Download and upload one attachment that fits the single-shot limit. */
    private async singleShotAssetUpload(
      task: HistoryAssetTask,
      state: HistoryApiState,
      assetRefId: string,
      rawUrl: string,
      mimeType: string,
    ): Promise<void> {
      const upload = this.env.uploadAsset;
      if (typeof upload !== "function") {
        this.recordAssetFailure(task, state, "upload_unsupported");
        return;
      }
      const download = await this.fetchDownloadResponse(rawUrl);
      if (!download.ok) {
        this.recordAssetFailure(task, state, download.error_code);
        return;
      }
      const response = download.response;
      if (this.handleDownloadRejection(task, state, download)) return;
      if (response.status !== 200 || typeof response.arrayBuffer !== "function") {
        this.recordAssetFailure(task, state, `http_${response.status}`);
        return;
      }
      const contentLengthHeader = response.headers?.get?.("content-length");
      const declaredBytes = contentLengthHeader !== null && contentLengthHeader !== undefined && /^\d+$/.test(contentLengthHeader)
        ? Number(contentLengthHeader)
        : null;
      if (declaredBytes !== null && declaredBytes > MAX_ASSET_BYTES) {
        task.status = "failed";
        task.attempts += 1;
        task.lastError = "asset_too_large";
        task.notBefore = null;
        state.lastError = "asset_too_large";
        return;
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > MAX_ASSET_BYTES) {
        task.status = "failed";
        task.attempts += 1;
        task.lastError = "asset_too_large";
        task.notBefore = null;
        state.lastError = "asset_too_large";
        return;
      }
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const sha256 = Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      let uploaded = false;
      try {
        uploaded = await upload.call(this.env, assetRefId, bytes, mimeType, sha256);
      } catch {
        uploaded = false;
      }
      if (uploaded) {
        this.recordAssetSuccess(task, state);
      } else {
        this.recordAssetFailure(task, state, "upload_failed");
      }
    }

    /**
     * Download a large attachment with Range requests and forward it to the
     * local service through a chunked upload session. Only one chunk is held in
     * memory at a time; a fatal error abandons the server session so a partial
     * blob is never reported as backed up.
     */
    private async chunkedAssetUpload(
      task: HistoryAssetTask,
      state: HistoryApiState,
      assetRefId: string,
      sizeBytes: number,
      rawUrl: string,
      mimeType: string,
    ): Promise<void> {
      const create = this.env.createAssetUpload;
      const uploadChunk = this.env.uploadAssetChunk;
      const complete = this.env.completeAssetUpload;
      if (
        typeof create !== "function"
        || typeof uploadChunk !== "function"
        || typeof complete !== "function"
      ) {
        this.recordAssetFailure(task, state, "chunk_upload_unsupported");
        return;
      }
      let session: AssetUploadSession | null = null;
      try {
        session = await create.call(this.env, assetRefId, sizeBytes, mimeType);
      } catch {
        session = null;
      }
      if (session === null || !session.ok || session.sessionId === null) {
        this.recordAssetFailure(task, state, session === null || session.error === null
          ? "upload_session_failed"
          : session.error);
        return;
      }
      const sessionId = session.sessionId;
      // Never exceed one 16 MiB chunk even if the service proposes more.
      const chunkBytes = session.chunkSize > 0
        ? Math.min(Math.floor(session.chunkSize), ASSET_CHUNK_BYTES)
        : ASSET_CHUNK_BYTES;
      let index = 0;
      try {
        for (let start = 0; start < sizeBytes; start += chunkBytes) {
          const end = Math.min(start + chunkBytes, sizeBytes) - 1;
          const part = await this.fetchDownloadResponse(rawUrl, {
            range: `bytes=${start}-${end}`,
          });
          if (!part.ok) {
            this.recordAssetFailure(task, state, part.error_code);
            await this.abandonAssetUpload(assetRefId, sessionId);
            return;
          }
          const response = part.response;
          if (this.handleDownloadRejection(task, state, part)) {
            await this.abandonAssetUpload(assetRefId, sessionId);
            return;
          }
          if (response.status === 200) {
            // The signed URL ignored Range and returned the whole body; refuse
            // to buffer it instead of risking MV3 worker memory.
            this.recordAssetFailure(task, state, "range_not_supported");
            await this.abandonAssetUpload(assetRefId, sessionId);
            return;
          }
          if (response.status !== 206 || typeof response.arrayBuffer !== "function") {
            this.recordAssetFailure(task, state, `http_${response.status}`);
            await this.abandonAssetUpload(assetRefId, sessionId);
            return;
          }
          const bytes = await response.arrayBuffer();
          if (bytes.byteLength !== end - start + 1) {
            this.recordAssetFailure(task, state, "chunk_size_mismatch");
            await this.abandonAssetUpload(assetRefId, sessionId);
            return;
          }
          let chunk: AssetChunkResult | null = null;
          try {
            chunk = await uploadChunk.call(this.env, assetRefId, sessionId, index, bytes);
          } catch {
            chunk = null;
          }
          if (chunk === null || !chunk.ok) {
            this.recordAssetFailure(task, state, chunk === null || chunk.error === null
              ? "chunk_upload_failed"
              : chunk.error);
            await this.abandonAssetUpload(assetRefId, sessionId);
            return;
          }
          index = Number.isFinite(chunk.nextIndex) && chunk.nextIndex >= 0
            ? Math.floor(chunk.nextIndex)
            : index + 1;
        }
        let completed: AssetCompleteResult | null = null;
        try {
          completed = await complete.call(this.env, assetRefId, sessionId);
        } catch {
          completed = null;
        }
        if (completed === null || !completed.ok) {
          this.recordAssetFailure(task, state, completed === null || completed.error === null
            ? "upload_complete_failed"
            : completed.error);
          await this.abandonAssetUpload(assetRefId, sessionId);
          return;
        }
        this.recordAssetSuccess(task, state);
      } catch {
        this.recordAssetFailure(task, state, "asset_transfer_failed");
        await this.abandonAssetUpload(assetRefId, sessionId);
      }
    }

    private fetchProvider(
      url: string, init: Parameters<FetchLike>[1], rateLimitEndpoint?: HistoryRequestKind,
    ): ReturnType<FetchLike> {
      const next = this.requestGate.then(async () => {
        const state = await this.load();
        if (state.pausedReason === "rate_limited" && (state.resumeAt ?? Infinity) > this.now()) {
          throw new Error("rate_limited");
        }
        if (state.lastRequestAt !== null) {
          const delay = MIN_REQUEST_INTERVAL_MS - (this.now() - state.lastRequestAt);
          if (delay > 0) {
            if (this.env.sleep) await this.env.sleep(delay);
            else await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
        }
        state.lastRequestAt = this.now();
        const requestInit = init?.signal === undefined
          && typeof AbortSignal !== "undefined"
          && typeof AbortSignal.timeout === "function"
          ? { ...(init ?? {}), signal: AbortSignal.timeout(30_000) }
          : init;
        const request = this.env.fetch(url, requestInit);
        const [response] = await Promise.all([request, this.save()]);
        if (rateLimitEndpoint && response.status === 429) {
          const retry = this.retryAfter(response);
          this.recordRateLimit(state, rateLimitEndpoint, retry.ms, retry.raw);
          await this.save();
        }
        return response;
      });
      this.requestGate = next.then(() => undefined, () => undefined);
      return next;
    }

    private async fetchJson(path: string): Promise<
      | { ok: true; value: unknown }
      | { ok: false; error_code: string; http_status?: number; retry_after_ms?: number; retry_after_raw?: string | null }
    > {
      if (this.auth === null) return { ok: false, error_code: "auth_headers_missing" };
      try {
        const response = await this.fetchProvider(`https://chatgpt.com${path}`, {
          method: "GET",
          headers: { accept: "application/json", ...this.auth.headers },
          redirect: "manual",
        });
        if (response.status >= 300 && response.status < 400) {
          return { ok: false, error_code: "redirect_not_allowed" };
        }
        if (response.status === 429) {
          const retry = this.retryAfter(response);
          return {
            ok: false,
            error_code: "rate_limited",
            http_status: 429,
            retry_after_ms: retry.ms,
            retry_after_raw: retry.raw,
          };
        }
        if (response.status === 401 || response.status === 403) {
          return { ok: false, error_code: "auth_required", http_status: response.status };
        }
        if (response.status !== 200) return { ok: false, error_code: `http_${response.status}`, http_status: response.status };
        const value = await response.json();
        return { ok: true, value };
      } catch {
        return { ok: false, error_code: "history_api_failed" };
      }
    }

    private eventsForConversation(id: string, value: unknown, now: number): Envelope[] {
      if (!isRecord(value)) return [];
      const conversationKey = `chatgpt:${id}`;
      const mapping = isRecord(value.mapping) ? value.mapping : {};
      const current = isNonEmptyString(value.current_node) ? value.current_node : null;
      const rawMessagesArray = Array.isArray(value.messages)
        ? value.messages.filter(isRecord)
        : [];
      const messagesArray = rawMessagesArray.filter((message) => this.visibleMessage(message));
      const byId = new Map<string, Record<string, unknown>>();
      for (const [key, node] of Object.entries(mapping)) {
        if (isRecord(node)) byId.set(isNonEmptyString(node.id) ? node.id : key, node);
      }
      const visibleId = (node: Record<string, unknown>): string | null => {
        const message = node.message;
        return isRecord(message) && isNonEmptyString(message.id) && this.visibleMessage(message)
          ? message.id : null;
      };
      const parentOf = (node: Record<string, unknown>): string | null =>
        isNonEmptyString(node.parent) ? node.parent : null;
      const nearestVisibleParent = (child: Record<string, unknown>): string | null => {
        const seen = new Set<string>();
        let cursor = parentOf(child);
        while (cursor !== null && !seen.has(cursor)) {
          seen.add(cursor);
          const node = byId.get(cursor);
          if (!node || node === child) break;
          const messageId = visibleId(node);
          if (messageId !== null) return messageId;
          cursor = parentOf(node);
        }
        return null;
      };
      let nodes = Array.from(byId.values()).filter((node) => visibleId(node) !== null);
      const fromMessages = nodes.length === 0 && messagesArray.length > 0;
      if (fromMessages) {
        nodes = messagesArray.map((message) => ({ id: message.id, message, parent: null }));
      }

      const visible: string[] = [];
      let unresolvedBranch = false;
      if (fromMessages) {
        for (const message of messagesArray) {
          if (isNonEmptyString(message.id)) visible.push("chatgpt:" + message.id);
        }
      } else {
        let cursor = current;
        const seen = new Set<string>();
        while (cursor !== null && !seen.has(cursor)) {
          seen.add(cursor);
          const node = byId.get(cursor);
          if (!node) break;
          const messageId = visibleId(node);
          if (messageId !== null) visible.push("chatgpt:" + messageId);
          cursor = parentOf(node);
        }
        unresolvedBranch = cursor !== null;
        visible.reverse();
      }
      const messages = nodes
        .map((node) => {
          const message = isRecord(node.message) ? node.message : null;
          return { node, message };
        })
        .filter((entry): entry is { node: Record<string, unknown>; message: Record<string, unknown> } => entry.message !== null)
        .sort((a, b) => {
          const at = typeof a.message.create_time === "number" ? a.message.create_time : 0;
          const bt = typeof b.message.create_time === "number" ? b.message.create_time : 0;
          if (at !== bt) return at - bt;
          return String(a.message.id).localeCompare(String(b.message.id));
        });
      const events: Envelope[] = [];
      const observedAt = isoNow(now);
      events.push(this.envelope(
        "conversation_observed", now, observedAt, conversationKey, null,
        {
          conversation_key: conversationKey,
          stable: true,
          title: typeof value.title === "string" ? value.title.slice(0, 4096) : null,
          aliases: [],
          completeness: PROVIDER_COMPLETENESS,
          visible_message_refs: visible,
          disappeared_message_refs: [],
          warnings: [
            "history_api_source",
            ...(unresolvedBranch ? ["history_api_branch_unresolved"] : []),
            ...(rawMessagesArray.length > messagesArray.length ? ["history_api_ui_hidden_excluded"] : []),
          ],
        },
      ));
      for (let index = 0; index < messages.length; index++) {
        const { node, message } = messages[index];
        const messageId = isNonEmptyString(message.id) ? message.id : null;
        if (messageId === null) continue;
        const messageKey = `chatgpt:${messageId}`;
        const roleRaw = isRecord(message.author) && typeof message.author.role === "string"
          ? message.author.role
          : "unknown";
        const role = roleRaw === "tool"
          ? "assistant"
          : (["user", "assistant", "system"].indexOf(roleRaw) >= 0 ? roleRaw : "unknown");
        const text = this.messageText(message);
        const citationSources = this.citationSources(message.metadata, text.slice(0, 1_000_000));
        const parentMessageId = nearestVisibleParent(node);
        events.push(this.envelope(
          "message_observed", now, observedAt, conversationKey, messageKey,
          {
            message_key: messageKey,
            role,
            text: text.slice(0, 1_000_000),
            content_kind: role === "assistant" ? "markdown" : "text",
            stream_state: "settled",
            parent_key: parentMessageId ? `chatgpt:${parentMessageId}` : null,
            sequence: index + 1,
            completeness: PROVIDER_COMPLETENESS,
            warnings: [
              "history_api_source",
              parentMessageId === null ? "parent_relationship_unknown" : "parent_relationship_from_provider",
              ...(roleRaw === "tool" ? ["history_api_tool_output"] : []),
              ...(roleRaw === "assistant" && isRecord(message.content) && message.content.content_type === "code"
                ? ["history_api_tool_code"] : []),
              ...(text.length > 1_000_000 ? ["history_api_text_truncated"] : []),
            ],
            // Authoritative send/finish times. The provider reports epoch seconds;
            // they are the only source of a message's real timestamp, because a DOM
            // capture can only observe when the page was scraped.
            ...(Object.keys(citationSources).length ? { citation_sources: citationSources } : {}),
            provider_created_at: this.providerTime(message.create_time),
            provider_updated_at: this.providerTime(message.update_time),
          },
        ));
        const attachments = isRecord(message.metadata) && Array.isArray(message.metadata.attachments)
          ? message.metadata.attachments.filter(isRecord)
          : [];
        const files = new Map<string, Record<string, unknown>>();
        let assetIndex = 0;
        for (const attachment of attachments) {
          assetIndex += 1;
          const fileId = isNonEmptyString(attachment.id) ? attachment.id : null;
          if (fileId && files.has(fileId)) continue;
          const attachmentId = fileId ?? String(assetIndex);
          const reference: Record<string, unknown> = {
            asset_key: `chatgpt:${messageId}:attachment:${attachmentId}`,
            message_key: messageKey,
            display_name: typeof attachment.name === "string" ? attachment.name.slice(0, 512) : null,
            mime_hint: typeof attachment.mime_type === "string" ? attachment.mime_type.slice(0, 128) : null,
            byte_size_hint: typeof attachment.size === "number" ? attachment.size : null,
            ...(fileId ? { provider_file_id: fileId } : {}),
            status: "referenced_only",
            origin_kind: "history_api_reference",
            completeness: PROVIDER_COMPLETENESS,
            warnings: ["history_api_reference", "bytes_not_downloaded"],
          };
          if (fileId) files.set(fileId, reference);
          events.push(this.envelope("asset_referenced", now, observedAt, conversationKey, messageKey, reference));
        }
        const content = isRecord(message.content) ? message.content : null;
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        for (let partIndex = 0; partIndex < parts.length; partIndex++) {
          const part = parts[partIndex];
          if (!isRecord(part) || !isNonEmptyString(part.asset_pointer)) continue;
          const fileId = String(part.asset_pointer).replace(/^[a-z][a-z0-9_-]*:\/\//i, "");
          if (!fileId) continue;
          const existing = files.get(fileId);
          if (existing) {
            if (typeof part.mime_type === "string") existing.mime_hint ??= part.mime_type.slice(0, 128);
            if (typeof part.size_bytes === "number") existing.byte_size_hint ??= part.size_bytes;
            continue;
          }
          const reference: Record<string, unknown> = {
            asset_key: `chatgpt:${messageId}:multimodal:${partIndex + 1}`,
            message_key: messageKey,
            display_name: null,
            mime_hint: typeof part.mime_type === "string" ? part.mime_type.slice(0, 128) : null,
            byte_size_hint: typeof part.size_bytes === "number" ? part.size_bytes : null,
            provider_file_id: fileId,
            status: "referenced_only",
            origin_kind: "history_api_reference",
            completeness: PROVIDER_COMPLETENESS,
            warnings: ["history_api_reference", "asset_pointer", "bytes_not_downloaded"],
          };
          files.set(fileId, reference);
          events.push(this.envelope("asset_referenced", now, observedAt, conversationKey, messageKey, reference));
        }
      }
      return events;
    }

    private messageText(message: Record<string, unknown>): string {
      const content = isRecord(message.content) ? message.content : null;
      if (!content) return "";
      const parts = Array.isArray(content.parts) ? content.parts : [];
      const out: string[] = [];
      for (const part of parts) {
        if (typeof part === "string") out.push(part);
        else if (isRecord(part) && typeof part.text === "string") out.push(part.text);
      }
      const joined = out.join("\n").trim();
      if (joined.length > 0) return joined;
      if (typeof content.text !== "string") return "";
      const body = content.text.trim();
      if (body.length === 0) return "";
      const contentType = typeof content.content_type === "string" ? content.content_type : "";
      if (contentType === "code") {
        const rawLang = typeof content.language === "string"
          ? content.language
          : (message.recipient === "python" ? "python" : "");
        const lang = /^[a-zA-Z0-9_+-]{1,32}$/.test(rawLang) ? rawLang : "";
        return "```" + lang + "\n" + body + "\n```";
      }
      if (contentType === "execution_output") {
        return "```text\n" + body + "\n```";
      }
      if (contentType === "tether_quote") {
        const title = typeof content.title === "string" ? content.title.trim() : "";
        const url = typeof content.url === "string" ? content.url.trim() : "";
        const header = title && url ? `> **${title}** (${url})\n` : title ? `> **${title}**\n` : "";
        return header + body.split("\n").map((line) => `> ${line}`).join("\n");
      }
      return body;
    }

    /** Convert the provider's epoch-seconds timestamp into an ISO string. */
    private citationSources(metadata: unknown, text: string): Record<string, { url: string; title: string }> {
      const sources: Record<string, { url: string; title: string }> = {};
      const referenced = new Set<string>();
      for (const [tag] of text.matchAll(/<Cite\b[^<>]*?\/>/gi)) {
        for (const [id] of tag.matchAll(/\bturn\d+(?:view|search)\d+\b/g)) referenced.add(id);
      }
      for (const [pua] of text.matchAll(/\ue200cite(?:\ue202[^\ue201\ue202]+)+\ue201/g)) {
        for (const id of pua.slice(1, -1).split("\ue202").slice(1)) {
          if (id) referenced.add(id);
        }
      }
      if (!referenced.size || !isRecord(metadata)) return sources;
      const addSource = (refId: string, urlRaw: unknown, titleRaw: unknown): boolean => {
        if (!referenced.has(refId) || typeof urlRaw !== "string" || urlRaw.length > 4096
            || /[\s<>\\\x00-\x1f\x7f]/.test(urlRaw)) return false;
        try {
          const parsed = new URL(urlRaw);
          if (!["https:", "http:"].includes(parsed.protocol) || !parsed.hostname
              || parsed.username || parsed.password) return false;
        } catch {
          return false;
        }
        sources[refId] = {
          url: urlRaw,
          title: typeof titleRaw === "string" ? titleRaw.slice(0, 512) : "",
        };
        referenced.delete(refId);
        return true;
      };
      const display = metadata.model_dil_v2;
      const appData = isRecord(display) && display.appData;
      const genui = isRecord(appData) && appData.opGenui;
      const results = isRecord(genui) && genui.componentResults;
      if (isRecord(results)) {
        for (const component of Object.values(results)) {
          const state = isRecord(component) && component.state;
          if (!isRecord(state) || !Array.isArray(state.items)) continue;
          for (const item of state.items) {
            if (!isRecord(item) || typeof item.ref_id !== "string") continue;
            addSource(item.ref_id, item.url, item.title);
            if (!referenced.size || Object.keys(sources).length >= 128) return sources;
          }
        }
      }
      if (Array.isArray(metadata.content_references)) {
        for (const entry of metadata.content_references) {
          if (!isRecord(entry)) continue;
          const items = Array.isArray(entry.items) ? entry.items.filter(isRecord) : [];
          for (const item of items) {
            if (typeof item.ref_id === "string") {
              addSource(item.ref_id, item.url, item.title);
              if (!referenced.size || Object.keys(sources).length >= 128) return sources;
            }
          }
          const matchedText = typeof entry.matched_text === "string" ? entry.matched_text : "";
          if (matchedText) {
            const firstItem = items.find((item) => typeof item.url === "string");
            const fallbackUrl = firstItem?.url ?? entry.url ?? (Array.isArray(entry.safe_urls) ? entry.safe_urls[0] : undefined);
            const fallbackTitle = firstItem?.title ?? entry.title ?? entry.alt;
            for (const id of Array.from(referenced)) {
              if (matchedText.includes(id)) {
                addSource(id, fallbackUrl, fallbackTitle);
                if (!referenced.size || Object.keys(sources).length >= 128) return sources;
              }
            }
          }
        }
      }
      if (Array.isArray(metadata.citations)) {
        for (const entry of metadata.citations) {
          if (!isRecord(entry)) continue;
          const meta = isRecord(entry.metadata) ? entry.metadata : null;
          const extra = meta && isRecord(meta.extra) ? meta.extra : null;
          const candidateId = typeof entry.ref_id === "string"
            ? entry.ref_id
            : (typeof entry.id === "string" ? entry.id : (typeof extra?.cited_message_idx === "string" ? extra.cited_message_idx : ""));
          if (candidateId) {
            addSource(candidateId, meta?.url ?? entry.url, meta?.title ?? entry.title);
            if (!referenced.size || Object.keys(sources).length >= 128) return sources;
          }
        }
      }
      return sources;
    }

    private providerTime(raw: unknown): string | null {
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
      const ms = raw * 1000;
      if (ms > 4_102_444_800_000) return null; // reject implausible far-future values
      return new Date(ms).toISOString();
    }

    private envelope(
      eventType: string,
      observedMs: number,
      observedAt: string,
      conversationRef: string,
      messageRef: string | null,
      payload: Record<string, unknown>,
    ): Envelope {
      return {
        schema_version: SCHEMA_VERSION,
        event_id: ulid(observedMs),
        source: SOURCE_HISTORY_API,
        account_scope: this.accountScope,
        event_type: eventType,
        observed_at: observedAt,
        conversation_ref: conversationRef,
        message_ref: messageRef,
        source_revision: null,
        payload: payload as unknown as EventPayload,
        provenance: {
          page_path: "/history-api",
          capture_method: "api",
          adapter_id: "chatgpt_history_api",
          extractor_version: EXTENSION_VERSION,
          selector_confidence: 1,
          tab_session_id: "history-api",
          page_visible: false,
          observed_client_at: observedAt,
        },
      };
    }
  }
}
