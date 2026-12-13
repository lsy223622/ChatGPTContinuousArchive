// Popup status/control surface. Renders only whitelisted status fields with
// textContent (never innerHTML) and never displays the bearer token.
//
// HTML must stay MV3-safe: popup.html loads this file as an external script and
// contains no inline script/handlers.
namespace CCA {
  function prefersChinese(): boolean {
    try {
      const preference = globalThis.localStorage?.getItem("cca.language");
      if (preference) return preference === "zh";
    } catch {}
    return globalThis.navigator?.language?.toLowerCase().startsWith("zh") ?? false;
  }
  const chinese = prefersChinese();
  function popupText(en: string, zh: string): string { return chinese ? zh : en; }

  const chineseLabels: Record<string, string> = {
    "Settings": "设置",
    "Checking status…": "正在检查状态…",
    "Reading local archive state": "正在读取本地归档状态",
    "Stop": "停止",
    "Queued chats": "待同步会话",
    "Queued attachments": "待下载附件",
    "Events to save": "待保存事件",
    "Live capture": "实时捕获",
    "History sync": "历史同步",
    "Manual": "手动",
    "Full scan": "完整扫描",
    "Capture full thread": "完整抓取当前会话",
    "Loading…": "加载中…",
    "Checking history sync…": "正在检查历史同步…",
    "processed": "已处理",
    "waiting": "等待中",
    "discovered": "已发现",
    "Details & settings": "详情与设置",
    "Back": "返回",
    "Connection & pairing": "连接与配对",
    "Loading status…": "正在加载状态…",
    "Archive URL (loopback only)": "归档地址（仅本机）",
    "One-time pairing code": "一次性配对码",
    "Pair local archive": "配对本地归档",
    "Authentication": "验证状态",
    "unpaired": "未配对",
    "Last durable write": "上次持久化写入",
    "never": "暂无",
    "Last flush": "上次发送",
    "The token is kept in extension storage only. It is never displayed, exported, or placed in a page message after ingestion.": "令牌仅保存在扩展存储中，接收后不会显示、导出或发送给网页。",
    "Delivery & outbox": "发送与队列",
    "Pending events": "待发送事件",
    "Pending bytes": "待发送数据量",
    "0 B": "0 B",
    "Pending in page": "页面待处理",
    "Quarantined": "已隔离",
    "Quarantine bytes": "隔离数据量",
    "Queue use": "队列用量",
    "Send queued events now": "立即发送队列中的事件",
    "Export rejected": "导出被拒事件",
    "Retry rejected": "重试被拒事件",
    "Delete rejected": "删除被拒事件",
    "Retry storage isolation": "重试存储隔离",
    "“Pending” is durably queued locally, not yet acknowledged by the archive. “Quarantined” is NOT archived.": "待发送事件已存入本地队列，仍需归档服务确认。隔离事件尚未归档。",
    "Page adapter": "页面适配器",
    "Adapter / state": "适配器 / 状态",
    "not reporting": "暂无报告",
    "Messages seen": "已发现消息",
    "Unsupported UI": "未支持组件",
    "Identity uncertain": "身份待确认",
    "Last observation": "上次观察",
    "History detail": "历史同步详情",
    "Phase": "阶段",
    "idle": "空闲",
    "Automatic worker": "自动任务",
    "paused": "已暂停",
    "Discovered": "已发现",
    "Done / queued": "已完成 / 排队中",
    "Session / today": "本轮 / 今日",
    "0 / 10 (today 0)": "0 / 10（今日 0）",
    "Last success": "上次成功",
    "Last error": "上次错误",
    "none": "无",
    "429 / backoff": "429 / 退避",
    "Start / resume auto sync": "启动或恢复自动同步",
    "Pause history": "暂停历史同步",
    "Attachment issues": "附件问题",
    "Diagnostics": "诊断",
    "A local JSON report with adapter state, counts and error codes. Chat text, tokens, cookies and full private URLs are omitted.": "本地 JSON 报告包含适配器状态、计数及错误码。不会包含会话正文、令牌、Cookie 或完整的私有网址。",
    "Export diagnostic report": "导出诊断报告",
    "History uses the same-origin ChatGPT backend API with page credentials held only in extension storage. Live capture records visible DOM observations, not a complete server-side conversation tree.": "历史同步使用 ChatGPT 同源接口，页面凭据仅存于扩展中。实时捕获记录页面可见内容，可能缺少其他分支。",
    "Open settings": "打开设置",
    "Thread scroll progress": "会话滚动进度",
    "Pending tasks": "等待中的任务",
    "Live page capture": "实时捕获页面",
    "Manual history actions": "手动同步操作",
    "Failed conversations": "失败会话"
  };
  function statusText(value: string): string {
    if (!chinese) return value;
    const states: Record<string, string> = {
      paired: "已配对", unpaired: "未配对", rejected: "已拒绝", unknown: "未知",
      idle: "空闲", capture: "抓取中", discover: "发现会话", paused: "已暂停",
      never: "暂无", none: "无", "running (auto)": "运行中（自动）",
    };
    return Object.hasOwn(states, value) ? states[value] : value;
  }
  function localizePopup(): void {
    document.documentElement.lang = chinese ? "zh-CN" : "en";
    if (chinese) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode.textContent?.trim();
        if (text && Object.hasOwn(chineseLabels, text)) walker.currentNode.textContent = chineseLabels[text];
      }
      document.querySelectorAll("[aria-label]").forEach(node => {
        const label = node.getAttribute("aria-label")!;
        if (Object.hasOwn(chineseLabels, label)) node.setAttribute("aria-label", chineseLabels[label]);
      });
    }
    const button = document.getElementById("popup-language")!;
    button.textContent = chinese ? "English" : "中文";
    button.onclick = () => {
      localStorage.setItem("cca.language", chinese ? "en" : "zh");
      location.reload();
    };
  }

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
  const SYNC_HINT_UNAVAILABLE = popupText("History sync unavailable.", "历史同步不可用。");

  /** Privacy-safe diagnostic report built only from the popup status projection. */
  export function buildDiagnosticReport(status: PopupStatus): Record<string, unknown> {
    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      notice:
        popupText("Local compatibility diagnostic. Chat text, message bodies, tokens, cookies and full URLs are intentionally omitted.", "本地兼容性诊断，不含会话内容、令牌、Cookie 和完整网址。"),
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
    if (delta < 60_000) return popupText("just now", "刚刚");
    if (delta < 60 * 60_000) return (chinese ? `${Math.floor(delta / 60_000)} 分钟前` : `${Math.floor(delta / 60_000)} min ago`);
    if (delta < 24 * 60 * 60_000) return (chinese ? `${Math.floor(delta / (60 * 60_000))} 小时前` : `${Math.floor(delta / (60 * 60_000))} h ago`);
    const date = new Date(ms);
    const yesterday = new Date(now - 24 * 60 * 60_000);
    if (date.toDateString() === yesterday.toDateString()) {
      return (chinese ? `昨天 ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : `yesterday ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
    }
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function formatFutureTime(iso: string | null, now = Date.now()): string | null {
    if (iso === null) return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    const delta = ms - now;
    if (delta <= 0) return "soon";
    if (delta < 60_000) return popupText("in under a minute", "不到一分钟后");
    if (delta < 60 * 60_000) return (chinese ? `${Math.ceil(delta / 60_000)} 分钟后` : `in ${Math.ceil(delta / 60_000)} min`);
    if (delta < 24 * 60 * 60_000) return (chinese ? `${Math.ceil(delta / (60 * 60_000))} 小时后` : `in ${Math.ceil(delta / (60 * 60_000))} h`);
    return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
  }


  const captureErrors: Record<string, string> = {
    history_pending: popupText("Conversation history or attachments still need syncing.", "会话历史或附件仍在等待同步。"),
    media_message_missing: popupText("Some messages with images were skipped. Keep the scan window visible and retry.", "部分含图片的消息被跳过，请保持扫描窗口可见后重试。"),
    media_incomplete: popupText("Some images did not load or could not be saved.", "部分图片未加载或未能保存。"),
    attachments_incomplete: popupText("Some attachments are waiting or failed.", "部分附件等待下载或下载失败。"),
    top_unverified: popupText("The first message could not be verified.", "未能确认第一条消息。"),
    bottom_unverified: popupText("The last message could not be verified.", "未能确认最后一条消息。"),
    delivery_pending: popupText("Events are still waiting for archive confirmation.", "正在等待归档服务确认。"),
    delivery_rejected: popupText("Some events need attention in the delivery queue.", "部分事件需要检查发送队列。"),
    capture_interrupted: popupText("The browser interrupted the capture.", "浏览器中断了抓取。"),
    capture_connection_lost: popupText("Lost the connection to the conversation tab. Refresh that tab and retry.", "与会话标签页断开连接，请刷新后重试。"),
    thread_changed: popupText("The conversation tab changed during capture.", "抓取期间会话标签页发生变化。"),
    thread_not_ready: popupText("The conversation did not finish loading.", "会话尚未加载完成。"),
    top_not_reached: popupText("Could not verify the first message before the scroll timed out.", "滚动超时，未能确认第一条消息。"),
    scroll_stalled: popupText("The conversation stopped responding to scrolling.", "会话页面不再响应滚动。"),
    scroll_limit: popupText("The conversation exceeded the scroll limit.", "会话超过滚动次数上限。"),
  };

  function errorText(code: string): string {
    if (Object.hasOwn(captureErrors, code)) return captureErrors[code];
    switch (code) {
      case "invalid_server_url":
        return popupText("Archive URL must be http://127.0.0.1[:port].", "归档地址必须为 http://127.0.0.1[:端口]。");
      case "invalid_pairing_code":
        return popupText("Pairing code not accepted. Check the code shown by `cca pair`.", "配对码无效，请核对本机服务显示的配对码。");
      case "pairing_code_used":
        return popupText("This pairing code was already used. Rotate it with `cca pair --rotate`.", "配对码已使用，请重新生成。");
      case "too_many_attempts":
        return popupText("Too many pairing attempts. Wait a moment and try again.", "尝试次数过多，请稍后重试。");
      case "pairing_network_error":
        return popupText("Could not reach the local archive service.", "无法连接本地归档服务。");
      case "pairing_timeout":
        return popupText("The local archive service did not answer in time.", "本地归档服务响应超时。");
      case "storage_write_failed":
        return popupText("Browser storage write failed. Capture is paused to avoid losing events.", "浏览器存储写入失败，已暂停捕获以免丢失事件。");
      case "outbox_full":
        return popupText("The outbox is full; new events are being rejected until it drains.", "发送队列已满，腾出空间前无法接收新事件。");
      case "capture_at_risk":
        return popupText("Capture paused: the outbox is at its size limit.", "队列达到容量上限，捕获已暂停。");
      case "unpaired":
        return popupText("Not paired with a local archive yet.", "尚未配对本地归档。");
      case "action_required":
        return popupText("The archive rejected the token (401/403). Re-pair to continue; pending events are kept.", "归档服务拒绝令牌（401/403），请重新配对。待发送事件已保留。");
      case "background_unavailable":
        return popupText("Background worker is unavailable.", "后台服务不可用。");
      case "storage_isolation_unavailable":
        return popupText("Security blocked: this browser cannot restrict storage.local to trusted extension contexts. Pairing and sending are disabled; retry after updating/reloading.", "浏览器无法限制扩展存储访问，已禁用配对和发送。请更新或重载后重试。");
      case "storage_isolation_sanitize_failed":
        return popupText("Security blocked: storage isolation failed and the stored token could not be removed. Remove the extension's storage before continuing.", "存储隔离失败且无法移除令牌，请先清除扩展存储。");
      case "security_blocked":
        return popupText("Security blocked: credential isolation is unavailable.", "凭据隔离不可用。");
      case "adapter_error":
        return popupText("The page adapter reported an error for this page.", "当前页面的适配器发生错误。");
      case "unsupported_ui":
        return popupText("Some visible UI components are not supported by the page adapter.", "页面适配器暂不支持部分可见组件。");
      case "invalid_request":
        return popupText("The archive rejected the request as invalid.", "归档服务拒绝了无效请求。");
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
    /** Whether the merged Manual dropdown is showing its actions. */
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
        button.textContent = popupText("Working…", "处理中…");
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
      if (blocked) line = popupText("Security blocked: storage isolation is unavailable; pairing and sending are disabled.", "存储隔离不可用，已禁用配对和发送。");
      else if (!paired) line = popupText("Not paired. Start the local archive service and pair with its one-time code.", "尚未配对，请启动本机归档服务并使用一次性配对码。");
      else if (quarantineAttention) {
        line = (chinese ? `已配对，${status.rejected} 个事件被拒绝，已隔离但尚未归档。` : `Paired — ${status.rejected} rejected event(s) are quarantined and NOT archived.`);
      } else if (risk) line = popupText("Paired — capture paused because the outbox is at risk.", "已配对，发送队列存在风险，捕获已暂停。");
      else if (!capture) line = popupText("Paired — capture is off.", "已配对，捕获已关闭。");
      else if (adapter && adapter.recognized_page) {
        line = (chinese ? `已配对，正在捕获可见页面（${adapter.state}，${adapter.message_count} 条消息）。` : `Paired — capturing visible page (${adapter.state}, ${adapter.message_count} message(s)).`);
      } else line = popupText("Paired — capturing the visible page.", "已配对，正在捕获可见页面。");
      this.setText("status-line", line);

      this.setText("metric-pending", String(status.pending));
      this.setText("metric-pending-bytes", formatBytes(status.pending_bytes));
      this.setText("metric-rejected", String(status.rejected));
      this.setText("metric-rejected-bytes", formatBytes(status.rejected_bytes ?? 0));
      this.setText("metric-content-pending", String(status.content_pending_events ?? 0));
      this.setText("adapter-state", adapter ? `${adapter.id} ${adapter.version} / ${adapter.state}` : popupText("not reporting", "暂无报告"));
      this.setText("adapter-messages", adapter ? String(adapter.message_count) : "0");
      this.setText("adapter-unsupported", adapter ? String(adapter.unsupported_count) : "0");
      this.setText("adapter-provisional", adapter ? String(adapter.provisional_count) : "0");
      this.setText("adapter-last-observation", statusText(adapter?.last_observation_at ?? "never"));
      for (const id of ["export-rejected", "retry-rejected", "clear-rejected"]) {
        const button = this.el(id);
        if (button) button.disabled = status.rejected === 0;
      }
      const securityButton = this.el("security-retry");
      if (securityButton) securityButton.hidden = !blocked;
      this.setText("auth-state", statusText(status.auth_state));
      this.setText("last-durable", statusText(status.last_durable_at ?? "never"));
      this.setText("last-flush", statusText(status.last_flush_at ?? "never"));
      const usagePercent = Math.round(Math.max(0, Math.min(1, status.queue_used_ratio)) * 100);
      this.setText("queue-usage", (chinese ? `已用 ${usagePercent}%，上限 ${status.queue_limit} 个事件` : `${usagePercent}% of ${status.queue_limit} events`));

      const toggle = this.el("capture-toggle");
      if (toggle) toggle.checked = capture;
      const urlInput = this.el("server-url");
      if (urlInput && typeof urlInput.value === "string" && urlInput.value.length === 0) {
        urlInput.value = status.server_url;
      }

      if (blocked) {
        this.setText(
          "risk-banner",
          popupText("Security blocked: storage isolation unavailable.", "存储隔离不可用。"),
        );
        this.setHidden("risk-banner", false);
      } else if (quarantineAttention) {
        this.setText(
          "risk-banner",
          (chinese ? `${status.rejected} 个事件未归档，请查看详情。` : `${status.rejected} event(s) not archived; see Details.`),
        );
        this.setHidden("risk-banner", false);
      } else if (risk) {
        this.setText(
          "risk-banner",
          popupText("Capture at risk: local queue is filling.", "本地队列即将填满。"),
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
      let title = popupText("Paired", "已配对");
      let detail = popupText("No pending events.", "没有待发送事件。");
      if (blocked) {
        tone = "danger";
        title = popupText("Security blocked", "安全限制");
        detail = popupText("Storage isolation unavailable.", "存储隔离不可用。");
      } else if (!paired) {
        tone = "warn";
        title = popupText("Not paired", "未配对");
        detail = popupText("Pair in Settings.", "请在设置中配对。");
      } else if (quarantine) {
        tone = "warn";
        title = popupText("Events not archived", "有事件未归档");
        detail = (chinese ? `已隔离 ${status.rejected} 个事件。` : `${status.rejected} quarantined.`);
      } else if (authRequired) {
        tone = "danger";
        title = popupText("ChatGPT sign-in needed", "需要登录 ChatGPT");
        detail = popupText("Reload a ChatGPT tab.", "请刷新 ChatGPT 标签页。");
      } else if (rateLimited) {
        tone = "warn";
        title = popupText("Rate limited", "触发限流");
        detail = history?.rateLimitedUntil
          ? (chinese ? `恢复时间 ${formatFutureTime(history.rateLimitedUntil) ?? popupText("after Retry-After", "等待 Retry-After 指定的时间")}` : `Resumes ${formatFutureTime(history.rateLimitedUntil) ?? popupText("after Retry-After", "等待 Retry-After 指定的时间")}.`)
          : popupText("Waiting for Retry-After.", "正在等待限流解除。");
      } else if (this.fullCaptureActive()) {
        title = popupText("Capture in progress", "正在抓取");
        detail = "";
      } else if ((history?.captureRetryAt || history?.nextRetryAt) && !history.currentTask) {
        tone = "warn";
        title = popupText("Retry scheduled", "已安排重试");
        detail = "";
      } else if (history?.fullCapture?.phase === "partial" || history?.fullCapture?.phase === "failed") {
        tone = "warn";
        title = popupText("Capture needs attention", "抓取需要处理");
        detail = "";
      } else if (historyPaused && history.pausedReason === "user") {
        tone = "muted";
        title = popupText("History paused", "历史同步已暂停");
        detail = popupText("Live capture continues.", "实时捕获仍在继续。");
      } else if (status.last_error_code !== null && status.last_error_code !== "action_required") {
        tone = "warn";
        title = popupText("Delivery needs attention", "发送需要处理");
        detail = errorText(status.last_error_code);
      } else if (history !== null && (historyBusy || history.assetsQueued > 0)) {
        tone = "ok";
        title = popupText("Backing up", "正在备份");
        detail = "";
      } else if (status.pending > 0) {
        tone = status.last_error_code ? "warn" : "ok";
        title = status.last_error_code ? popupText("Delivery needs attention", "发送需要处理") : popupText("Waiting to deliver", "等待发送");
        detail = (chinese ? `本地有 ${status.pending} 个待发送事件。` : `${status.pending} event(s) queued locally.`);
      } else if (!status.capture_enabled) {
        tone = "muted";
        title = popupText("Live capture off", "实时捕获已关闭");
        detail = history?.enabled ? popupText("History sync continues.", "历史同步仍在继续。") : "";
      } else if (history === null) {
        tone = "muted";
        title = this.historyAttempted ? popupText("History unavailable", "历史同步不可用") : popupText("Checking…", "检查中…");
        detail = this.historyAttempted ? popupText("Background did not answer.", "后台服务未响应。") : popupText("Reading local state.", "正在读取本地状态。");
      } else if (historyPaused && !status.capture_at_risk) {
        title = popupText("Live capture on", "实时捕获已开启");
        detail = "";
      } else if (status.capture_at_risk) {
        tone = "warn";
        title = popupText("Delivery backlog", "发送积压");
        detail = popupText("Waiting locally.", "正在本地等待。");
      } else {
        const last = formatRelativeTime(history.lastSuccessAt);
        title = popupText("Up to date", "已是最新");
        detail = last === "never" ? popupText("No sync yet.", "尚未同步。") : (chinese ? `上次同步 ${last}` : `Last sync ${last}.`);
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
        this.setText("history-state", this.historyAttempted ? popupText("Unavailable", "不可用") : popupText("Checking…", "检查中…"));
        const action = this.el("history-action");
        if (action) {
          action.textContent = this.historyAttempted ? popupText("Unavailable", "不可用") : popupText("Loading…", "加载中…");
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
        let stateText = popupText("Up to date", "已是最新");
        if (rateLimited) stateText = popupText("Waiting for rate limit", "等待限流解除");
        else if (pauseReason === "auth_required") stateText = popupText("Sign-in needed", "需要登录");
        else if (pauseReason === "session_budget") stateText = popupText("Between batches", "批次间等待");
        else if (!history.enabled) stateText = pauseReason === "user" ? popupText("Paused by you", "已手动暂停") : popupText("Off", "已关闭");
        else if (history.nextRetryAt && !history.currentTask && !this.fullCaptureActive()) stateText = popupText("Waiting to retry", "等待重试");
        else if (history.fullScanActive) stateText = popupText("Full scan in progress", "正在完整扫描");
        else if (history.lastError === "history_catalog_pagination_incomplete") stateText = popupText("Full scan stopped · catalog incomplete", "完整扫描已停止，目录不完整");
        else if (history.phase === "discover") {
          stateText = popupText("Checking for updates", "正在检查更新");
        } else if (waiting > 0 || history.assetsQueued > 0 || history.currentTask) stateText = popupText("Backfilling", "正在补录历史");
        else if (history.pagesPartial > 0) stateText = popupText("Completed with gaps", "已完成，部分缺失");
        if (history.pagesPartial > 0) stateText += (chinese ? ` · ${history.pagesPartial} 个会话抓取不完整` : ` · ${history.pagesPartial} capture(s) with gaps`);
        if (history.assetsQueued > 0) {
          stateText += (chinese ? ` · ${history.assetsQueued} 个附件排队中` : ` · ${history.assetsQueued} attachment(s) queued`);
        }
        this.setText("history-state", stateText);

        const action = this.el("history-action");
        if (action) {
          if (!history.enabled) {
            action.textContent = pauseReason === "user" ? popupText("Resume", "恢复") : popupText("Enable history sync", "启用历史同步");
            action.disabled = rateLimited;
          } else {
            action.textContent = popupText("Pause", "暂停");
            action.disabled = false;
          }
        }
        const nextRetry = history.enabled ? formatFutureTime(history.nextRetryAt) : null;
        const pausedUntil = rateLimited || pauseReason === "session_budget";
        const nextCheck = history.enabled && (pausedUntil || (waiting === 0 && history.assetsQueued === 0))
          ? formatFutureTime(history.nextCheckAt) : null;
        const next = nextRetry ? (chinese ? `下次重试 ${nextRetry}` : `Next retry ${nextRetry}`) :
          nextCheck ? `${pausedUntil ? popupText("Resumes", "恢复时间") : popupText("Next catalog check", "下次检查")} ${nextCheck}` : "";
        this.setText("history-next", next);
        this.setHidden("history-next", !next);
        if (rateLimited) {
          const until = formatFutureTime(history.rateLimitedUntil);
          const attempt = history.consecutive429 > 0 ? (chinese ? `（第 ${history.consecutive429} 次）` : ` (attempt ${history.consecutive429})`) : "";
          this.setText(
            "history-rate",
            (chinese ? `触发限流${attempt}，重试时间 ${until ?? popupText("after Retry-After", "等待 Retry-After 指定的时间")}` : `Rate limited${attempt}; retry ${until ?? popupText("after Retry-After", "等待 Retry-After 指定的时间")}.`),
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
      // transient 401 would otherwise leave popupText("Sign-in needed", "需要登录") behind forever).
      const bannerOwnedElsewhere =
        blocked || status.needs_attention === true || status.capture_at_risk === true;
      if (!bannerOwnedElsewhere) {
        if (rateLimited || authRequired) {
          this.setText(
            "risk-banner",
            authRequired ? popupText("Sign-in needed: reload a ChatGPT tab.", "请登录后刷新 ChatGPT 标签页。") : popupText("Rate limited; history retries automatically.", "触发限流，稍后将自动重试。"),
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
          opening: popupText("Opening conversation", "正在打开会话"), syncing: popupText("Syncing conversation history", "正在同步会话历史"),
          waiting_visible: popupText("Show the scan window to resume", "请让扫描窗口可见以继续"),
          seeking_top: popupText("Finding the first message", "正在查找第一条消息"), scrolling: popupText("Scrolling and saving images", "正在滚动并保存图片"),
          saving: popupText("Confirming local delivery", "正在确认本地写入"), attachments: popupText("Saving thread attachments", "正在保存会话附件"), completed: popupText("Thread capture complete", "会话抓取完成"),
          partial: popupText("Thread captured with gaps", "会话抓取完成，部分缺失"), failed: popupText("Thread capture could not finish", "会话抓取未完成"),
          stopped: popupText("Thread capture stopped", "已停止抓取会话"),
        };
        const phase = String(capture.phase || "");
        const label = phases[phase] ?? popupText("Thread capture", "会话抓取");
        const name = stringField(capture, "title");
        this.setText("activity-title", label);
        const reason = stringField(capture, "reason");
        const detail = phase === "scrolling" || phase === "seeking_top"
          ? popupText("Leave the conversation tab open and avoid scrolling or navigating.", "请保持会话标签页打开，避免手动滚动或跳转。")
          : reason && reason !== "capture_stopped" ? errorText(reason) : "";
        this.setText("activity-detail", [name, detail].filter(Boolean).join(" · "));
        const images = numberField(capture, "images");
        const saved = numberField(capture, "savedImages");
        const pending = numberField(capture, "pendingAttachments");
        const failed = numberField(capture, "failedAttachments");
        const counts = [(chinese ? `已发现 ${numberField(capture, "messages")} 条消息` : `${numberField(capture, "messages")} messages seen`), (chinese ? `已保存 ${saved}/${images} 张内嵌图片` : `${saved}/${images} inline images saved`)];
        if (pending) counts.push((chinese ? `${pending} 个会话附件等待中` : `${pending} thread attachments waiting`));
        if (failed) counts.push((chinese ? `${failed} 个会话附件失败` : `${failed} thread attachments failed`));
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
        const label = current.kind === "catalog" ? popupText("Checking conversation list", "正在检查会话列表") :
          current.kind === "attachment" ? popupText("Downloading an attachment", "正在下载附件") : popupText("Syncing a conversation", "正在同步会话");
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
          note: popupText("Local quarantine export. May contain synthetic message text; treat as private archive data.", "本地隔离事件导出可能含有消息内容，请妥善保管。"),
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
              popupText("Delete the local quarantine copies? Export them first if you may need them.", "确认删除本地隔离副本？如需保留请先导出。"),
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
      this.setText("summary-title", popupText("Status unavailable", "状态不可用"));
      this.setText("summary-detail", popupText("Background did not answer.", "后台服务未响应。"));
      this.setText("history-state", popupText("Unavailable", "不可用"));
      const action = this.el("history-action");
      if (action) {
        action.textContent = popupText("Unavailable", "不可用");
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
        this.setText("history-state", popupText("Unavailable", "不可用"));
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
      this.setText("history-phase", statusText(history.phase));
      this.setText("history-auto", statusText(history.enabled ? "running (auto)" : "paused"));
      this.setText("history-discovered", String(history.discovered));
      this.setText(
        "history-progress",
        `${history.done} / ${history.queued}`,
      );
      this.setText(
        "history-budget",
        (chinese ? `${history.sessionCaptures}${history.sessionLimit === null ? "" : " / " + history.sessionLimit}（今日 ${history.usedToday}）` : `${history.sessionCaptures}${history.sessionLimit === null ? "" : " / " + history.sessionLimit} (today ${history.usedToday})`),
      );
      this.setText("history-last-success", statusText(history.lastSuccessAt ?? "never"));
      this.setText("history-last-error", statusText(history.lastError ?? "none"));
      if (history.consecutive429 > 0 || history.last429At !== null) {
        const endpoint = history.last429Endpoint ?? "unknown";
        const when = formatRelativeTime(history.last429At);
        const retryAfter = history.lastRetryAfter ? `, Retry-After ${history.lastRetryAfter}` : "";
        this.setText(
          "history-429",
          (chinese ? `连续 ${history.consecutive429} 次，共 ${history.total429} 次，上次 ${endpoint} ${when}${retryAfter}` : `consecutive ${history.consecutive429}, total ${history.total429}; last ${endpoint} ${when}${retryAfter}`),
        );
      } else {
        this.setText("history-429", statusText("none"));
      }
      const start = this.el("history-start");
      if (start) start.disabled = history.pausedReason === "rate_limited";
      const fullScan = this.el("history-full-scan");
      if (fullScan) {
        fullScan.disabled = history.pausedReason === "rate_limited" || history.fullScanActive ||
          this.baseStatus?.paired === false || this.baseStatus?.capture_enabled === false;
        fullScan.textContent = history.fullScanActive ? popupText("Full scan running…", "正在完整扫描…")
          : history.enabled ? popupText("Full scan", "完整扫描") : popupText("Enable sync and run full scan", "开启同步并完整扫描");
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
      this.setSyncResult(popupText("Queueing sync…", "正在加入同步队列…"));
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
          this.setSyncResult(response.queued === true ? (chinese ? `已加入队列 · ${title}` : `Queued ${title}`) : (chinese ? `已是最新 · ${title}` : `Up to date: ${title}`));
        } else {
          const reason = typeof response.reason === "string" ? response.reason : null;
          const code = typeof response.error_code === "string" ? response.error_code : null;
          if (
            reason === "not_found" ||
            reason === "not_discovered" ||
            code === "not_found" ||
            code === "not_discovered"
          ) {
            this.setSyncResult(popupText("Conversation not indexed yet.", "会话尚未建立索引。"));
          } else if (reason === "history_unavailable" || code === "history_unavailable") {
            this.setSyncResult(SYNC_HINT_UNAVAILABLE);
          } else {
            this.setSyncResult((chinese ? `历史同步失败（${reason ?? code ?? "unknown"}）。` : `History sync failed (${reason ?? code ?? "unknown"}).`));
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
      this.setSyncResult(popupText("Loading the full thread…", "正在加载完整会话…"));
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
          this.setSyncResult((chinese ? `已完整抓取会话 · ${title}` : `Captured full thread: ${title}`));
        } else {
          const reason = typeof response.reason === "string" ? response.reason : null;
          const code = typeof response.error_code === "string" ? response.error_code : null;
          if (reason === "not_indexed" || reason === "not_discovered") {
            this.setSyncResult(popupText("Conversation not indexed yet.", "会话尚未建立索引。"));
          } else if (reason === "history_unavailable" || code === "history_unavailable") {
            this.setSyncResult(SYNC_HINT_UNAVAILABLE);
          } else {
            const scrollError = reason === "thread_not_ready"
              ? popupText("The conversation did not finish loading. Open it and try again.", "会话未完成加载，请打开后重试。")
              : reason === "top_not_reached"
                ? popupText("Could not reach the top of the conversation. Try again from its tab.", "未能到达会话顶部，请在对应标签页重试。")
                : reason === "top_unverified"
                  ? popupText("Could not verify the first message. Let history sync finish, then try again.", "无法确认第一条消息，请等待历史同步结束后重试。")
                  : reason === "thread_changed"
                  ? popupText("The tab switched conversations before capture finished.", "抓取完成前标签页已切换到其他会话。")
                  : null;
            this.setSyncResult(scrollError ?? (chinese ? `会话抓取失败（${reason ?? code ?? "unknown"}）。` : `Full thread capture failed (${reason ?? code ?? "unknown"}).`));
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
        retry.textContent = popupText("Sync", "同步");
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
      this.setText("attachment-issue-summary", (chinese ? `附件问题（${assets.length}）` : `Attachment issues (${assets.length})`));
      const reasons: Record<string, string> = {
        file_access_unverified: popupText("Waiting for an access recheck", "等待重新检查访问权限"),
        file_auth_required: popupText("Waiting for refreshed ChatGPT sign-in (HTTP 401)", "等待重新登录 ChatGPT（HTTP 401）"),
        file_access_denied: popupText("ChatGPT denied access to this file (HTTP 403)", "ChatGPT 拒绝访问此文件（HTTP 403）"),
        file_not_found: popupText("ChatGPT could not find this file (HTTP 404)", "ChatGPT 找不到此文件（HTTP 404）"),
        file_gone: popupText("ChatGPT reports this file is gone (HTTP 410)", "ChatGPT 已移除此文件（HTTP 410）"),
        rate_limited: popupText("Waiting for the download cooldown (HTTP 429)", "等待下载限流解除（HTTP 429）"),
      };
      list.replaceChildren(...assets.map((asset) => {
        const row = doc.createElement!("li");
        const name = doc.createElement!("strong");
        const detail = doc.createElement!("div");
        detail.setAttribute?.("class", "meta");
        name.textContent = this.displayTitle(asset.displayName, popupText("Attachment", "附件"));
        const code = asset.lastError ?? "unknown";
        const linkStatus = /^download_link_http_(\d{3})$/.exec(code)?.[1];
        const reason = reasons[code] ?? (linkStatus ? (chinese ? `下载链接返回 HTTP ${linkStatus}` : `Download link returned HTTP ${linkStatus}`) : errorText(code));
        const retry = asset.status === "queued" && !reason.startsWith(popupText("Waiting", "等待")) ? popupText(" · Retry queued", " · 已安排重试") : "";
        const attempts = asset.attempts ? (chinese ? ` · 已尝试 ${asset.attempts} 次` : ` · ${asset.attempts} attempt${asset.attempts === 1 ? "" : "s"}`) : "";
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
        item.attempts > 0 ? (chinese ? `（已尝试 ${item.attempts} 次）` : ` (${item.attempts} attempt${item.attempts === 1 ? "" : "s"})`) : "";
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
            (chinese ? `已配对，账号范围 ${String(response.account_scope ?? "local-profile-1")}。` : `Paired — account scope ${String(response.account_scope ?? "local-profile-1")}.`),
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
            this.setActionError(errorCode, retryable > 0 ? (chinese ? `${retryable} 个待处理` : `${retryable} pending`) : undefined);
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
      localizePopup();
      startPopup({ document: doc, chrome: chromeCandidate });
    };
    if (doc.readyState === "loading" && typeof doc.addEventListener === "function") {
      doc.addEventListener("DOMContentLoaded", boot);
    } else {
      boot();
    }
  })();
}
