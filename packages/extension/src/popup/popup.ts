// Popup status/control surface. Renders only whitelisted status fields with
// textContent (never innerHTML) and never displays the bearer token.
//
// HTML must stay MV3-safe: popup.html loads this file as an external script and
// contains no inline script/handlers.
namespace CCA {
  export interface PopupElementLike {
    removeAttribute?(name: string): void;
    textContent: string | null;
    value?: string;
    checked?: boolean;
    disabled?: boolean;
    hidden?: boolean;
    href?: string;
    download?: string;
    addEventListener?(type: string, listener: (event?: unknown) => void): void;
    setAttribute?(name: string, value: string): void;
    appendChild?(child: PopupElementLike): void;
    replaceChildren?(...children: PopupElementLike[]): void;
    click?(): void;
  }

  export interface PopupDocumentLike {
    getElementById(id: string): PopupElementLike | null;
    createElement?(tagName: string): PopupElementLike;
    addEventListener?(type: string, listener: () => void): void;
    readyState?: string;
  }

  export interface PopupEnv {
    document: PopupDocumentLike;
    chrome: ChromeLike;
  }

  /** Minimal chrome.tabs.query shape needed to read the active tab URL. */
  interface PopupTabInfo {
    id?: number;
    url?: string;
  }

  interface PopupTabsQueryLike {
    query(queryInfo: Record<string, unknown>): Promise<PopupTabInfo[]> | PopupTabInfo[];
  }

  /** Conversation ids are UUIDs in both /c/<id> and /g/g-p-<project>/c/<id>. */
  const CONVERSATION_URL_RE =
    /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  const SYNC_HINT_UNAVAILABLE = "History sync unavailable.";

  /** Privacy-safe diagnostic report built only from the popup status projection. */
  export function buildDiagnosticReport(status: PopupStatus): Record<string, unknown> {
    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      notice:
        "Local compatibility diagnostic. Chat text, message bodies, tokens, cookies and full URLs are intentionally omitted.",
      extension: {
        paired: status.paired === true,
        account_scope: status.account_scope,
        capture_enabled: status.capture_enabled === true,
      },
      queue: {
        pending: status.pending,
        pending_bytes: status.pending_bytes,
        rejected: status.rejected,
        rejected_bytes: status.rejected_bytes,
        content_pending_events: status.content_pending_events ?? 0,
        needs_attention: status.needs_attention === true,
        risk_reasons: status.risk_reasons ?? [],
        security_state: status.security_state ?? "ok",
        security_error_code: status.security_error_code ?? null,
      },
      health: {
        auth_state: status.auth_state,
        paused: status.paused === true,
        last_durable_at: status.last_durable_at,
        last_flush_at: status.last_flush_at,
        last_error_code: status.last_error_code,
      },
      adapter: status.adapter ?? null,
    };
  }

  interface HistoryFailedItem {
    id: string;
    title: string | null;
    lastError: string | null;
    attempts: number;
    updateTime: string | null;
  }

  interface HistoryQueuedItem {
    id: string;
    title: string | null;
  }

  interface HistoryAssetIssue {
    displayName: string | null;
    status: string | null;
    lastError: string | null;
    attempts: number;
  }

  interface HistoryStatusView {
    enabled: boolean;
    phase: string;
    pausedReason: string | null;
    discovered: number;
    queued: number;
    pagesQueued: number;
    pagesPartial: number;
    done: number;
    assetsQueued: number;
    assetsDone: number;
    failedItems: HistoryFailedItem[];
    assetIssues: HistoryAssetIssue[];
    queuedItems: HistoryQueuedItem[];
    lastSuccessAt: string | null;
    lastError: string | null;
    nextCheckAt: string | null;
    nextRetryAt: string | null;
    captureRetryAt: string | null;
    nextDiscoveryAt: string | null;
    rateLimitedUntil: string | null;
    resumeAt: string | null;
    sessionCaptures: number;
    sessionLimit: number | null;
    usedToday: number;
    fullScanActive: boolean;
    consecutive429: number;
    total429: number;
    last429At: string | null;
    last429Endpoint: string | null;
    lastRetryAfter: string | null;
    fullCapture: Record<string, unknown> | null;
    currentTask: Record<string, unknown> | null;
  }

  function numberField(record: Record<string, unknown>, key: string): number {
    const value = record[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  function stringField(record: Record<string, unknown>, key: string): string | null {
    const value = record[key];
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  /** Read an array field under either the camelCase or snake_case wire name. */
  function arrayField(
    record: Record<string, unknown>,
    camelCase: string,
    snakeCase: string,
  ): unknown[] {
    const value = record[camelCase] ?? record[snakeCase];
    return Array.isArray(value) ? value : [];
  }

  function failedItems(value: Record<string, unknown>): HistoryFailedItem[] {
    const items: HistoryFailedItem[] = [];
    for (const entry of arrayField(value, "failedItems", "failed_items")) {
      if (!isRecord(entry)) continue;
      const id = stringField(entry, "id");
      if (id === null) continue;
      items.push({
        id,
        title: stringField(entry, "title"),
        lastError: stringField(entry, "lastError") ?? stringField(entry, "last_error"),
        attempts: numberField(entry, "attempts"),
        updateTime: stringField(entry, "updateTime") ?? stringField(entry, "update_time"),
      });
    }
    return items;
  }

  function assetIssues(value: Record<string, unknown>): HistoryAssetIssue[] {
    const assets: HistoryAssetIssue[] = [];
    for (const entry of Array.isArray(value.assetIssues) ? value.assetIssues : []) {
      if (!isRecord(entry)) continue;
      assets.push({
        displayName: stringField(entry, "displayName"),
        status: stringField(entry, "status"),
        lastError: stringField(entry, "lastError"),
        attempts: numberField(entry, "attempts"),
      });
    }
    return assets;
  }

  function queuedItems(value: Record<string, unknown>): HistoryQueuedItem[] {
    const items: HistoryQueuedItem[] = [];
    for (const entry of arrayField(value, "queuedItems", "queued_items")) {
      if (!isRecord(entry)) continue;
      const id = stringField(entry, "id");
      if (id === null) continue;
      items.push({ id, title: stringField(entry, "title") });
    }
    return items;
  }

  function formatRelativeTime(iso: string | null, now = Date.now()): string {
    if (iso === null) return "never";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "unknown";
    const delta = Math.max(0, now - ms);
    if (delta < 60_000) return "just now";
    if (delta < 60 * 60_000) return `${Math.floor(delta / 60_000)} min ago`;
    if (delta < 24 * 60 * 60_000) return `${Math.floor(delta / (60 * 60_000))} h ago`;
    const date = new Date(ms);
    const yesterday = new Date(now - 24 * 60 * 60_000);
    if (date.toDateString() === yesterday.toDateString()) {
      return `yesterday ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    }
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function formatFutureTime(iso: string | null, now = Date.now()): string | null {
    if (iso === null) return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    const delta = ms - now;
    if (delta <= 0) return "soon";
    if (delta < 60_000) return "in under a minute";
    if (delta < 60 * 60_000) return `in ${Math.ceil(delta / 60_000)} min`;
    if (delta < 24 * 60 * 60_000) return `in ${Math.ceil(delta / (60 * 60_000))} h`;
    return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
  }


  const captureErrors: Record<string, string> = {
    history_pending: "Conversation history or attachments still need syncing.",
    media_message_missing: "Some messages with images were skipped. Keep the scan window visible and retry.",
    media_incomplete: "Some images did not load or could not be saved.",
    attachments_incomplete: "Some attachments are waiting or failed.",
    top_unverified: "The first message could not be verified.",
    bottom_unverified: "The last message could not be verified.",
    delivery_pending: "Events are still waiting for archive confirmation.",
    delivery_rejected: "Some events need attention in the delivery queue.",
    capture_interrupted: "The browser interrupted the capture.",
    capture_connection_lost: "Lost the connection to the conversation tab. Refresh that tab and retry.",
    thread_changed: "The conversation tab changed during capture.",
    thread_not_ready: "The conversation did not finish loading.",
    top_not_reached: "Could not verify the first message before the scroll timed out.",
    scroll_stalled: "The conversation stopped responding to scrolling.",
    scroll_limit: "The conversation exceeded the scroll limit.",
  };

  function errorText(code: string): string {
    if (Object.hasOwn(captureErrors, code)) return captureErrors[code];
    switch (code) {
      case "invalid_server_url":
        return "Archive URL must be http://127.0.0.1[:port].";
      case "invalid_pairing_code":
        return "Pairing code not accepted. Check the code shown by `cca pair`.";
      case "pairing_code_used":
        return "This pairing code was already used. Rotate it with `cca pair --rotate`.";
      case "too_many_attempts":
        return "Too many pairing attempts. Wait a moment and try again.";
      case "pairing_network_error":
        return "Could not reach the local archive service.";
      case "pairing_timeout":
        return "The local archive service did not answer in time.";
      case "storage_write_failed":
        return "Browser storage write failed. Capture is paused to avoid losing events.";
      case "outbox_full":
        return "The outbox is full; new events are being rejected until it drains.";
      case "capture_at_risk":
        return "Capture paused: the outbox is at its size limit.";
      case "unpaired":
        return "Not paired with a local archive yet.";
      case "action_required":
        return "The archive rejected the token (401/403). Re-pair to continue; pending events are kept.";
      case "background_unavailable":
        return "Background worker is unavailable.";
      case "storage_isolation_unavailable":
        return "Security blocked: this browser cannot restrict storage.local to trusted extension contexts. Pairing and sending are disabled; retry after updating/reloading.";
      case "storage_isolation_sanitize_failed":
        return "Security blocked: storage isolation failed and the stored token could not be removed. Remove the extension's storage before continuing.";
      case "security_blocked":
        return "Security blocked: credential isolation is unavailable.";
      case "adapter_error":
        return "The page adapter reported an error for this page.";
      case "unsupported_ui":
        return "Some visible UI components are not supported by the page adapter.";
      case "invalid_request":
        return "The archive rejected the request as invalid.";
      default:
        return code;
    }
  }

  export class Popup {
    private readonly env: PopupEnv;
    private initialized: boolean;
    /** Error from the last user action, kept visible across status refreshes. */
    private actionErrorCode: string | null;
    private actionErrorDetail: string | undefined;
    private historyStatus: HistoryStatusView | null;
    private historyAttempted: boolean;
    /** Conversation id parsed from the active tab URL, null when not a chat page. */
    /** Last text rendered into #history-sync-result (used to clear stale hints). */
    private baseStatus: PopupStatus | null;
    private advancedOpen: boolean;
    private autoOpenedAdvanced: boolean;
    /** Whether the merged "Manual" dropdown is showing its actions. */
    private manualMenuOpen: boolean;
    private refreshInFlight: Promise<void> | null;

    constructor(env: PopupEnv) {
      this.env = env;
      this.initialized = false;
      this.actionErrorCode = null;
      this.actionErrorDetail = undefined;
      this.historyStatus = null;
      this.historyAttempted = false;
      this.baseStatus = null;
      this.advancedOpen = false;
      this.autoOpenedAdvanced = false;
      this.manualMenuOpen = false;
      this.refreshInFlight = null;
    }

    init(): void {
      if (this.initialized) return;
      this.initialized = true;
      const form = this.el("pairing-form");
      if (form && typeof form.addEventListener === "function") {
        form.addEventListener("submit", (event?: unknown) => {
          const handler = event as { preventDefault?: () => void } | undefined;
          if (handler && typeof handler.preventDefault === "function") handler.preventDefault();
          void this.pair();
        });
      }
      const toggle = this.el("capture-toggle");
      if (toggle && typeof toggle.addEventListener === "function") {
        toggle.addEventListener("change", () => {
          void this.setCapture(toggle.checked === true);
        });
      }
      const flushButton = this.el("flush-button");
      if (flushButton && typeof flushButton.addEventListener === "function") {
        flushButton.addEventListener("click", () => {
          void this.flush();
        });
      }
      const securityRetry = this.el("security-retry");
      if (securityRetry && typeof securityRetry.addEventListener === "function") {
        securityRetry.addEventListener("click", () => {
          void this.retrySecurity();
        });
      }
      const exportDiagnostics = this.el("export-diagnostics");
      if (exportDiagnostics && typeof exportDiagnostics.addEventListener === "function") {
        exportDiagnostics.addEventListener("click", () => {
          void this.exportDiagnostics();
        });
      }
      for (const id of ["settings-toggle"]) {
        const button = this.el(id);
        if (button && typeof button.addEventListener === "function") {
          button.addEventListener("click", () => this.showAdvanced(true));
        }
      }
      const settingsClose = this.el("settings-close");
      if (settingsClose && typeof settingsClose.addEventListener === "function") {
        settingsClose.addEventListener("click", () => this.showAdvanced(false));
      }
      const historyAction = this.el("history-action");
      if (historyAction && typeof historyAction.addEventListener === "function") {
        historyAction.addEventListener("click", () => {
          void this.toggleHistory();
        });
      }
      const manual = this.el("history-manual");
      if (manual && typeof manual.addEventListener === "function") {
        manual.addEventListener("click", () => {
          this.setManualMenuOpen(!this.manualMenuOpen);
        });
      }
      const fullCapture = this.el("history-full-capture");
      if (fullCapture && typeof fullCapture.addEventListener === "function") {
        fullCapture.addEventListener("click", () => {
          this.setManualMenuOpen(false);
          void this.captureFullThread();
        });
      }
      this.el("activity-stop")?.addEventListener?.("click", () => {
        const stop = this.el("activity-stop");
        if (stop) stop.disabled = true;
        void this.send({ type: "cca.history.full_capture.stop" }).then(() => this.refreshHistory());
      });
      const documentObject = this.env.document as unknown as {
        addEventListener?: (type: string, listener: (event: unknown) => void) => void;
      };
      if (documentObject && typeof documentObject.addEventListener === "function") {
        documentObject.addEventListener("click", (event: unknown) => {
          if (!this.manualMenuOpen) return;
          const id = (event as { target?: { id?: string } } | undefined)?.target?.id;
          if (
            id === "history-manual"
            || id === "history-full-scan"
            || id === "history-full-capture"
          ) {
            return;
          }
          this.setManualMenuOpen(false);
        });
        documentObject.addEventListener("keydown", (event: unknown) => {
          if ((event as { key?: string } | undefined)?.key === "Escape") {
            this.setManualMenuOpen(false);
          }
        });
      }
      for (const [id, action] of [
        ["export-rejected", () => this.exportRejected()],
        ["retry-rejected", () => this.retryRejected()],
        ["clear-rejected", () => this.clearRejected()],
        ["history-start", () => this.setHistory(true)],
        ["history-stop", () => this.setHistory(false)],
      ] as const) {
        const button = this.el(id);
        if (button && typeof button.addEventListener === "function") {
          button.addEventListener("click", () => {
            void action();
          });
        }
      }
      const fullScan = this.el("history-full-scan");
      if (fullScan && typeof fullScan.addEventListener === "function") {
        fullScan.addEventListener("click", () => {
          this.setManualMenuOpen(false);
          void this.fullScan();
        });
      }
      this.setManualMenuOpen(false);
      void this.refresh();
    }

    private setManualMenuOpen(open: boolean): void {
      this.manualMenuOpen = open;
      const button = this.el("history-manual");
      if (button && typeof button.setAttribute === "function") {
        button.setAttribute("aria-expanded", open ? "true" : "false");
      }
      this.setHidden("history-manual-menu", !open);
    }

    private el(id: string): PopupElementLike | null {
      try {
        return this.env.document.getElementById(id);
      } catch {
        return null;
      }
    }

    private setText(id: string, text: string): void {
      const element = this.el(id);
      if (element && element.textContent !== text) element.textContent = text;
    }

    private setHidden(id: string, hidden: boolean): void {
      const element = this.el(id);
      if (element) element.hidden = hidden;
    }

    private showAdvanced(open: boolean): void {
      this.advancedOpen = open;
      this.setHidden("home-panel", open);
      this.setHidden("advanced-panel", !open);
      if (!open) this.autoOpenedAdvanced = false;
    }

    async toggleHistory(): Promise<void> {
      if (this.historyStatus === null) return;
      const enabled = this.historyStatus.enabled;
      const button = this.el("history-action");
      if (button) {
        button.disabled = true;
        button.textContent = "Working…";
      }
      try {
        await this.setHistory(!enabled);
      } finally {
        if (button) button.disabled = false;
      }
    }

    private async send(message: Record<string, unknown>): Promise<Record<string, unknown> | null> {
      try {
        const response = await Promise.resolve(this.env.chrome.runtime.sendMessage(message));
        return isRecord(response) ? response : null;
      } catch {
        this.showError("background_unavailable");
        return null;
      }
    }

    showError(code: string | null, detail?: string): void {
      for (const id of ["error-area", "advanced-error"]) {
        if (code === null) {
          this.setHidden(id, true);
          this.setText(id, "");
        } else {
          const text = detail ? `${errorText(code)} (${code}; ${detail})` : `${errorText(code)} (${code})`;
          this.setText(id, text);
          this.setHidden(id, false);
        }
      }
    }

    private setActionError(code: string, detail?: string): void {
      this.actionErrorCode = code;
      this.actionErrorDetail = detail;
      this.showError(code, detail);
    }

    private clearActionError(): void {
      this.actionErrorCode = null;
      this.actionErrorDetail = undefined;
    }

    render(status: PopupStatus): void {
      this.baseStatus = status;
      const paired = status.paired === true;
      const capture = status.capture_enabled === true;
      const blocked = status.security_state === "blocked";
      const adapter = status.adapter;
      const quarantineAttention = status.rejected > 0 && status.needs_attention === true;
      const risk =
        status.needs_attention === true ||
        status.capture_at_risk === true ||
        quarantineAttention;
      let line: string;
      if (blocked) line = "Security blocked: storage isolation is unavailable; pairing and sending are disabled.";
      else if (!paired) line = "Not paired. Start the local archive service and pair with its one-time code.";
      else if (quarantineAttention) {
        line = `Paired — ${status.rejected} rejected event(s) are quarantined and NOT archived.`;
      } else if (risk) line = "Paired — capture paused because the outbox is at risk.";
      else if (!capture) line = "Paired — capture is off.";
      else if (adapter && adapter.recognized_page) {
        line = `Paired — capturing visible page (${adapter.state}, ${adapter.message_count} message(s)).`;
      } else line = "Paired — capturing the visible page.";
      this.setText("status-line", line);

      this.setText("metric-pending", String(status.pending));
      this.setText("metric-pending-bytes", formatBytes(status.pending_bytes));
      this.setText("metric-rejected", String(status.rejected));
      this.setText("metric-rejected-bytes", formatBytes(status.rejected_bytes ?? 0));
      this.setText("metric-content-pending", String(status.content_pending_events ?? 0));
      this.setText("adapter-state", adapter ? `${adapter.id} ${adapter.version} / ${adapter.state}` : "not reporting");
      this.setText("adapter-messages", adapter ? String(adapter.message_count) : "0");
      this.setText("adapter-unsupported", adapter ? String(adapter.unsupported_count) : "0");
      this.setText("adapter-provisional", adapter ? String(adapter.provisional_count) : "0");
      this.setText("adapter-last-observation", adapter?.last_observation_at ?? "never");
      for (const id of ["export-rejected", "retry-rejected", "clear-rejected"]) {
        const button = this.el(id);
        if (button) button.disabled = status.rejected === 0;
      }
      const securityButton = this.el("security-retry");
      if (securityButton) securityButton.hidden = !blocked;
      this.setText("auth-state", status.auth_state);
      this.setText("last-durable", status.last_durable_at ?? "never");
      this.setText("last-flush", status.last_flush_at ?? "never");
      const usagePercent = Math.round(Math.max(0, Math.min(1, status.queue_used_ratio)) * 100);
      this.setText("queue-usage", `${usagePercent}% of ${status.queue_limit} events`);

      const toggle = this.el("capture-toggle");
      if (toggle) toggle.checked = capture;
      const urlInput = this.el("server-url");
      if (urlInput && typeof urlInput.value === "string" && urlInput.value.length === 0) {
        urlInput.value = status.server_url;
      }

      if (blocked) {
        this.setText(
          "risk-banner",
          "Security blocked: storage isolation unavailable.",
        );
        this.setHidden("risk-banner", false);
      } else if (quarantineAttention) {
        this.setText(
          "risk-banner",
          `${status.rejected} event(s) not archived; see Details.`,
        );
        this.setHidden("risk-banner", false);
      } else if (risk) {
        this.setText(
          "risk-banner",
          "Capture at risk: local queue is filling.",
        );
        this.setHidden("risk-banner", false);
      } else {
        this.setHidden("risk-banner", true);
        this.setText("risk-banner", "");
      }
      if (status.last_error_code) {
        this.showError(status.last_error_code);
      } else if (this.actionErrorCode !== null) {
        this.showError(this.actionErrorCode, this.actionErrorDetail);
      } else {
        this.showError(null);
      }
      this.renderHome();
    }

    private renderHome(): void {
      const status = this.baseStatus;
      if (status === null) return;
      const history = this.historyStatus;
      const blocked = status.security_state === "blocked";
      const paired = status.paired === true;
      const quarantine = status.rejected > 0;
      const authRequired =
        status.auth_state === "action_required"
        || history?.pausedReason === "auth_required"
        || history?.lastError === "auth_required";
      const rateLimited = history?.pausedReason === "rate_limited";
      const historyPaused = history !== null && !history.enabled;
      const waiting = history ? history.queued + history.pagesQueued : 0;
      const historyBusy = waiting > 0 || history?.fullScanActive === true;

      let tone = "ok";
      let title = "Paired";
      let detail = "No pending events.";
      if (blocked) {
        tone = "danger";
        title = "Security blocked";
        detail = "Storage isolation unavailable.";
      } else if (!paired) {
        tone = "warn";
        title = "Not paired";
        detail = "Pair in Settings.";
      } else if (quarantine) {
        tone = "warn";
        title = "Events not archived";
        detail = `${status.rejected} quarantined.`;
      } else if (authRequired) {
        tone = "danger";
        title = "ChatGPT sign-in needed";
        detail = "Reload a ChatGPT tab.";
      } else if (rateLimited) {
        tone = "warn";
        title = "Rate limited";
        detail = history?.rateLimitedUntil
          ? `Resumes ${formatFutureTime(history.rateLimitedUntil) ?? "after Retry-After"}.`
          : "Waiting for Retry-After.";
      } else if (this.fullCaptureActive()) {
        title = "Capture in progress";
        detail = "";
      } else if ((history?.captureRetryAt || history?.nextRetryAt) && !history.currentTask) {
        tone = "warn";
        title = "Retry scheduled";
        detail = "";
      } else if (history?.fullCapture?.phase === "partial" || history?.fullCapture?.phase === "failed") {
        tone = "warn";
        title = "Capture needs attention";
        detail = "";
      } else if (historyPaused && history.pausedReason === "user") {
        tone = "muted";
        title = "History paused";
        detail = "Live capture continues.";
      } else if (status.last_error_code !== null && status.last_error_code !== "action_required") {
        tone = "warn";
        title = "Delivery needs attention";
        detail = errorText(status.last_error_code);
      } else if (history !== null && (historyBusy || history.assetsQueued > 0)) {
        tone = "ok";
        title = "Backing up";
        detail = "";
      } else if (status.pending > 0) {
        tone = status.last_error_code ? "warn" : "ok";
        title = status.last_error_code ? "Delivery needs attention" : "Waiting to deliver";
        detail = `${status.pending} event(s) queued locally.`;
      } else if (!status.capture_enabled) {
        tone = "muted";
        title = "Live capture off";
        detail = history?.enabled ? "History sync continues." : "";
      } else if (history === null) {
        tone = "muted";
        title = this.historyAttempted ? "History unavailable" : "Checking…";
        detail = this.historyAttempted ? "Background did not answer." : "Reading local state.";
      } else if (historyPaused && !status.capture_at_risk) {
        title = "Live capture on";
        detail = "";
      } else if (status.capture_at_risk) {
        tone = "warn";
        title = "Delivery backlog";
        detail = "Waiting locally.";
      } else {
        const last = formatRelativeTime(history.lastSuccessAt);
        title = "Up to date";
        detail = last === "never" ? "No sync yet." : `Last sync ${last}.`;
      }

      this.setText("task-conversations", history ? String(waiting) : "–");
      this.setText("task-attachments", history ? String(history.assetsQueued) : "–");
      this.setText("task-events", String(status.pending + (status.content_pending_events ?? 0)));
      this.renderActivity(history);
      if (tone === "ok" && (this.fullCaptureActive() || history?.currentTask)) tone = "busy";
      const dot = this.el("status-dot");
      if (dot && typeof dot.setAttribute === "function") dot.setAttribute("class", `dot ${tone}`);
      this.setText("summary-title", title);
      this.setText("summary-detail", detail);
      this.setHidden("summary-detail", !detail);

      const toggle = this.el("capture-toggle");
      if (toggle) toggle.checked = status.capture_enabled === true;

      if (history === null) {
        this.setText("history-state", this.historyAttempted ? "Unavailable" : "Checking…");
        const action = this.el("history-action");
        if (action) {
          action.textContent = this.historyAttempted ? "Unavailable" : "Loading…";
          action.disabled = true;
        }
        const fullScan = this.el("history-full-scan");
        if (fullScan) fullScan.disabled = true;
        this.setText("history-next", "");
        this.setHidden("history-next", true);
        this.setText("history-rate", "");
        this.setHidden("history-rate", true);
      } else {
        const discovered = Math.max(0, history.discovered);
        const done = Math.max(0, Math.min(history.done - history.pagesQueued, discovered || history.done));
        const pct = discovered > 0 ? Math.round((done / discovered) * 100) : 0;
        const bar = this.el("history-progress-bar");
        if (bar && typeof bar.setAttribute === "function") bar.setAttribute("style", `width:${pct}%`);
        this.setText("history-done", String(done));
        this.setText("history-waiting", String(waiting));
        this.setText("history-discovered-main", String(discovered));
        const pauseReason = history.pausedReason;
        let stateText = "Up to date";
        if (rateLimited) stateText = "Waiting for rate limit";
        else if (pauseReason === "auth_required") stateText = "Sign-in needed";
        else if (pauseReason === "session_budget") stateText = "Between batches";
        else if (!history.enabled) stateText = pauseReason === "user" ? "Paused by you" : "Off";
        else if (history.nextRetryAt && !history.currentTask && !this.fullCaptureActive()) stateText = "Waiting to retry";
        else if (history.fullScanActive) stateText = "Full scan in progress";
        else if (history.lastError === "history_catalog_pagination_incomplete") stateText = "Full scan stopped · catalog incomplete";
        else if (history.phase === "discover") {
          stateText = "Checking for updates";
        } else if (waiting > 0 || history.assetsQueued > 0 || history.currentTask) stateText = "Backfilling";
        else if (history.pagesPartial > 0) stateText = "Completed with gaps";
        if (history.pagesPartial > 0) stateText += ` · ${history.pagesPartial} capture(s) with gaps`;
        if (history.assetsQueued > 0) {
          stateText += ` · ${history.assetsQueued} attachment(s) queued`;
        }
        this.setText("history-state", stateText);

        const action = this.el("history-action");
        if (action) {
          if (!history.enabled) {
            action.textContent = pauseReason === "user" ? "Resume" : "Enable history sync";
            action.disabled = rateLimited;
          } else {
            action.textContent = "Pause";
            action.disabled = false;
          }
        }
        const nextRetry = history.enabled ? formatFutureTime(history.nextRetryAt) : null;
        const pausedUntil = rateLimited || pauseReason === "session_budget";
        const nextCheck = history.enabled && (pausedUntil || (waiting === 0 && history.assetsQueued === 0))
          ? formatFutureTime(history.nextCheckAt) : null;
        const next = nextRetry ? `Next retry ${nextRetry}` :
          nextCheck ? `${pausedUntil ? "Resumes" : "Next catalog check"} ${nextCheck}` : "";
        this.setText("history-next", next);
        this.setHidden("history-next", !next);
        if (rateLimited) {
          const until = formatFutureTime(history.rateLimitedUntil);
          const attempt = history.consecutive429 > 0 ? ` (attempt ${history.consecutive429})` : "";
          this.setText(
            "history-rate",
            `Rate limited${attempt}; retry ${until ?? "after Retry-After"}.`,
          );
          this.setHidden("history-rate", false);
        } else {
          this.setText("history-rate", "");
          this.setHidden("history-rate", true);
        }
      }

      if (!this.autoOpenedAdvanced && (!paired || blocked)) {
        this.autoOpenedAdvanced = true;
        this.showAdvanced(true);
      }
      if (!this.advancedOpen) {
        this.setHidden("home-panel", false);
        this.setHidden("advanced-panel", true);
      }

      // render() owns the security/queue banners; this pass only decides the
      // pause banner, and it must clear it once the background resumes (a
      // transient 401 would otherwise leave "Sign-in needed" behind forever).
      const bannerOwnedElsewhere =
        blocked || status.needs_attention === true || status.capture_at_risk === true;
      if (!bannerOwnedElsewhere) {
        if (rateLimited || authRequired) {
          this.setText(
            "risk-banner",
            authRequired ? "Sign-in needed: reload a ChatGPT tab." : "Rate limited; history retries automatically.",
          );
          this.setHidden("risk-banner", false);
        } else {
          this.setText("risk-banner", "");
          this.setHidden("risk-banner", true);
        }
      }

      this.renderFailedItems();
      this.renderAssetIssues(history?.assetIssues ?? []);
    }

    private fullCaptureActive(): boolean {
      const phase = this.historyStatus?.fullCapture?.phase;
      return phase === "opening" || phase === "syncing" || phase === "seeking_top" || phase === "waiting_visible" ||
        phase === "scrolling" || phase === "saving" || phase === "attachments";
    }

    private renderActivity(history: HistoryStatusView | null): void {
      const capture = history?.fullCapture;
      const current = history?.currentTask;
      const active = this.fullCaptureActive();
      this.setHidden("activity", !capture && !current);
      this.setHidden("activity-stop", !active);
      const stop = this.el("activity-stop");
      if (stop && !active) stop.disabled = false;
      this.setHidden("activity-progress", !capture || !active);
      this.setHidden("activity-counts", !capture || !numberField(capture, "windows"));
      if (capture) {
        const phases: Record<string, string> = {
          opening: "Opening conversation", syncing: "Syncing conversation history",
          waiting_visible: "Show the scan window to resume",
          seeking_top: "Finding the first message", scrolling: "Scrolling and saving images",
          saving: "Confirming local delivery", attachments: "Saving thread attachments", completed: "Thread capture complete",
          partial: "Thread captured with gaps", failed: "Thread capture could not finish",
          stopped: "Thread capture stopped",
        };
        const phase = String(capture.phase || "");
        const label = phases[phase] ?? "Thread capture";
        const name = stringField(capture, "title");
        this.setText("activity-title", label);
        const reason = stringField(capture, "reason");
        const detail = phase === "scrolling" || phase === "seeking_top"
          ? "Leave the conversation tab open and avoid scrolling or navigating."
          : reason && reason !== "capture_stopped" ? errorText(reason) : "";
        this.setText("activity-detail", [name, detail].filter(Boolean).join(" · "));
        const images = numberField(capture, "images");
        const saved = numberField(capture, "savedImages");
        const pending = numberField(capture, "pendingAttachments");
        const failed = numberField(capture, "failedAttachments");
        const counts = [`${numberField(capture, "messages")} messages seen`, `${saved}/${images} inline images saved`];
        if (pending) counts.push(`${pending} thread attachments waiting`);
        if (failed) counts.push(`${failed} thread attachments failed`);
        this.setText("activity-counts", counts.join(" · "));
        const progress = this.el("activity-progress");
        if (phase === "scrolling" || phase === "saving" || phase === "attachments") {
          progress?.setAttribute?.("value", String(Math.max(0, Math.min(100, numberField(capture, "percent")))));
        } else {
          progress?.removeAttribute?.("value");
        }
        if (active || !current) return;
      }
      if (current) {
        const label = current.kind === "catalog" ? "Checking conversation list" :
          current.kind === "attachment" ? "Downloading an attachment" : "Syncing a conversation";
        this.setText("activity-title", label);
        this.setText("activity-detail", stringField(current, "title") ?? "");
        this.setHidden("activity-counts", true);
      }
    }


    async retrySecurity(): Promise<void> {
      this.clearActionError();
      const response = await this.send({ type: "cca.security.retry" });
      if (response === null) return;
      if (response.ok !== true) {
        const code = typeof response.error_code === "string" ? response.error_code : "invalid_request";
        this.setActionError(code);
      } else if (response.re_pair_required === true) {
        this.setActionError("unpaired");
      }
      await this.refresh();
    }

    async exportDiagnostics(): Promise<void> {
      this.clearActionError();
      const response = await this.send({ type: "cca.status" });
      if (response === null) return;
      if (response.ok !== true || !isRecord(response.status)) {
        this.setActionError("background_unavailable");
        return;
      }
      const body = JSON.stringify(buildDiagnosticReport(response.status as unknown as PopupStatus), null, 2);
      try {
        const create = this.env.document.createElement;
        if (typeof create !== "function" || typeof Blob === "undefined" || typeof URL === "undefined") {
          throw new Error("download_unavailable");
        }
        const anchor = create.call(this.env.document, "a");
        const blob = new Blob([body], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        anchor.href = url;
        anchor.download = `cca-diagnostics-${Date.now()}.json`;
        if (typeof anchor.click === "function") anchor.click();
        URL.revokeObjectURL(url);
      } catch {
        this.setActionError("export_unavailable");
      }
    }

    async exportRejected(): Promise<void> {
      this.clearActionError();
      const response = await this.send({ type: "cca.quarantine.export" });
      if (response === null) return;
      if (response.ok !== true) {
        const code = typeof response.error_code === "string" ? response.error_code : "invalid_request";
        this.setActionError(code);
        return;
      }
      const rejected = Array.isArray(response.rejected) ? response.rejected : [];
      const body = JSON.stringify(
        {
          schema_version: 1,
          exported_at: new Date().toISOString(),
          note: "Local quarantine export. May contain synthetic message text; treat as private archive data.",
          rejected,
        },
        null,
        2,
      );
      try {
        const create = this.env.document.createElement;
        if (typeof create !== "function" || typeof Blob === "undefined" || typeof URL === "undefined") {
          throw new Error("download_unavailable");
        }
        const anchor = create.call(this.env.document, "a");
        const blob = new Blob([body], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        anchor.href = url;
        anchor.download = `cca-rejected-${Date.now()}.json`;
        if (typeof anchor.click === "function") anchor.click();
        URL.revokeObjectURL(url);
      } catch {
        this.setActionError("export_unavailable");
      }
    }

    async retryRejected(): Promise<void> {
      this.clearActionError();
      const response = await this.send({ type: "cca.quarantine.retry" });
      if (response === null) return;
      if (response.ok !== true) {
        const code = typeof response.error_code === "string" ? response.error_code : "invalid_request";
        this.setActionError(code);
      }
      await this.refresh();
    }

    async clearRejected(): Promise<void> {
      const confirmed =
        typeof (globalThis as unknown as { confirm?: (message: string) => boolean }).confirm === "function"
          ? (globalThis as unknown as { confirm: (message: string) => boolean }).confirm(
              "Delete the local quarantine copies? Export them first if you may need them.",
            )
          : true;
      if (!confirmed) return;
      this.clearActionError();
      const response = await this.send({ type: "cca.quarantine.clear" });
      if (response === null) return;
      if (response.ok !== true) {
        const code = typeof response.error_code === "string" ? response.error_code : "invalid_request";
        this.setActionError(code);
      }
      await this.refresh();
    }

    refresh(): Promise<void> {
      if (this.refreshInFlight !== null) return this.refreshInFlight;
      this.refreshInFlight = this.doRefresh().finally(() => {
        this.refreshInFlight = null;
      });
      return this.refreshInFlight;
    }

    private async doRefresh(): Promise<void> {
      const response = await this.send({ type: "cca.status" });
      if (response === null) {
        this.renderStatusUnavailable();
        return;
      }
      if (response.ok === true && isRecord(response.status)) {
        this.render(response.status as unknown as PopupStatus);
        void this.refreshHistory();
        return;
      }
      this.renderStatusUnavailable();
      const code = typeof response.error_code === "string" ? response.error_code : "background_unavailable";
      this.showError(code);
    }

    private renderStatusUnavailable(): void {
      this.baseStatus = null;
      this.historyStatus = null;
      const dot = this.el("status-dot");
      if (dot && typeof dot.setAttribute === "function") dot.setAttribute("class", "dot danger");
      this.setText("summary-title", "Status unavailable");
      this.setText("summary-detail", "Background did not answer.");
      this.setText("history-state", "Unavailable");
      const action = this.el("history-action");
      if (action) {
        action.textContent = "Unavailable";
        action.disabled = true;
      }
      const fullScan = this.el("history-full-scan");
      if (fullScan) fullScan.disabled = true;
      void this.refreshSyncTarget();
    }

    async refreshHistory(): Promise<void> {
      this.historyAttempted = true;
      const response = await this.send({ type: "cca.history.status" });
      if (response === null || response.ok !== true || !isRecord(response.status)) {
        this.historyStatus = null;
        this.renderHome();
        this.setText("history-state", "Unavailable");
        void this.refreshSyncTarget();
        return;
      }
      const raw = response.status;
      const history: HistoryStatusView = {
        enabled: raw.enabled === true,
        phase: stringField(raw, "phase") ?? "unknown",
        pausedReason: stringField(raw, "paused_reason"),
        discovered: numberField(raw, "discovered"),
        queued: numberField(raw, "queued"),
        pagesQueued: numberField(raw, "pages_queued"),
        pagesPartial: numberField(raw, "pages_partial"),
        done: numberField(raw, "done"),
        assetsQueued: numberField(raw, "assets_queued"),
        assetsDone: numberField(raw, "assets_done"),
        failedItems: failedItems(raw),
        assetIssues: assetIssues(raw),
        queuedItems: queuedItems(raw),
        lastSuccessAt: stringField(raw, "last_success_at"),
        lastError: stringField(raw, "last_error"),
        nextCheckAt: stringField(raw, "next_check_at"),
        nextRetryAt: stringField(raw, "next_retry_at"),
        captureRetryAt: stringField(raw, "capture_retry_at"),
        nextDiscoveryAt: stringField(raw, "next_discovery_at"),
        rateLimitedUntil: stringField(raw, "rate_limited_until"),
        resumeAt: stringField(raw, "resume_at"),
        sessionCaptures: numberField(raw, "session_captures"),
        sessionLimit: raw.full_scan_active === true ? null : numberField(raw, "session_limit") || 10,
        usedToday: numberField(raw, "used_today"),
        fullScanActive: raw.full_scan_active === true || raw.full_scan_pending === true,
        consecutive429: numberField(raw, "consecutive_429"),
        total429: numberField(raw, "total_429"),
        last429At: stringField(raw, "last_429_at"),
        last429Endpoint: stringField(raw, "last_429_endpoint"),
        lastRetryAfter: stringField(raw, "last_retry_after"),
        fullCapture: isRecord(raw.full_capture) ? raw.full_capture : null,
        currentTask: isRecord(raw.current_task) ? raw.current_task : null,
      };
      this.historyStatus = history;
      this.setText("history-phase", history.phase);
      this.setText("history-auto", history.enabled ? "running (auto)" : "paused");
      this.setText("history-discovered", String(history.discovered));
      this.setText(
        "history-progress",
        `${history.done} / ${history.queued}`,
      );
      this.setText(
        "history-budget",
        `${history.sessionCaptures}${history.sessionLimit === null ? "" : " / " + history.sessionLimit} (today ${history.usedToday})`,
      );
      this.setText("history-last-success", history.lastSuccessAt ?? "never");
      this.setText("history-last-error", history.lastError ?? "none");
      if (history.consecutive429 > 0 || history.last429At !== null) {
        const endpoint = history.last429Endpoint ?? "unknown";
        const when = formatRelativeTime(history.last429At);
        const retryAfter = history.lastRetryAfter ? `, Retry-After ${history.lastRetryAfter}` : "";
        this.setText(
          "history-429",
          `consecutive ${history.consecutive429}, total ${history.total429}; last ${endpoint} ${when}${retryAfter}`,
        );
      } else {
        this.setText("history-429", "none");
      }
      const start = this.el("history-start");
      if (start) start.disabled = history.pausedReason === "rate_limited";
      const fullScan = this.el("history-full-scan");
      if (fullScan) {
        fullScan.disabled = history.pausedReason === "rate_limited" || history.fullScanActive ||
          this.baseStatus?.paired === false || this.baseStatus?.capture_enabled === false;
        fullScan.textContent = history.fullScanActive ? "Full scan running…"
          : history.enabled ? "Full scan" : "Enable sync and run full scan";
      }
      this.renderHome();
      void this.refreshSyncTarget();
    }

    async setHistory(enabled: boolean): Promise<void> {
      this.clearActionError();
      const response = await this.send({ type: enabled ? "cca.history.start" : "cca.history.stop" });
      if (response !== null && response.ok !== true) {
        const code = typeof response.error_code === "string" ? response.error_code : "history_control_failed";
        this.setActionError(code);
      }
      await this.refreshHistory();
    }

    /**
     * Explicit one-off full paged discovery. This is deliberately separate from
     * Start so enabling automatic scanning never re-enumerates every
     * conversation (and never bursts a large number of list requests).
     */
    async fullScan(): Promise<void> {
      this.clearActionError();
      const button = this.el("history-full-scan");
      if (button) button.disabled = true;
      try {
        const response = await this.send({ type: "cca.history.full_scan" });
        if (response !== null && response.ok !== true) {
          const code = typeof response.error_code === "string" ? response.error_code : "history_control_failed";
          this.setActionError(code);
        }
      } finally {
        if (button) button.disabled = false;
      }
      await this.refreshHistory();
    }

    /** Resolve the conversation shown in the active tab (null when not a chat). */
    private async resolveConversation(): Promise<{ id: string | null; url: string | null }> {
      const tabs = this.env.chrome.tabs as unknown as PopupTabsQueryLike | undefined;
      if (!tabs || typeof tabs.query !== "function") return { id: null, url: null };
      try {
        const found = await Promise.resolve(tabs.query({ active: true, currentWindow: true }));
        if (!Array.isArray(found) || found.length === 0) return { id: null, url: null };
        const url = typeof found[0].url === "string" ? found[0].url : null;
        if (url === null) return { id: null, url: null };
        let pathname = url;
        try {
          const parsed = new URL(url);
          if (parsed.origin !== "https://chatgpt.com") return { id: null, url };
          pathname = parsed.pathname;
        } catch {
          return { id: null, url };
        }
        const match = CONVERSATION_URL_RE.exec(pathname);
        return { id: match === null ? null : match[1], url };
      } catch {
        return { id: null, url: null };
      }
    }

    private async refreshSyncTarget(): Promise<void> {
      const resolved = await this.resolveConversation();
      const captureButton = this.el("history-full-capture");
      if (captureButton) captureButton.disabled = resolved.id === null || this.fullCaptureActive() ||
        this.baseStatus?.capture_enabled === false || this.baseStatus?.paired === false;
      if (resolved.id === null) {
        this.setSyncResult("");
      }
    }

    private setSyncResult(text: string): void {
      const element = this.el("history-sync-result");
      if (!element) return;
      element.textContent = text;
      element.hidden = text.length === 0;
    }

    /** Ask the history engine to queue one conversation, then refresh status. */
    async syncConversation(
      conversationId: string,
      button?: PopupElementLike | null,
    ): Promise<void> {
      this.clearActionError();
      this.setSyncResult("Queueing sync…");
      if (button) button.disabled = true;
      try {
        const response = await this.send({ type: "cca.history.sync", conversationId });
        if (response === null) {
          this.setSyncResult(SYNC_HINT_UNAVAILABLE);
          return;
        }
        if (response.ok === true) {
          const title = this.displayTitle(
            typeof response.title === "string" ? response.title : null,
            conversationId,
          );
          this.setSyncResult(response.queued === true ? `Queued ${title}` : `Up to date: ${title}`);
        } else {
          const reason = typeof response.reason === "string" ? response.reason : null;
          const code = typeof response.error_code === "string" ? response.error_code : null;
          if (
            reason === "not_found" ||
            reason === "not_discovered" ||
            code === "not_found" ||
            code === "not_discovered"
          ) {
            this.setSyncResult("Conversation not indexed yet.");
          } else if (reason === "history_unavailable" || code === "history_unavailable") {
            this.setSyncResult(SYNC_HINT_UNAVAILABLE);
          } else {
            this.setSyncResult(`History sync failed (${reason ?? code ?? "unknown"}).`);
          }
        }
      } finally {
        if (button) button.disabled = false;
      }
      await this.refreshHistory();
    }

    async captureFullThread(): Promise<void> {
      const resolved = await this.resolveConversation();
      if (resolved.id === null) {
        this.setSyncResult("");
        return;
      }
      const button = this.el("history-full-capture");
      this.clearActionError();
      this.setSyncResult("Loading the full thread…");
      if (button) button.disabled = true;
      try {
        const response = await this.send({
          type: "cca.history.full_capture",
          conversationId: resolved.id,
          background: true,
        });
        if (response === null) {
          this.setSyncResult(SYNC_HINT_UNAVAILABLE);
          return;
        }
        if (response.ok === true && response.started === true) {
          this.setSyncResult("");
        } else if (response.ok === true) {
          const sync = response.sync as { title?: unknown } | null | undefined;
          const title = this.displayTitle(
            sync !== null && sync !== undefined && typeof sync.title === "string" ? sync.title : null,
            resolved.id,
          );
          this.setSyncResult(`Captured full thread: ${title}`);
        } else {
          const reason = typeof response.reason === "string" ? response.reason : null;
          const code = typeof response.error_code === "string" ? response.error_code : null;
          if (reason === "not_indexed" || reason === "not_discovered") {
            this.setSyncResult("Conversation not indexed yet.");
          } else if (reason === "history_unavailable" || code === "history_unavailable") {
            this.setSyncResult(SYNC_HINT_UNAVAILABLE);
          } else {
            const scrollError = reason === "thread_not_ready"
              ? "The conversation did not finish loading. Open it and try again."
              : reason === "top_not_reached"
                ? "Could not reach the top of the conversation. Try again from its tab."
                : reason === "top_unverified"
                  ? "Could not verify the first message. Let history sync finish, then try again."
                  : reason === "thread_changed"
                  ? "The tab switched conversations before capture finished."
                  : null;
            this.setSyncResult(scrollError ?? `Full thread capture failed (${reason ?? code ?? "unknown"}).`);
          }
        }
      } finally {
        if (button) button.disabled = false;
      }
      await this.refreshHistory();
    }

    /** Render failed conversations as small retry rows (textContent only). */
    private renderFailedItems(): void {
      const container = this.el("history-retry-list");
      if (!container) return;
      const failed = this.historyStatus === null ? [] : this.historyStatus.failedItems;
      const doc = this.env.document;
      if (failed.length === 0) {
        container.textContent = "";
        container.hidden = true;
        return;
      }
      if (typeof doc.createElement !== "function" || typeof container.appendChild !== "function") {
        container.textContent = failed.map((item) => this.failedItemLabel(item)).join("; ");
        container.hidden = false;
        return;
      }
      if (typeof container.replaceChildren === "function") container.replaceChildren();
      else container.textContent = "";
      for (const item of failed) {
        const row = doc.createElement("div");
        if (typeof row.setAttribute === "function") row.setAttribute("class", "retry-item");
        const label = doc.createElement("span");
        label.textContent = this.failedItemLabel(item);
        if (item.lastError) label.setAttribute?.("title", item.lastError);
        if (typeof row.appendChild === "function") row.appendChild(label);
        const retry = doc.createElement("button");
        if (typeof retry.setAttribute === "function") retry.setAttribute("type", "button");
        retry.textContent = "Sync";
        if (typeof retry.addEventListener === "function") {
          retry.addEventListener("click", () => {
            void this.syncConversation(item.id, retry);
          });
        }
        if (typeof row.appendChild === "function") row.appendChild(retry);
        if (typeof container.appendChild === "function") container.appendChild(row);
      }
      container.hidden = false;
    }

    private renderAssetIssues(assets: HistoryAssetIssue[]): void {
      const list = this.el("attachment-issue-list");
      const doc = this.env.document;
      if (!list || !doc.createElement || !list.replaceChildren) return;
      this.setHidden("attachment-issues", assets.length === 0);
      this.setText("attachment-issue-summary", `Attachment issues (${assets.length})`);
      const reasons: Record<string, string> = {
        file_access_unverified: "Waiting for an access recheck",
        file_auth_required: "Waiting for refreshed ChatGPT sign-in (HTTP 401)",
        file_access_denied: "ChatGPT denied access to this file (HTTP 403)",
        file_not_found: "ChatGPT could not find this file (HTTP 404)",
        file_gone: "ChatGPT reports this file is gone (HTTP 410)",
        rate_limited: "Waiting for the download cooldown (HTTP 429)",
      };
      list.replaceChildren(...assets.map((asset) => {
        const row = doc.createElement!("li");
        const name = doc.createElement!("strong");
        const detail = doc.createElement!("div");
        detail.setAttribute?.("class", "meta");
        name.textContent = this.displayTitle(asset.displayName, "Attachment");
        const code = asset.lastError ?? "unknown";
        const linkStatus = /^download_link_http_(\d{3})$/.exec(code)?.[1];
        const reason = reasons[code] ?? (linkStatus ? `Download link returned HTTP ${linkStatus}` : errorText(code));
        const retry = asset.status === "queued" && !reason.startsWith("Waiting") ? " · Retry queued" : "";
        const attempts = asset.attempts ? ` · ${asset.attempts} attempt${asset.attempts === 1 ? "" : "s"}` : "";
        detail.textContent = `${reason}${retry}${attempts}`;
        row.appendChild?.(name);
        row.appendChild?.(detail);
        return row;
      }));
    }

    /** Provider titles can carry trailing whitespace/newlines; keep one clean line. */
    private displayTitle(title: string | null | undefined, fallback: string): string {
      if (typeof title !== "string") return fallback;
      const collapsed = title.replace(/\s+/g, " ").trim();
      return collapsed.length > 0 ? collapsed : fallback;
    }

    private failedItemLabel(item: HistoryFailedItem): string {
      const title = this.displayTitle(item.title, item.id);
      const error = item.lastError !== null ? `: ${errorText(item.lastError)}` : "";
      const attempts =
        item.attempts > 0 ? ` (${item.attempts} attempt${item.attempts === 1 ? "" : "s"})` : "";
      return `${title}${error}${attempts}`;
    }

    async pair(): Promise<void> {
      const urlInput = this.el("server-url");
      const codeInput = this.el("pairing-code");
      const pairButton = this.el("pair-button");
      const serverUrl = urlInput && typeof urlInput.value === "string" ? urlInput.value.trim() : "";
      const pairingCode = codeInput && typeof codeInput.value === "string" ? codeInput.value.trim() : "";
      if (pairButton) pairButton.disabled = true;
      this.clearActionError();
      this.showError(null);
      try {
        const response = await this.send({
          type: "cca.pair",
          server_url: serverUrl,
          pairing_code: pairingCode,
        });
        if (response === null) return;
        if (response.ok === true) {
          if (codeInput && typeof codeInput.value === "string") codeInput.value = "";
          this.setText(
            "status-line",
            `Paired — account scope ${String(response.account_scope ?? "local-profile-1")}.`,
          );
          await this.refresh();
          this.showAdvanced(false);
        } else {
          const code = typeof response.error_code === "string" ? response.error_code : "invalid_request";
          this.setActionError(code);
        }
      } finally {
        if (pairButton) pairButton.disabled = false;
      }
    }

    async setCapture(enabled: boolean): Promise<void> {
      this.clearActionError();
      const response = await this.send({ type: "cca.set_capture", enabled });
      if (response === null) return;
      if (response.ok !== true) {
        const code = typeof response.error_code === "string" ? response.error_code : "invalid_request";
        this.setActionError(code);
      }
      await this.refresh();
    }

    async flush(): Promise<void> {
      const button = this.el("flush-button");
      if (button) button.disabled = true;
      this.clearActionError();
      this.showError(null);
      try {
        const response = await this.send({ type: "cca.flush" });
        if (response === null) return;
        if (response.ok === true && isRecord(response.flush)) {
          const flush = response.flush;
          const retryable = typeof flush.retryable === "number" ? flush.retryable : 0;
          const errorCode = typeof flush.error_code === "string" ? flush.error_code : null;
          if (errorCode && errorCode !== "unpaired") {
            this.setActionError(errorCode, retryable > 0 ? `${retryable} pending` : undefined);
          }
        } else {
          const code = typeof response.error_code === "string" ? response.error_code : "invalid_request";
          this.setActionError(code);
        }
      } finally {
        if (button) button.disabled = false;
        await this.refresh();
      }
    }
  }

  /** How often the open popup re-reads background status (ms). */
  export const POPUP_REFRESH_MS = 3000;

  export function startPopup(env: PopupEnv): Popup {
    const popup = new Popup(env);
    popup.init();
    // A popup can outlive a transient background condition (for example a
    // paused history queue that resumes on a fresh page credential). Poll so
    // banners and counters do not stay stale while the popup is open.
    const globals = globalThis as unknown as {
      setInterval?: (handler: () => void, timeout?: number) => unknown;
    };
    if (typeof globals.setInterval === "function") {
      globals.setInterval(() => {
        void popup.refresh();
      }, POPUP_REFRESH_MS);
    }
    return popup;
  }

  // Auto-boot only in the extension popup page; tests set __CCA_NO_AUTOBOOT__.
  (function autoBootPopup(): void {
    const globals = globalThis as unknown as Record<string, unknown>;
    if (globals.__CCA_NO_AUTOBOOT__ === true) return;
    const doc = globals.document as PopupDocumentLike | undefined;
    const chromeCandidate = globals.chrome as ChromeLike | undefined;
    if (!doc || !chromeCandidate || !chromeCandidate.runtime) return;
    if (typeof doc.getElementById !== "function") return;
    const boot = (): void => {
      startPopup({ document: doc, chrome: chromeCandidate });
    };
    if (doc.readyState === "loading" && typeof doc.addEventListener === "function") {
      doc.addEventListener("DOMContentLoaded", boot);
    } else {
      boot();
    }
  })();
}
