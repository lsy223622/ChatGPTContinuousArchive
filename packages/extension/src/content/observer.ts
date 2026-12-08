// Debounced capture engine. One instance per tab (content script). It owns the
// MutationObserver, the debounce timer and the conversation/extraction state,
// and talks to the background worker only via chrome.runtime.sendMessage.
//
// Invariants:
//  - full scan on start / mutation / route change; debounce coalesces updates;
//  - no polling — the only timers are the debounce/settle timer;
//  - events are only ever sent as {type:"cca.events", events:[...]}; nothing is
//    persisted in the content script (no token, no localhost request here);
//  - when persistence feedback says the outbox is unsafe or full, capture pauses
//    and reports at-risk; it resumes on an explicit config change.
namespace CCA {
  export interface MutationObserverLike {
    observe(target: unknown, options?: Record<string, unknown>): void;
    disconnect(): void;
    takeRecords?(): unknown[];
  }
  export interface MutationObserverCtorLike {
    new (callback: (records: unknown[]) => void): MutationObserverLike;
  }

  export interface CaptureEnv {
    document: DocumentLike;
    location: LocationLike;
    now?: () => number;
    random?: () => number;
    setTimeout: (handler: () => void, timeoutMs: number) => unknown;
    clearTimeout: (handle: unknown) => void;
    MutationObserver?: MutationObserverCtorLike;
    /** Sends a message to the MV3 background worker; resolves with its reply. */
    sendMessage: (message: unknown) => Promise<unknown>;
    /** Only capture_enabled / account_scope may be returned (never a token). */
    getConfig: () => Promise<ContentCaptureConfig | null> | ContentCaptureConfig | null;
    onConfigChanged?: (listener: (config: ContentCaptureConfig) => void) => void;
    isPageVisible?: () => boolean;
    accountScope?: string;
    tabSessionId?: string;
    debounceMs?: number;
    /** Maximum time a pending debounced scan may be delayed by more mutations. */
    maxWaitMs?: number;
    selectorConfidence?: number;
    /** Selected page adapter; content/index passes it so boot can fail honestly. */
    adapter?: PageAdapter;
    /** At-risk/error reporting hook (content/index forwards it to background). */
    onRisk?: (state: CaptureRiskState) => void;
    /** Adapter diagnostics (no message bodies or URLs). */
    onAdapterStatus?: (status: AdapterStatus) => void;
  }

  export interface CaptureRiskState {
    at_risk: boolean;
    paused: boolean;
    error_code: string | null;
    reason: string;
  }

  export interface CaptureEngineStatus {
    running: boolean;
    paused: boolean;
    at_risk: boolean;
    last_error_code: string | null;
    last_sent_at: string | null;
    last_event_count: number;
    conversation_ref: string | null;
    visible_message_refs: string[];
    scan_count: number;
    tab_session_id: string;
    account_scope: string;
    /** Events waiting for a durable background enqueue acknowledgement. */
    pending_events: number;
    pause_reason: string | null;
  }

  interface ChunkDelivery {
    accepted: number;
    pending: Envelope[];
    atRisk: boolean;
    errorCode: string | null;
    fatal: boolean;
  }

  function isMessageResponse(value: unknown): value is Record<string, unknown> {
    return isRecord(value);
  }

  function numericResponse(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  export class CaptureEngine {
    private readonly env: CaptureEnv;
    private readonly debounceMs: number;
    private readonly maxWaitMs: number;
    private readonly tabSessionId: string;
    private accountScope: string;
    private config: ContentCaptureConfig | null;
    private extractor: Extractor;
    private adapter: PageAdapter | null;
    private adapterErrorCount: number;
    private observer: MutationObserverLike | null;
    private debounceHandle: unknown;
    /** Bounds trailing-debounce starvation during continuous streaming. */
    private maxWaitHandle: unknown;
    private started: boolean;
    private paused: boolean;
    private stopped: boolean;
    private atRisk: boolean;
    private lastErrorCode: string | null;
    private lastSentAt: string | null;
    private lastEventCount: number;
    private scanCount: number;
    private activeScan: Promise<number> | null = null;
    private rescanRequested: boolean;
    private conversationRef: string | null;
    /** Exact envelopes already planned but not yet durably enqueued. */
    private pendingEvents: Envelope[];
    private readonly inlineAttempts = new Map<string, number>();
    private readonly savedInlineImages = new Set<string>();
    private inlineDelivery: Promise<void> = Promise.resolve();
    private captureWindowImages: string[] = [];
    private pendingTimer: unknown;
    private pendingAttempts: number;
    private pauseReason: string | null;

    constructor(env: CaptureEnv) {
      if (!env || !env.document) throw new Error("CaptureEngine requires env.document");
      if (typeof env.sendMessage !== "function") throw new Error("CaptureEngine requires env.sendMessage");
      if (typeof env.getConfig !== "function") throw new Error("CaptureEngine requires env.getConfig");
      this.env = env;
      this.debounceMs =
        typeof env.debounceMs === "number" && env.debounceMs >= 0 ? env.debounceMs : LIMITS.debounceMs;
      this.maxWaitMs =
        typeof env.maxWaitMs === "number" && env.maxWaitMs > 0
          ? Math.max(env.maxWaitMs, this.debounceMs)
          : 2000;
      const nowMs = typeof env.now === "function" ? env.now() : Date.now();
      this.tabSessionId =
        env.tabSessionId && env.tabSessionId.length > 0
          ? env.tabSessionId
          : newTabSessionId(nowMs, env.random);
      this.accountScope = env.accountScope ?? DEFAULT_ACCOUNT_SCOPE;
      this.config = null;
      this.adapter =
        env.adapter ??
        selectContentPageAdapter(env.document, env.location, {
          tabSessionId: this.tabSessionId,
          selectorConfidence: env.selectorConfidence,
          pagePath: pagePathFromLocation(env.location),
        });
      this.adapterErrorCount = 0;
      this.extractor = this.createExtractor(this.accountScope);
      this.observer = null;
      this.debounceHandle = null;
      this.maxWaitHandle = null;
      this.started = false;
      this.paused = true;
      this.stopped = false;
      this.atRisk = false;
      this.lastErrorCode = null;
      this.lastSentAt = null;
      this.lastEventCount = 0;
      this.scanCount = 0;
      this.rescanRequested = false;
      this.conversationRef = null;
      this.pendingEvents = [];
      this.pendingTimer = null;
      this.pendingAttempts = 0;
      this.pauseReason = null;
    }

    /** Internal time source (epoch ms). Injectable for deterministic tests. */
    private now(): number {
      return typeof this.env.now === "function" ? this.env.now() : Date.now();
    }

    isRunning(): boolean {
      return this.started && !this.stopped;
    }

    start(): Promise<void> {
      if (this.stopped) return Promise.resolve();
      if (this.started) return Promise.resolve();
      this.started = true;
      if (typeof this.env.onConfigChanged === "function") {
        this.env.onConfigChanged((config) => {
          void this.handleConfigChanged(config);
        });
      }
      return Promise.resolve(this.env.getConfig())
        .then((config) => {
          const projection = this.projectConfig(config);
          this.ensureExtractor(projection.account_scope);
          this.config = projection;
          if (!projection.capture_enabled) {
            this.paused = true;
            this.pauseReason = "capture_disabled";
            return;
          }
          this.paused = false;
          this.pauseReason = null;
          this.connectObserver();
          return this.scanNow("start").then(() => undefined);
        })
        .catch(() => {
          this.paused = true;
          this.pauseReason = "config_read_failed";
          this.reportRisk("config_read_failed", "config_read_failed");
        });
    }

    /** Full scan immediately; used on start, route changes and by tests. */
    scanNow(reason?: string): Promise<number> {
      this.cancelScheduledScan();
      if (!this.started || this.stopped) return Promise.resolve(0);
      if (this.paused) return Promise.resolve(0);
      if (this.activeScan) {
        this.rescanRequested = true;
        return Promise.resolve(0);
      }
      this.activeScan = this.scan(reason ?? "scan")
        .catch(() => {
          this.reportRisk("scan_failed", "scan_failed");
          return 0;
        })
        .then((count) => {
          this.activeScan = null;
          if (this.rescanRequested && !this.paused && !this.stopped) {
            this.rescanRequested = false;
            this.scheduleScan("mutation_during_scan");
          }
          return count;
        });
      return this.activeScan;
    }

    /** Capture the currently mounted turns before the background moves the viewport. */
    async captureWindow(conversationId: string): Promise<Record<string, unknown>> {
      while (this.activeScan) await this.activeScan;
      const expected = "chatgpt:" + conversationId;
      const pageId = /^\/(?:g\/g-[a-z0-9-]+\/)?c\/([a-z0-9_-]+)\/?$/i.exec(pagePathFromLocation(this.env.location))?.[1];
      if (pageId?.toLowerCase() !== conversationId.toLowerCase()) {
        return { ok: false, reason: "thread_changed" };
      }
      if (!this.isRunning()) return { ok: false, reason: this.pauseReason ?? "capture_unavailable" };
      this.captureWindowImages = [];
      await this.scanNow("full_thread");
      if (this.conversationRef !== expected || this.lastErrorCode || this.pendingEvents.length) {
        return { ok: false, reason: this.lastErrorCode ?? "thread_not_ready" };
      }
      return {
        ok: true, messages: this.extractor.getVisibleRefs(), images: this.captureWindowImages,
        saved: this.captureWindowImages.filter((key) => this.savedInlineImages.has(key)),
      };
    }

    /** Route-change hook (SPA pushState/popstate); cheap full scan. */
    requestRouteCheck(): void {
      this.cancelScheduledScan();
      void this.scanNow("route_change");
    }

    async handleConfigChanged(config: ContentCaptureConfig | null): Promise<void> {
      if (this.stopped) return;
      const projection = this.projectConfig(config);
      if (!projection.capture_enabled) {
        this.config = projection;
        this.paused = true;
        this.pauseReason = "capture_disabled";
        this.cancelPendingRetry();
        this.disconnectObserver();
        this.cancelScheduledScan();
        return;
      }
      // Do not silently abandon events that are still waiting for a durable
      // enqueue when the local isolation scope changes.  Try to drain them with
      // the old extractor first; if that fails keep the old state and report.
      if (
        projection.account_scope !== this.accountScope &&
        this.pendingEvents.length > 0
      ) {
        const drained = await this.retryPending();
        if (!drained) {
          this.paused = true;
          this.pauseReason = "scope_change_pending";
          this.reportRisk("scope_change_pending", this.lastErrorCode ?? "enqueue_failed");
          return;
        }
      }
      this.config = projection;
      this.ensureExtractor(projection.account_scope);
      this.lastErrorCode = null;
      const wasPaused = this.paused;
      this.paused = false;
      this.pauseReason = null;
      this.atRisk = false;
      this.pendingAttempts = 0;
      this.cancelPendingRetry();
      this.connectObserver();
      if (wasPaused) {
        await this.scanNow("config_change");
      } else {
        this.scheduleScan("config_change");
      }
    }

    /** Disconnect observers/timers; used on page teardown or in tests. */
    stop(): void {
      this.stopped = true;
      this.started = false;
      this.paused = true;
      this.pauseReason = "stopped";
      this.cancelPendingRetry();
      this.disconnectObserver();
      this.cancelScheduledScan();
    }

    getStatus(): CaptureEngineStatus {
      return {
        running: this.isRunning(),
        paused: this.paused,
        at_risk: this.atRisk,
        last_error_code: this.lastErrorCode,
        last_sent_at: this.lastSentAt,
        last_event_count: this.lastEventCount,
        conversation_ref: this.conversationRef,
        visible_message_refs: this.extractor.getVisibleRefs(),
        scan_count: this.scanCount,
        tab_session_id: this.tabSessionId,
        account_scope: this.config === null ? DEFAULT_ACCOUNT_SCOPE : this.config.account_scope,
        pending_events: this.pendingEvents.length,
        pause_reason: this.pauseReason,
      };
    }

    private projectConfig(config: ContentCaptureConfig | null): ContentCaptureConfig {
      // Projection is explicit: the content script must never observe a token,
      // even if a caller accidentally passes the full background config.
      const candidate: Record<string, unknown> = isRecord(config) ? config : {};
      const accountScope =
        typeof candidate.account_scope === "string" && candidate.account_scope.length > 0
          ? candidate.account_scope
          : this.env.accountScope ?? DEFAULT_ACCOUNT_SCOPE;
      return {
        capture_enabled: candidate.capture_enabled === true,
        account_scope: accountScope,
      };
    }

    private createExtractor(accountScope: string): Extractor {
      return new Extractor({
        accountScope,
        source: this.adapter ? this.adapter.source : SOURCE_SYNTHETIC_DOM,
        tabSessionId: this.tabSessionId,
        now: () => this.now(),
        extractorVersion: EXTENSION_VERSION,
        adapterId: this.adapter ? this.adapter.id : "synthetic_dom_v1",
      });
    }

    /** Rebuild extraction state only when the local isolation scope changed. */
    private ensureExtractor(accountScope: string): void {
      if (this.accountScope === accountScope) return;
      this.accountScope = accountScope;
      this.inlineAttempts.clear();
      this.savedInlineImages.clear();
      this.extractor = this.createExtractor(accountScope);
      this.conversationRef = null;
    }

    private isPageVisible(): boolean {
      if (typeof this.env.isPageVisible === "function") return this.env.isPageVisible();
      const state = this.env.document ? this.env.document.visibilityState : undefined;
      return state !== "hidden";
    }

    private connectObserver(): void {
      if (this.observer !== null) return;
      if (typeof this.env.MutationObserver !== "function") return;
      const target =
        this.env.document.body ??
        this.env.document.documentElement ??
        (this.env.document as unknown as ElementLike);
      try {
        const ctor = this.env.MutationObserver;
        const observer = new ctor(() => {
          this.onMutation();
        });
        observer.observe(target, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: [
            "src", "srcset", "data-loaded",
            "data-stream-state",
            "data-cca-text",
            "data-message-streaming",
            "data-message-id",
            "data-message-author-role",
            "data-turn-key",
            "data-content-search-turn-key",
            "data-chatgpt-selection-message-id",
            "data-chatgpt-selection-conversation-id",
            "data-chatgpt-search-message-ids",
            "data-dil-message-id",
            "data-talvt-turn-state",
            "data-chatgpt-agent-turn-start",
            "data-user-message-bubble",
            "aria-busy",
          ],
        });
        this.observer = observer;
      } catch {
        this.lastErrorCode = "observer_unavailable";
        this.atRisk = true;
        this.reportRisk("observer_unavailable", "observer_unavailable");
      }
    }

    private disconnectObserver(): void {
      if (this.observer === null) return;
      try {
        this.observer.disconnect();
      } catch {
        // Ignore: a disconnected observer is already the goal.
      }
      this.observer = null;
    }

    private onMutation(): void {
      if (!this.started || this.paused || this.stopped) return;
      this.scheduleScan("mutation");
    }

    private scheduleScan(reason: string): void {
      if (!this.started || this.paused || this.stopped) return;
      // Always take a snapshot after maxWaitMs even if mutations keep arriving.
      // This is a bounded-latency floor, not a claim of real-time delivery.
      if (this.maxWaitHandle === null) {
        this.maxWaitHandle = this.env.setTimeout(() => {
          this.maxWaitHandle = null;
          this.cancelDebounce();
          void this.scanNow("max_wait");
        }, this.maxWaitMs);
      }
      this.cancelDebounce();
      this.debounceHandle = this.env.setTimeout(() => {
        this.debounceHandle = null;
        this.cancelMaxWait();
        void this.scanNow(reason);
      }, this.debounceMs);
    }

    private cancelDebounce(): void {
      if (this.debounceHandle === null) return;
      try {
        this.env.clearTimeout(this.debounceHandle);
      } catch {
        // Ignore; a stale timer callback is a no-op via scanNow guards.
      }
      this.debounceHandle = null;
    }

    private cancelMaxWait(): void {
      if (this.maxWaitHandle === null) return;
      try {
        this.env.clearTimeout(this.maxWaitHandle);
      } catch {
        // Ignore timer cleanup races.
      }
      this.maxWaitHandle = null;
    }

    /** Cancel both the trailing debounce and its bounded-latency timer. */
    private cancelScheduledScan(): void {
      this.cancelDebounce();
      this.cancelMaxWait();
    }

    private async scan(reason: string): Promise<number> {
      if (!this.started || this.paused || this.stopped) return 0;
      // Retry exact envelopes first.  No new observation may be planned while a
      // previous one is still unconfirmed; otherwise the extractor state would
      // skip its retry (the F-01 data-loss path).
      if (this.pendingEvents.length > 0) {
        const recovered = await this.retryPending();
        if (!recovered) return 0;
      }
      const selected = selectContentPageAdapter(this.env.document, this.env.location, {
        tabSessionId: this.tabSessionId,
        selectorConfidence: this.env.selectorConfidence,
        pagePath: pagePathFromLocation(this.env.location),
      });
      if (selected === null) {
        this.conversationRef = null;
        return 0;
      }
      if (this.adapter === null || this.adapter.id !== selected.id) {
        this.adapter = selected;
        this.extractor = this.createExtractor(this.accountScope);
        this.conversationRef = null;
      }
      let page: PageSnapshot | null;
      try {
        page = selected.read(this.env.document, this.env.location, {
          tabSessionId: this.tabSessionId,
          selectorConfidence: this.env.selectorConfidence,
          pagePath: pagePathFromLocation(this.env.location),
        });
      } catch {
        this.adapterErrorCount += 1;
        this.lastErrorCode = "adapter_error";
        this.reportAdapterStatus(null);
        return 0;
      }
      if (page === null) {
        this.conversationRef = null;
        return 0;
      }
      if (this.lastErrorCode === "adapter_error" || this.lastErrorCode === "scan_failed") this.lastErrorCode = null;
      const events = this.extractor.observe(page, { pageVisible: this.isPageVisible() });
      this.scanCount += 1;
      this.conversationRef = page.conversation.conversationKey;
      this.reportAdapterStatus(page);
      const sent = events.length ? await this.deliverEvents(events) : 0;
      if (page.conversation.stable && !this.paused && !this.stopped) {
        const images = this.sendInlineImages(page, reason === "full_thread");
        if (reason === "full_thread") await images;
      }
      return sent;
    }

    private sendInlineImages(page: PageSnapshot, full: boolean): Promise<void> {
      const now = this.now();
      const items: Array<{ key: string; url: string }> = [];
      for (const message of page.messages) {
        if (!message.stable) continue;
        for (const asset of message.assets) {
          if (!asset.inlineImageUrl) continue;
          if (full) this.captureWindowImages.push(asset.assetKey);
          if (this.savedInlineImages.has(asset.assetKey) ||
              (this.inlineAttempts.get(asset.assetKey) ?? -Infinity) > now - 60000) continue;
          this.inlineAttempts.set(asset.assetKey, now);
          items.push({key: asset.assetKey, url: asset.inlineImageUrl});
          if (!full && items.length >= 12) break;
        }
        if (!full && items.length >= 12) break;
      }
      for (const [key, time] of this.inlineAttempts) {
        if (time < now - 600000) this.inlineAttempts.delete(key);
      }
      if (items.length) {
        const scope = this.accountScope;
        this.inlineDelivery = this.inlineDelivery.then(async () => {
          if (scope !== this.accountScope || this.paused || this.stopped) return;
          await this.deliverInlineImages(items, scope);
        }).catch(() => undefined);
      }
      return this.inlineDelivery;
    }

    private async deliverInlineImages(items: Array<{ key: string; url: string }>, scope: string): Promise<void> {
      const remote = items.filter((item) => !chatGptImageBlobUrl(item.url));
      const recordSaved = (response: unknown) => {
        if (scope !== this.accountScope || !isRecord(response) || !Array.isArray(response.saved)) return;
        for (const key of response.saved) {
          if (typeof key === "string") this.savedInlineImages.add(key);
        }
      };
      for (let offset = 0; offset < remote.length; offset += 12) {
        if (this.paused || this.stopped || scope !== this.accountScope) return;
        recordSaved(await this.env.sendMessage({type: "cca.inline_images", scope, items: remote.slice(offset, offset + 12)}));
      }
      for (const item of items) {
        if (this.paused || this.stopped || scope !== this.accountScope) return;
        if (!chatGptImageBlobUrl(item.url)) continue;
        try {
          const response = await fetch(item.url, {signal: AbortSignal.timeout(15000)});
          if (!response.ok) continue;
          const blob = await response.blob();
          if (!INLINE_IMAGE_MIME.test(blob.type) || blob.size === 0 || blob.size > INLINE_IMAGE_MAX_BYTES) continue;
          const encoded = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
          if (this.paused || this.stopped || scope !== this.accountScope) return;
          recordSaved(await this.env.sendMessage({
            type: "cca.inline_images", scope, items: [{key: item.key, mime: blob.type, encoded}],
          }));
        } catch {
          // A revoked blob or disconnected worker may become available on the next scan.
        }
      }
    }

    /**
     * Send envelopes and commit extractor state only for those the background
     * confirmed as durable (queued/duplicate/quarantined).  Failed events stay
     * pending with their original event ids and are retried later.
     */
    private async deliverEvents(events: Envelope[]): Promise<number> {
      let acceptedTotal = 0;
      let atRisk = false;
      let lastError: string | null = null;
      const limit = LIMITS.maxContentEventsPerMessage;
      for (let offset = 0; offset < events.length; offset += limit) {
        if (this.paused || this.stopped) {
          const remaining = events.slice(offset);
          this.pendingEvents.push(...remaining);
          break;
        }
        const chunk = events.slice(offset, offset + limit);
          const delivery = await this.deliverChunk(chunk);
        acceptedTotal += delivery.accepted;
        if (delivery.pending.length > 0) {
          this.pendingEvents.push(...delivery.pending);
        }
        if (delivery.errorCode !== null) lastError = delivery.errorCode;
        if (delivery.atRisk) atRisk = true;
        if (delivery.fatal) {
          this.pendingEvents.push(...events.slice(offset + chunk.length));
          break;
        }
        if (delivery.atRisk) {
          // Stop planning more work once the outbox is under pressure; the
          // accepted chunk is already checkpointed and the rest stays pending.
          this.pendingEvents.push(...events.slice(offset + chunk.length));
          break;
        }
      }
      if (acceptedTotal > 0) {
        this.lastSentAt = isoNow(this.now());
        this.lastEventCount += acceptedTotal;
      }
      if (this.pendingEvents.length > 0) {
        const code = lastError ?? "enqueue_unacknowledged";
        this.lastErrorCode = code;
        this.paused = true;
        this.pauseReason = "enqueue_failed";
        this.atRisk = true;
        this.disconnectObserver();
        this.cancelScheduledScan();
        this.reportRisk("enqueue_failed", code);
        this.schedulePendingRetry();
      } else if (atRisk) {
        this.atRisk = true;
        this.lastErrorCode = "capture_at_risk";
        this.pauseReason = "capture_at_risk";
        this.reportRisk("outbox_at_risk", "capture_at_risk");
      }
      return acceptedTotal;
    }

    private async deliverChunk(chunk: Envelope[]): Promise<ChunkDelivery> {
      let response: unknown;
      try {
        response = await this.env.sendMessage({ type: "cca.events", events: chunk });
      } catch {
        return {
          accepted: 0,
          pending: chunk,
          atRisk: false,
          errorCode: "send_failed",
          fatal: true,
        };
      }
      if (!isMessageResponse(response)) {
        return {
          accepted: 0,
          pending: chunk,
          atRisk: false,
          errorCode: "enqueue_unacknowledged",
          fatal: true,
        };
      }
      const atRisk = response.capture_at_risk === true;
      const responseError =
        typeof response.error_code === "string" && response.error_code.length > 0
          ? response.error_code
          : null;
      if (response.ok !== true) {
        return {
          accepted: 0,
          pending: chunk,
          atRisk,
          errorCode: responseError ?? "enqueue_failed",
          fatal: true,
        };
      }
      const accepted: Record<string, boolean> = {};
      const pending: Envelope[] = [];
      let errorCode: string | null = responseError;
      let quarantined = false;
      if (Array.isArray(response.results)) {
        const resultsById = new Map<string, Record<string, unknown>>();
        for (const rawResult of response.results) {
          if (!isRecord(rawResult) || typeof rawResult.event_id !== "string") continue;
          if (!resultsById.has(rawResult.event_id)) resultsById.set(rawResult.event_id, rawResult);
        }
        for (const event of chunk) {
          const result = resultsById.get(event.event_id);
          if (!result) {
            pending.push(event);
            errorCode = errorCode ?? "missing_result";
            continue;
          }
          const status = typeof result.status === "string" ? result.status : "";
          if (status === "queued" || status === "duplicate" || status === "quarantined") {
            accepted[event.event_id] = true;
            if (status === "quarantined") {
              quarantined = true;
              if (errorCode === null && typeof result.error_code === "string") {
                errorCode = result.error_code;
              }
            }
            continue;
          }
          pending.push(event);
          if (errorCode === null && typeof result.error_code === "string") {
            errorCode = result.error_code;
          }
        }
      } else {
        // Backward-compatible acknowledgement (older tests / local stubs):
        // counts must account for the whole chunk before anything is committed.
        const accounted =
          numericResponse(response.queued) +
          numericResponse(response.duplicates) +
          numericResponse(response.rejected);
        if (accounted === chunk.length) {
          for (const event of chunk) accepted[event.event_id] = true;
        } else {
          pending.push(...chunk);
          errorCode = errorCode ?? "enqueue_unacknowledged";
        }
      }
      this.extractor.applyAccepted(chunk, accepted);
      if (quarantined && errorCode === null) errorCode = "events_quarantined";
      return {
        accepted: chunk.length - pending.length,
        pending,
        atRisk,
        errorCode,
        fatal: false,
      };
    }

    private async retryPending(): Promise<boolean> {
      if (this.pendingEvents.length === 0) return true;
      if (!this.config || !this.config.capture_enabled) return false;
      const pending = this.pendingEvents;
      this.pendingEvents = [];
      // The engine is normally paused while pending; allow this one delivery to
      // run, then re-apply the pause if any event is still unconfirmed.
      this.paused = false;
      this.pauseReason = null;
      await this.deliverEvents(pending);
      if (this.pendingEvents.length > 0) {
        this.paused = true;
        return false;
      }
      // A quarantined/at-risk acknowledgement must keep capture paused; the
      // events themselves are durable, so no retry timer is needed.
      if (this.pauseReason === "capture_at_risk" || this.pauseReason === "outbox_at_risk") return true;
      this.cancelPendingRetry();
      this.pendingAttempts = 0;
      const wasAtRisk = this.atRisk;
      this.paused = false;
      this.pauseReason = null;
      this.atRisk = false;
      this.lastErrorCode = null;
      this.connectObserver();
      if (wasAtRisk) this.reportRiskCleared();
      return true;
    }

    private schedulePendingRetry(): void {
      if (this.stopped || this.pendingTimer !== null || this.pendingEvents.length === 0) return;
      if (!this.config || !this.config.capture_enabled) return;
      this.pendingAttempts += 1;
      const exponent = Math.min(this.pendingAttempts - 1, 4);
      const delay = Math.min(2000 * Math.pow(2, exponent), 30_000);
      this.pendingTimer = this.env.setTimeout(() => {
        this.pendingTimer = null;
        if (this.stopped || !this.config || !this.config.capture_enabled) return;
        void this.retryPending().then((recovered) => {
          if (recovered) {
            void this.scanNow("pending_recovered");
          } else {
            this.schedulePendingRetry();
          }
        });
      }, delay);
    }

    private cancelPendingRetry(): void {
      if (this.pendingTimer === null) return;
      try {
        this.env.clearTimeout(this.pendingTimer);
      } catch {
        // Ignore timer cleanup races.
      }
      this.pendingTimer = null;
    }

    /** Emit content-free adapter diagnostics; never include body/URL data. */
    private reportAdapterStatus(page: PageSnapshot | null): void {
      if (typeof this.env.onAdapterStatus !== "function") return;
      const adapter = this.adapter;
      const provisional =
        page && typeof page.provisionalCount === "number"
          ? page.provisionalCount
          : page
            ? page.messages.filter((message) => !message.stable).length
            : 0;
      const identity = this.extractor.getIdentityDiagnostics();
      try {
        this.env.onAdapterStatus({
          id: adapter ? adapter.id : "unknown",
          version: adapter ? adapter.version : "unknown",
          state: page ? page.adapterState ?? "supported" : "adapter_error",
          recognized_page: page !== null,
          message_count: page ? page.messages.length : 0,
          unsupported_count: page && typeof page.unsupportedCount === "number" ? page.unsupportedCount : 0,
          provisional_count: provisional,
          last_observation_at: isoNow(this.now()),
          error_count: this.adapterErrorCount,
          last_error_code: this.lastErrorCode,
          completeness: COMPLETENESS_VISIBLE,
          identity_state: identity.state,
          identity_alias_emitted: identity.alias_emitted,
          identity_alias_rejected: identity.alias_rejected,
          identity_unresolved_scans: identity.unresolved_scans,
        });
      } catch {
        // Diagnostics are best effort and must never break capture.
      }
    }

    /** Tell the background that the page-memory pending risk is gone. */
    private reportRiskCleared(): void {
      if (typeof this.env.onRisk === "function") {
        try {
          this.env.onRisk({ at_risk: false, paused: false, error_code: null, reason: "recovered" });
        } catch {
          // Reporting must never throw into page code.
        }
      }
      try {
        void Promise.resolve(
          this.env.sendMessage({
            type: "cca.capture.risk",
            at_risk: false,
            paused: false,
            reason: "recovered",
            error_code: null,
            pending_events: 0,
          }),
        ).catch(() => undefined);
      } catch {
        // Best effort only.
      }
    }

    /** Pause capture and report at-risk through the injected hook (best effort). */
    private reportRisk(reason: string, errorCode: string | null): void {
      this.paused = true;
      this.pauseReason = reason;
      this.atRisk = true;
      this.lastErrorCode = errorCode;
      this.disconnectObserver();
      this.cancelScheduledScan();
      const state: CaptureRiskState = {
        at_risk: true,
        paused: true,
        error_code: errorCode,
        reason,
      };
      if (typeof this.env.onRisk === "function") {
        try {
          this.env.onRisk(state);
        } catch {
          // Reporting must never throw into page code.
        }
      }
      // Best effort: tell the background so it can expose the at-risk state.
      try {
        void Promise.resolve(
          this.env.sendMessage({
            type: "cca.capture.risk",
            at_risk: true,
            paused: true,
            reason,
            error_code: errorCode,
            pending_events: this.pendingEvents.length,
          }),
        ).catch(() => undefined);
      } catch {
        // Ignore: the message channel itself may be unavailable.
      }
    }
  }

  export function createCaptureEngine(env: CaptureEnv): CaptureEngine {
    return new CaptureEngine(env);
  }
}
