// Popup-facing status projection. This is the single place where background
// state becomes UI data; the token and any conversation content never pass
// through here (docs/11 §4: popup shows queue/health only, no token, no body).
namespace CCA {
  export interface StatusSources {
    config: CaptureConfig | null;
    stats: OutboxStats;
    sender: SenderStatus;
    /** At-risk flag reported by the content script (cca.capture.risk). */
    captureRisk?: boolean;
    /** Pending-in-page count reported by the content script, if known. */
    contentPendingEvents?: number;
    /** M1.2 credential-isolation state. */
    securityState?: SecurityState;
    securityErrorCode?: string | null;
    /** M2 adapter diagnostics. */
    adapter?: AdapterStatus | null;
  }

  export function createDefaultConfig(): CaptureConfig {
    return {
      schema_version: CONFIG_SCHEMA_VERSION,
      server_url: DEFAULT_SERVER_URL,
      token: null,
      token_id: null,
      account_scope: DEFAULT_ACCOUNT_SCOPE,
      capture_enabled: false,
      paired_at: null,
      client_name: null,
    };
  }

  /** Defensive normalization of whatever is stored under cca.config.v1. */
  export function normalizeConfig(raw: unknown): CaptureConfig {
    const config = createDefaultConfig();
    if (!isRecord(raw)) return config;
    if (isLoopbackServerUrl(raw.server_url)) config.server_url = normalizeServerUrl(raw.server_url) ?? DEFAULT_SERVER_URL;
    if (typeof raw.token === "string" && raw.token.length > 0) config.token = raw.token;
    if (typeof raw.token_id === "string" && raw.token_id.length > 0) config.token_id = raw.token_id;
    if (typeof raw.account_scope === "string" && raw.account_scope.length > 0 && raw.account_scope.length <= 128) {
      config.account_scope = raw.account_scope;
    }
    config.capture_enabled = raw.capture_enabled === true;
    if (typeof raw.paired_at === "string") config.paired_at = raw.paired_at;
    if (typeof raw.client_name === "string" && raw.client_name.length > 0) config.client_name = raw.client_name;
    return config;
  }

  /**
   * Whitelisted popup projection. Fields are explicit: adding a field to the
   * background config does NOT leak it to the popup automatically.
   */
  export function buildStatus(sources: StatusSources): PopupStatus {
    const config = sources.config;
    const stats = sources.stats;
    const sender = sources.sender;
    const paired = Boolean(config && typeof config.token === "string" && config.token.length > 0);
    const securityState: SecurityState = sources.securityState === "blocked" ? "blocked" : "ok";
    const contentPendingEvents =
      typeof sources.contentPendingEvents === "number" &&
      Number.isFinite(sources.contentPendingEvents) &&
      sources.contentPendingEvents > 0
        ? Math.floor(sources.contentPendingEvents)
        : 0;
    const captureAtRisk = stats.capture_at_risk || sources.captureRisk === true;
    // A quarantined event is durably local but NOT archived.  Pending count alone
    // is normal transient work and must not be presented as a severe failure.
    const riskReasons: string[] = [];
    if (stats.rejected > 0) riskReasons.push("quarantined_not_archived");
    if (captureAtRisk) riskReasons.push("capture_at_risk");
    if (contentPendingEvents > 0) riskReasons.push("content_pending_not_persisted");
    if (securityState === "blocked") riskReasons.push("security_blocked");
    return {
      paired,
      server_url:
        config && isLoopbackServerUrl(config.server_url)
          ? normalizeServerUrl(config.server_url) ?? DEFAULT_SERVER_URL
          : DEFAULT_SERVER_URL,
      client_name: config && typeof config.client_name === "string" ? config.client_name : null,
      account_scope:
        config && typeof config.account_scope === "string" && config.account_scope.length > 0
          ? config.account_scope
          : DEFAULT_ACCOUNT_SCOPE,
      capture_enabled: Boolean(config && config.capture_enabled === true),
      pending: stats.pending,
      pending_bytes: stats.pending_bytes,
      rejected: stats.rejected,
      rejected_bytes: stats.rejected_bytes,
      capture_at_risk: captureAtRisk,
      paused: stats.paused,
      last_durable_at: stats.last_durable_at,
      last_error_code:
        sources.securityErrorCode ??
        sender.last_error_code ??
        stats.last_error_code,
      last_flush_at: sender.last_flush_at,
      auth_state: paired ? sender.auth_state : "unpaired",
      queue_limit: stats.queue_limit,
      queue_used_ratio: stats.queue_used_ratio,
      needs_attention: riskReasons.length > 0,
      risk_reasons: riskReasons,
      content_pending_events: contentPendingEvents,
      security_state: securityState,
      security_error_code: sources.securityErrorCode ?? null,
      adapter: sources.adapter ?? null,
    };
  }
}
