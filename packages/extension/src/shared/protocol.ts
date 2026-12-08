// Shared protocol constants, types, runtime validation and small helpers.
//
// Everything lives in one global namespace (`CCA`) because the MV3 extension is
// built without a bundler: TypeScript 7 removed --outFile and no bundler is
// available offline, so every source is a classic "namespace script" and
// scripts/build.mjs concatenates the compiled files per target.
//
// This file must not reference `chrome`/`document` at load time; it is safe to
// load in a bare Node VM for tests.
namespace CCA {
  /** Event envelope schema version. */
  export const SCHEMA_VERSION = 1;
  /** Extension version advertised in POST /v1/events. */
  export const EXTENSION_VERSION = "0.1.0";
  export const CONFIG_SCHEMA_VERSION = 1;
  export const OUTBOX_SCHEMA_VERSION = 1;

  /** chrome.storage.local keys (docs/11 §4). Content script may only read the
   *  capture_enabled/account_scope projection of the config key — never token. */
  export const STORAGE_KEY_CONFIG = "cca.config.v1";
  export const STORAGE_KEY_OUTBOX = "cca.outbox.v1";
  export const ALARM_NAME_FLUSH = "cca.flush";

  /** Local archive API is loopback-only; this is a local privacy boundary. */
  export const DEFAULT_SERVER_URL = "http://127.0.0.1:8765";
  export const DEFAULT_ACCOUNT_SCOPE = "local-profile-1";

  export const SOURCE_SYNTHETIC_DOM = "synthetic_dom";
  export const SOURCE_DOM_LIVE = "dom_live";
  export const SOURCE_HISTORY_API = "history_api";
  export const COMPLETENESS_VISIBLE = "visible_dom_only";

  /** Hard limits from the M1 contract. Tests may override a subset for speed. */
  export const LIMITS = {
    outboxMaxEntries: 2000,
    outboxMaxBytes: 8 * 1024 * 1024,
    outboxRiskRatio: 0.9,
    outboxRiskClearRatio: 0.8,
    outboxRejectedMax: 128,
    outboxRejectedMaxBytes: 1024 * 1024,
    batchMaxEvents: 50,
    batchMaxBytes: 512 * 1024,
    eventMaxBytes: 2 * 1024 * 1024,
    assetMaxBytes: 1024 * 1024 * 1024,
    retryBaseMs: 5000,
    retryCapMs: 5 * 60 * 1000,
    retryAfterCapMs: 10 * 60 * 1000,
    retryAfterDefaultMs: 60 * 1000,
    requestTimeoutMs: 8000,
    // Event batches are the only request whose server-side latency grows with
    // the number of conversations they touch; give them a wider budget so a
    // busy archive never fails the whole outbox drain.
    eventsTimeoutMs: 60 * 1000,
    debounceMs: 600,
    maxContentEventsPerMessage: 50,
  } as const;

  /** CDN address observed on a loaded inline ChatGPT image. */
  export function inlineImageUrl(value: unknown): string | null {
    if (typeof value !== "string" || value.length > 4096) return null;
    try {
      const url = new URL(value);
      return url.origin === "https://images.openai.com" && !url.username && !url.password
        ? url.origin + url.pathname + url.search : null;
    } catch {
      return null;
    }
  }

  export const INLINE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
  export const INLINE_IMAGE_MIME = /^image\/(?:jpeg|png|webp|gif|avif)$/;

  export function chatGptImageBlobUrl(value: string): boolean {
    return /^blob:https:\/\/chatgpt\.com\/[0-9a-f-]{36}$/i.test(value);
  }

  export type EventSource = typeof SOURCE_SYNTHETIC_DOM | typeof SOURCE_DOM_LIVE | typeof SOURCE_HISTORY_API;
  export type EventType = "conversation_observed" | "message_observed" | "asset_referenced";
  export type MessageRole = "user" | "assistant" | "system" | "unknown";
  export type StreamState = "streaming" | "settled" | "unknown";
  export type ContentKind = "text" | "markdown" | "unknown";
  export type Completeness = typeof COMPLETENESS_VISIBLE;
  export type AckStatus = "durable_accepted" | "duplicate" | "invalid" | "retryable_error";

  /** How the event was observed. Kept deliberately fixed for M1. */
  export interface Provenance {
    page_path: string;
    capture_method: "dom" | "api";
    adapter_id: string;
    extractor_version: string;
    selector_confidence: number;
    tab_session_id: string;
    page_visible: boolean;
    observed_client_at: string;
  }

  export interface ConversationObservedPayload {
    conversation_key: string;
    /** false = temporary/provisional conversation key. */
    stable: boolean;
    title: string | null;
    /** Previously used temporary keys; empty when never provisional. */
    aliases: string[];
    /**
     * M2.1: why a provisional→stable alias is safe. Missing means no alias was
     * asserted (legacy/ambiguous). Only shared stable message IDs are accepted
     * by the live extractor as promotion evidence, never text similarity.
     */
    promotion_evidence?: "shared_stable_message_ids" | "stable_message_id_upgrade";
    completeness: Completeness;
    visible_message_refs: string[];
    /** Previously visible, not visible now. Never a remote delete. */
    disappeared_message_refs: string[];
    warnings: string[];
  }

  export interface MessageObservedPayload {
    message_key: string;
    role: MessageRole;
    /** Always the complete currently visible text; never a delta. */
    text: string;
    content_kind: ContentKind;
    stream_state: StreamState;
    parent_key: string | null;
    /** Observation sequence for this message within this tab session, from 1. */
    sequence: number;
    completeness: Completeness;
    warnings: string[];
    /** M2 optional rich-text blocks; preserved in raw, not indexed. */
    structure?: unknown[];
  }

  export interface AssetReferencedPayload {
    asset_key: string;
    message_key: string;
    display_name: string | null;
    /** M2.4: safe, path-free suggested download name (raw only; bytes not implied). */
    suggested_filename?: string;
    mime_hint: string | null;
    byte_size_hint: number | null;
    /** M1 only ever registers references; bytes are verified by the archive service. */
    status: "referenced_only";
    origin_kind: "dom_reference" | "history_api_reference";
    completeness: Completeness;
    warnings: string[];
  }

  export type EventPayload =
    | ConversationObservedPayload
    | MessageObservedPayload
    | AssetReferencedPayload;

  /** docs/11 §1 event envelope. Unknown extra fields are preserved end-to-end. */
  export interface Envelope<P = EventPayload> {
    schema_version: number;
    event_id: string;
    source: EventSource;
    account_scope: string;
    event_type: string;
    observed_at: string;
    conversation_ref: string;
    message_ref: string | null;
    source_revision: string | null;
    payload: P;
    provenance: Provenance;
  }

  /** Stored config (docs/11 §4). The token is read/written by background only. */
  export interface CaptureConfig {
    schema_version: number;
    server_url: string;
    token: string | null;
    token_id: string | null;
    account_scope: string;
    capture_enabled: boolean;
    paired_at: string | null;
    client_name: string | null;
  }

  /** The only config projection the content script is allowed to see. */
  export interface ContentCaptureConfig {
    capture_enabled: boolean;
    account_scope: string;
  }

  export interface OutboxEntry {
    event: Envelope;
    enqueued_at: string;
    attempts: number;
    /** Epoch ms; sender only picks entries whose next_attempt_at <= now. */
    next_attempt_at: number;
    last_error_code: string | null;
  }

  export interface RejectedEntry {
    event_id: string;
    error_code: string;
    at: string;
    /** Full envelope retained for local export/reprocessing. */
    event?: Envelope;
    /** Exact non-envelope value for invalid-input diagnosis (rare). */
    raw?: unknown;
    bytes?: number;
  }

  export interface EnqueueItemResult {
    event_id: string;
    status: "queued" | "duplicate" | "quarantined" | "not_persisted";
    error_code?: string | null;
  }

  export interface OutboxPersistedStats {
    enqueued_total: number;
    durable_total: number;
    invalid_total: number;
    rejected_total: number;
    last_durable_at: string | null;
    last_error_code: string | null;
  }

  /** Persisted shape of cca.outbox.v1 (docs/11 §4). */
  export interface OutboxState {
    schema_version: number;
    seq: number;
    entries: OutboxEntry[];
    rejected: RejectedEntry[];
    capture_at_risk: boolean;
    paused: boolean;
    paused_reason: string | null;
    stats: OutboxPersistedStats;
  }

  export interface OutboxStats {
    pending: number;
    pending_bytes: number;
    rejected: number;
    rejected_total: number;
    rejected_bytes: number;
    rejected_limit_bytes: number;
    capture_at_risk: boolean;
    paused: boolean;
    last_durable_at: string | null;
    last_error_code: string | null;
    queue_limit: number;
    queue_bytes_limit: number;
    queue_used_ratio: number;
    rejected_limit: number;
    enqueued_total: number;
    durable_total: number;
    invalid_total: number;
  }

  export interface FlushSummary {
    attempted: number;
    sent: number;
    durable: number;
    duplicate: number;
    invalid: number;
    retryable: number;
    http_status: number | null;
    stopped: boolean;
    error_code: string | null;
    next_attempt_at: number | null;
  }

  export type AuthState = "unpaired" | "paired" | "action_required" | "error";

  /** M1.2: platform credential-isolation state. "blocked" means pairing/sending
   * are disabled because storage.local could not be restricted to trusted contexts. */
  export type SecurityState = "ok" | "blocked";

  /** M2: live-page adapter diagnostics. Never contains message bodies/URLs. */
  export type AdapterState =
    | "supported"
    | "partially_supported"
    | "unsupported_ui"
    | "adapter_error"
    | "untested";

  export interface AdapterStatus {
    id: string;
    version: string;
    state: AdapterState;
    recognized_page: boolean;
    message_count: number;
    unsupported_count: number;
    provisional_count: number;
    last_observation_at: string | null;
    error_count: number;
    last_error_code: string | null;
    completeness: "visible_dom_only";
    /** M2.3: content-free identity state for popup/diagnostic export. */
    identity_state?: "pending" | "stable" | "transitioning" | "ambiguous";
    identity_alias_emitted?: number;
    identity_alias_rejected?: number;
    identity_unresolved_scans?: number;
  }

  export interface SenderStatus {
    auth_state: AuthState;
    stopped: boolean;
    last_flush_at: string | null;
    last_http_status: number | null;
    last_error_code: string | null;
  }

  /** Popup-facing status; must never contain token or conversation content. */
  export interface PopupStatus {
    paired: boolean;
    server_url: string;
    client_name: string | null;
    account_scope: string;
    capture_enabled: boolean;
    pending: number;
    pending_bytes: number;
    rejected: number;
    rejected_bytes: number;
    capture_at_risk: boolean;
    paused: boolean;
    last_durable_at: string | null;
    last_error_code: string | null;
    last_flush_at: string | null;
    auth_state: AuthState;
    queue_limit: number;
    queue_used_ratio: number;
    /** M1.2: true when some observed work is not archived (quarantine/risk/security). */
    needs_attention: boolean;
    /** Stable reason codes for the popup and diagnostics (no message text). */
    risk_reasons: string[];
    /** M1.2: events the content script says are pending in page memory. */
    content_pending_events: number;
    security_state: SecurityState;
    security_error_code: string | null;
    /** M2: adapter diagnostics, null when no page adapter is reporting. */
    adapter: AdapterStatus | null;
  }

  /** -- runtime response shapes -------------------------------------------------
   * Deliberately declared loosely: the local archive service is a separate
   * component and unknown fields must never crash the extension. */
  export interface HttpResponseLike {
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    json(): Promise<unknown>;
    arrayBuffer?(): Promise<ArrayBuffer>;
    body?: ReadableStream<Uint8Array> | null;
  }
  export type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<HttpResponseLike>;

  // -- minimal chrome.* surface used by the extension -------------------------
  // Declared here instead of depending on @types/chrome (offline sandbox).
  export interface ChromeStorageAreaLike {
    get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys?: string | string[]): Promise<void>;
    /**
     * Chrome 102+: restrict storage.local reads/writes to trusted extension
     * contexts (popup/background), excluding content scripts.  Optional because
     * tests and older browsers may not provide it.
     */
    setAccessLevel?(options: { accessLevel: "TRUSTED_CONTEXTS" | "TRUSTED_AND_UNTRUSTED_CONTEXTS" }):
      | Promise<void>
      | void;
  }
  export interface ChromeStorageChangeLike {
    oldValue?: unknown;
    newValue?: unknown;
  }
  export interface ChromeStorageLike {
    session?: ChromeStorageAreaLike;
    local: ChromeStorageAreaLike;
    onChanged: {
      addListener(
        listener: (changes: Record<string, ChromeStorageChangeLike>, areaName: string) => void,
      ): void;
    };
  }
  export interface ChromeRuntimeSenderLike {
    id?: string;
    tab?: { id?: number };
    url?: string;
  }
  export type ChromeSendResponse = (response?: unknown) => void;
  export interface ChromeRuntimeMessageListener {
    (message: unknown, sender: ChromeRuntimeSenderLike, sendResponse: ChromeSendResponse): boolean | void;
  }
  export interface ChromeRuntimeLike {
    id?: string;
    onMessage: { addListener(listener: ChromeRuntimeMessageListener): void };
    sendMessage(message: unknown): Promise<unknown>;
    onInstalled?: { addListener(listener: (details: Record<string, unknown>) => void): void };
  }
  export interface ChromeAlarmLike {
    name: string;
  }
  export interface ChromeAlarmsLike {
    create(name: string, info: Record<string, unknown>): Promise<void> | void;
    clear(name?: string): Promise<boolean> | void;
    onAlarm: { addListener(listener: (alarm: ChromeAlarmLike) => void): void };
  }
  export interface ChromeActionLike {
    setBadgeText(details: { text: string; tabId?: number }): Promise<void> | void;
    setBadgeBackgroundColor(details: { color: string }): Promise<void> | void;
    setTitle?(details: { title: string }): Promise<void> | void;
  }
  /** Optional tabs surface used only to tell open content scripts that config changed. */
  export interface ChromeTabsLike {
    query(queryInfo: Record<string, unknown>): Promise<Array<{ id?: number }>> | Array<{ id?: number }>;
    sendMessage(tabId: number, message: unknown): Promise<unknown> | void;
  }
  export interface ChromeLike {
    storage: ChromeStorageLike;
    runtime: ChromeRuntimeLike;
    alarms: ChromeAlarmsLike;
    action?: ChromeActionLike;
    tabs?: ChromeTabsLike;
  }

  // -- small runtime helpers ---------------------------------------------------
  export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  export function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
  }

  export function isInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value);
  }

  /** Event IDs are used as filenames server-side: keep the charset strict. */
  export function isValidEventId(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value);
  }

  export function isMessageRef(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 512;
  }

  /**
   * Structural envelope validation used before an event is enqueued.
   * Unknown extra fields and unknown event types are accepted on purpose: the
   * local archive persists unknown events as raw data (docs/11 §1).
   */
  export function isEnvelope(value: unknown): value is Envelope {
    if (!isRecord(value)) return false;
    if (value.schema_version !== SCHEMA_VERSION) return false;
    if (!isValidEventId(value.event_id)) return false;
    if (value.source !== SOURCE_SYNTHETIC_DOM && value.source !== SOURCE_DOM_LIVE && value.source !== SOURCE_HISTORY_API) return false;
    if (!isNonEmptyString(value.account_scope) || value.account_scope.length > 128) return false;
    if (!isNonEmptyString(value.event_type) || value.event_type.length > 80) return false;
    if (!isValidIsoTimestamp(value.observed_at)) return false;
    if (!isNonEmptyString(value.conversation_ref) || value.conversation_ref.length > 512) return false;
    if (value.message_ref !== null && !isMessageRef(value.message_ref)) return false;
    if (value.source_revision !== null && typeof value.source_revision !== "string") return false;
    if (!isRecord(value.payload)) return false;
    if (!isRecord(value.provenance)) return false;

    const provenance = value.provenance;
    if (typeof provenance.page_path !== "string") return false;
    if (provenance.capture_method !== "dom" && provenance.capture_method !== "api") return false;
    if (!isNonEmptyString(provenance.adapter_id)) return false;
    if (!isNonEmptyString(provenance.extractor_version)) return false;
    if (
      typeof provenance.selector_confidence !== "number" ||
      !Number.isFinite(provenance.selector_confidence) ||
      provenance.selector_confidence < 0 ||
      provenance.selector_confidence > 1
    ) {
      return false;
    }
    if (!isNonEmptyString(provenance.tab_session_id)) return false;
    if (typeof provenance.page_visible !== "boolean") return false;
    if (!isValidIsoTimestamp(provenance.observed_client_at)) return false;

    const payload = value.payload;
    if (value.event_type === "conversation_observed") {
      if (value.message_ref !== null) return false;
      if (!isMessageRef(payload.conversation_key)) return false;
      if (typeof payload.stable !== "boolean") return false;
    } else if (value.event_type === "message_observed") {
      if (!isMessageRef(value.message_ref)) return false;
      if (!isMessageRef(payload.message_key)) return false;
      if (typeof payload.text !== "string") return false;
      if (!isRecord(payload)) return false;
    } else if (value.event_type === "asset_referenced") {
      if (!isMessageRef(value.message_ref)) return false;
      if (!isMessageRef(payload.asset_key)) return false;
      if (!isMessageRef(payload.message_key)) return false;
      if (payload.status !== "referenced_only") return false;
    }
    return true;
  }

  /** True only for loopback 127.0.0.1 HTTP URLs; never wildcard/remote hosts. */
  export function isLoopbackServerUrl(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
    if (!/^http:\/\/127\.0\.0\.1(:\d{1,5})?(\/[A-Za-z0-9._~%/+-]*)?$/.test(value)) return false;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") return false;
      if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
      if (parsed.port !== "") {
        const port = Number(parsed.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  export function normalizeServerUrl(value: unknown): string | null {
    if (!isLoopbackServerUrl(value)) return null;
    return value.replace(/\/+$/, "");
  }

  /** Deep copy of JSON-safe data (events/envelopes are always JSON-safe). */
  export function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}
