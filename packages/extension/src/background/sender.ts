// Single-flight batch sender. The background worker is the only component that
// holds the bearer token and contacts the local archive API.
//
// Semantics (docs/11 搂2.3/搂4):
//  - POST ${server_url}/v1/events with {schema_version, extension_version, events};
//  - 200 -> per-event results; unknown/missing result => retryable (never clear);
//  - 401/403 -> action_required, stop retrying, keep events;
//  - 429 -> honour Retry-After (capped at 10 minutes) and back off;
//  - 413 -> halve the batch and retry once;
//  - 5xx/network/timeout/malformed JSON -> retryable with persisted backoff;
//  - only durable_accepted/duplicate results clear the outbox.
namespace CCA {
  export interface AbortControllerLike {
    readonly signal: unknown;
    abort(): void;
  }
  export interface AbortControllerCtorLike {
    new (): AbortControllerLike;
  }

  export interface SenderEnv {
    outbox: Outbox;
    /** Returns the full background config (token allowed here). */
    getConfig: () => Promise<CaptureConfig | null> | CaptureConfig | null;
    fetch: FetchLike;
    now?: () => number;
    random?: () => number;
    setStatus?: (status: SenderStatus) => void;
    extensionVersion?: string;
    timeoutMs?: number;
    /** Wider timeout for the event-batch POST (defaults to `timeoutMs`). */
    eventsTimeoutMs?: number;
    maxEvents?: number;
    maxBytes?: number;
    AbortController?: AbortControllerCtorLike;
    setTimeout?: (handler: () => void, timeoutMs: number) => unknown;
    clearTimeout?: (handle: unknown) => void;
  }

  interface PostResult {
    response: HttpResponseLike | null;
    ackText?: string;
    error_code: string | null;
  }

  export class Sender {
    private readonly env: SenderEnv;
    private readonly timeoutMs: number;
    private readonly eventsTimeoutMs: number;
    private readonly maxEvents: number;
    private readonly maxBytes: number;
    private readonly extensionVersion: string;
    private inFlight: Promise<FlushSummary> | null;
    /** Set when flush() is called while a run is already in flight. */
    private wakeRequested: boolean;
    private status: SenderStatus;

    constructor(env: SenderEnv) {
      if (!env || !env.outbox) throw new Error("Sender requires an outbox");
      if (typeof env.fetch !== "function") throw new Error("Sender requires a fetch implementation");
      if (typeof env.getConfig !== "function") throw new Error("Sender requires getConfig");
      this.env = env;
      this.timeoutMs =
        typeof env.timeoutMs === "number" && env.timeoutMs > 0 ? env.timeoutMs : LIMITS.requestTimeoutMs;
      this.eventsTimeoutMs =
        typeof env.eventsTimeoutMs === "number" && env.eventsTimeoutMs > 0
          ? env.eventsTimeoutMs
          : this.timeoutMs;
      this.maxEvents =
        typeof env.maxEvents === "number" && env.maxEvents > 0 ? env.maxEvents : LIMITS.batchMaxEvents;
      this.maxBytes =
        typeof env.maxBytes === "number" && env.maxBytes > 0 ? env.maxBytes : LIMITS.batchMaxBytes;
      this.extensionVersion = env.extensionVersion ?? EXTENSION_VERSION;
      this.inFlight = null;
      this.wakeRequested = false;
      this.status = {
        auth_state: "unpaired",
        stopped: false,
        last_flush_at: null,
        last_http_status: null,
        last_error_code: null,
      };
    }

    private now(): number {
      return typeof this.env.now === "function" ? this.env.now() : Date.now();
    }

    getStatus(): SenderStatus {
      return { ...this.status };
    }

    /**
     * Flush the outbox until no immediately-sendable events remain.
     *
     * Concurrent callers share the current run, but they set `wakeRequested`:
     * events enqueued while a batch is on the wire must not wait for the next
     * alarm. The same flag also closes the tiny race between the last drain
     * check and clearing `inFlight`.
     */
    flush(): Promise<FlushSummary> {
      if (this.inFlight !== null) {
        this.wakeRequested = true;
        return this.inFlight;
      }
      const run = this.drain().then(
        (summary) => {
          this.inFlight = null;
          if (
            this.wakeRequested &&
            !summary.stopped &&
            summary.retryable === 0 &&
            summary.error_code !== "storage_write_failed"
          ) {
            this.wakeRequested = false;
            return this.flush().then((next) => this.mergeSummaries(summary, next));
          }
          return summary;
        },
        () => {
          this.inFlight = null;
          return this.makeSummary({ error_code: "internal_error" });
        },
      );
      this.inFlight = run;
      return run;
    }

    private async drain(): Promise<FlushSummary> {
      let total = this.makeSummary({});
      for (let loops = 0; loops < 50; loops += 1) {
        this.wakeRequested = false;
        const summary = await this.doFlush();
        total = this.mergeSummaries(total, summary);
        if (summary.stopped === true || summary.retryable > 0) break;
        if (summary.error_code === "storage_write_failed") break;
        // A successful batch may have been capped by batchMaxEvents/Bytes;
        // continue until an attempted=0 pass proves the eligible queue empty.
        if (summary.attempted === 0 && this.wakeRequested === false) break;
      }
      return total;
    }

    private mergeSummaries(a: FlushSummary, b: FlushSummary): FlushSummary {
      return {
        attempted: a.attempted + b.attempted,
        sent: a.sent + b.sent,
        durable: a.durable + b.durable,
        duplicate: a.duplicate + b.duplicate,
        invalid: a.invalid + b.invalid,
        retryable: a.retryable + b.retryable,
        http_status: b.http_status !== null ? b.http_status : a.http_status,
        stopped: a.stopped === true || b.stopped === true,
        error_code: b.error_code !== null ? b.error_code : a.error_code,
        next_attempt_at: b.next_attempt_at !== null ? b.next_attempt_at : a.next_attempt_at,
      };
    }

    /** Called after a successful pairing: clear action_required and resume. */
    async notifyPaired(): Promise<void> {
      this.status.auth_state = "paired";
      this.status.stopped = false;
      this.status.last_error_code = null;
      this.publish();
      await this.env.outbox.setPaused(false, "paired");
    }

    private publish(): void {
      if (typeof this.env.setStatus === "function") {
        try {
          this.env.setStatus(this.getStatus());
        } catch {
          // Status reporting must never break delivery.
        }
      }
    }

    private makeSummary(partial: Partial<FlushSummary>): FlushSummary {
      return {
        attempted: 0,
        sent: 0,
        durable: 0,
        duplicate: 0,
        invalid: 0,
        retryable: 0,
        http_status: null,
        stopped: false,
        error_code: null,
        next_attempt_at: null,
        ...partial,
      };
    }

    private async doFlush(): Promise<FlushSummary> {
      let config: CaptureConfig | null = null;
      try {
        config = await this.env.getConfig();
      } catch {
        this.status.auth_state = "error";
        this.status.last_error_code = "config_read_failed";
        this.publish();
        return this.makeSummary({ error_code: "config_read_failed" });
      }
      const token = config && typeof config.token === "string" && config.token.length > 0 ? config.token : null;
      if (!token) {
        this.status.auth_state = "unpaired";
        this.status.stopped = false;
        this.publish();
        return this.makeSummary({ error_code: "unpaired" });
      }
      if (this.status.stopped) {
        this.publish();
        return this.makeSummary({ stopped: true, error_code: this.status.last_error_code });
      }
      const serverUrl = normalizeServerUrl(config ? config.server_url : null);
      if (serverUrl === null) {
        this.status.auth_state = "error";
        this.status.stopped = true;
        this.status.last_error_code = "invalid_server_url";
        this.publish();
        return this.makeSummary({ stopped: true, error_code: "invalid_server_url" });
      }
      this.status.auth_state = "paired";

      const batch = await this.env.outbox.takeBatch({ maxEvents: this.maxEvents, maxBytes: this.maxBytes });
      if (batch.events.length === 0) {
        this.publish();
        return this.makeSummary({ next_attempt_at: batch.next_attempt_at });
      }

      const summary = await this.sendBatch(serverUrl, token, batch.events, batch.entries);
      this.status.last_flush_at = isoNow(this.now());
      this.publish();
      return summary;
    }

    private async sendBatch(
      serverUrl: string,
      token: string,
      events: Envelope[],
      entries: OutboxEntry[],
    ): Promise<FlushSummary> {
      let attemptEvents = events;
      let attemptEntries = entries;
      let posted = await this.postEvents(serverUrl, token, attemptEvents);

      if (posted.response === null) {
        return this.markRetryable(attemptEntries, posted.error_code ?? "network_error");
      }

      let response = posted.response;
      if (response.status === 413 && attemptEvents.length > 1) {
        // Contract: halve the batch and retry exactly once.
        const halved = Math.max(1, Math.floor(attemptEvents.length / 2));
        attemptEvents = attemptEvents.slice(0, halved);
        attemptEntries = attemptEntries.slice(0, halved);
        posted = await this.postEvents(serverUrl, token, attemptEvents);
        if (posted.response === null) {
          return this.markRetryable(attemptEntries, posted.error_code ?? "network_error");
        }
        response = posted.response;
      }

      const status = response.status;
      this.status.last_http_status = status;

      if (status === 200) {
        return this.handleAccepted(attemptEvents, attemptEntries, posted.ackText ?? "");
      }
      if (status === 401 || status === 403) {
        this.status.auth_state = "action_required";
        this.status.stopped = true;
        this.status.last_error_code = "action_required";
        await this.env.outbox.setPaused(true, "action_required");
        return this.makeSummary({
          http_status: status,
          stopped: true,
          error_code: "action_required",
          attempted: attemptEvents.length,
        });
      }
      if (status === 429) {
        const retryAfterMs = this.parseRetryAfter(response.headers);
        const summary = await this.markRetryable(attemptEntries, "rate_limited", retryAfterMs);
        return { ...summary, http_status: 429 };
      }
      if (status === 413) {
        // Even a single event exceeds the server body limit; keep it visible as
        // a retryable error rather than dropping data.
        const summary = await this.markRetryable(attemptEntries, "payload_too_large");
        return { ...summary, http_status: 413 };
      }
      if (status >= 500) {
        const summary = await this.markRetryable(attemptEntries, `http_${status}`);
        return { ...summary, http_status: status };
      }
      const summary = await this.markRetryable(attemptEntries, `http_${status}`);
      return { ...summary, http_status: status };
    }

    private async handleAccepted(
      events: Envelope[],
      entries: OutboxEntry[],
      text: string,
    ): Promise<FlushSummary> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return this.markRetryable(entries, "malformed_response");
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
        return this.markRetryable(entries, "malformed_response");
      }
      const resultsById = new Map<string, Record<string, unknown>>();
      for (const rawResult of parsed.results) {
        if (!isRecord(rawResult) || typeof rawResult.event_id !== "string") continue;
        if (!resultsById.has(rawResult.event_id)) resultsById.set(rawResult.event_id, rawResult);
      }
      const markResults: MarkResult[] = [];
      for (const entry of entries) {
        const result = resultsById.get(entry.event.event_id);
        if (!result) {
          markResults.push({
            event_id: entry.event.event_id,
            status: "retryable_error",
            error_code: "missing_result",
          });
          continue;
        }
        const resultStatus = typeof result.status === "string" ? result.status : "";
        const errorCode = typeof result.error_code === "string" ? result.error_code : null;
        if (resultStatus === "durable_accepted" || resultStatus === "duplicate") {
          markResults.push({ event_id: entry.event.event_id, status: resultStatus, error_code: null });
        } else if (resultStatus === "invalid") {
          markResults.push({
            event_id: entry.event.event_id,
            status: "invalid",
            error_code: errorCode ?? "invalid_payload",
          });
        } else {
          markResults.push({
            event_id: entry.event.event_id,
            status: "retryable_error",
            error_code: errorCode ?? "unknown_result_status",
          });
        }
      }
      const outcome = await this.env.outbox.markResults(markResults);
      if (!outcome.ok) {
        this.status.last_error_code = outcome.error_code ?? "storage_write_failed";
        return this.makeSummary({
          attempted: events.length,
          sent: events.length,
          http_status: 200,
          error_code: this.status.last_error_code,
        });
      }
      this.status.last_error_code = outcome.retryable > 0 ? "retryable_error" : null;
      return this.makeSummary({
        attempted: events.length,
        sent: events.length,
        durable: outcome.durable,
        duplicate: outcome.duplicate,
        invalid: outcome.invalid,
        retryable: outcome.retryable,
        http_status: 200,
        stopped: false,
        error_code: outcome.retryable > 0 ? "retryable_error" : null,
      });
    }

    /** Mark every entry retryable with a persisted exponential backoff. */
    private async markRetryable(
      entries: OutboxEntry[],
      errorCode: string,
      retryAfterMs?: number,
    ): Promise<FlushSummary> {
      this.status.last_error_code = errorCode;
      const results: MarkResult[] = entries.map((entry) => ({
        event_id: entry.event.event_id,
        status: "retryable_error",
        error_code: errorCode,
        retry_after_ms: retryAfterMs,
      }));
      const outcome = await this.env.outbox.markResults(results);
      return this.makeSummary({
        attempted: entries.length,
        retryable: outcome.ok ? outcome.retryable : Math.max(outcome.retryable, entries.length),
        http_status: null,
        stopped: false,
        error_code: outcome.ok ? errorCode : outcome.error_code ?? "storage_write_failed",
      });
    }

    private parseRetryAfter(headers: HttpResponseLike["headers"]): number {
      let raw: string | null = null;
      try {
        raw = headers.get("retry-after");
      } catch {
        raw = null;
      }
      if (typeof raw !== "string") return LIMITS.retryAfterDefaultMs;
      const trimmed = raw.trim();
      if (!/^\d+(\.\d+)?$/.test(trimmed)) return LIMITS.retryAfterDefaultMs;
      const seconds = Number(trimmed);
      if (!Number.isFinite(seconds) || seconds < 0) return LIMITS.retryAfterDefaultMs;
      return Math.min(Math.round(seconds * 1000), LIMITS.retryAfterCapMs);
    }

    /** One HTTP POST with an 8s AbortController timeout. Never throws. */
    private async postEvents(serverUrl: string, token: string, events: Envelope[]): Promise<PostResult> {
      const body = JSON.stringify({
        schema_version: SCHEMA_VERSION,
        extension_version: this.extensionVersion,
        events,
      });
      const AbortCtor = this.env.AbortController ?? (globalThis as unknown as { AbortController?: AbortControllerCtorLike }).AbortController;
      const controller = typeof AbortCtor === "function" ? new AbortCtor() : null;
      let timedOut = false;
      const timer = this.setTimer(() => {
        timedOut = true;
        if (controller) {
          try {
            controller.abort();
          } catch {
            // Abort after completion is harmless.
          }
        }
      }, this.eventsTimeoutMs);
      try {
        const init: Record<string, unknown> = {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body,
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
        };
        if (controller) init.signal = controller.signal;
        const response = await this.env.fetch(`${serverUrl}/v1/events`, init);
        if (!response || typeof response.status !== "number") {
          return { response: null, error_code: "malformed_response" };
        }
        if (response.status === 200) {
          try {
            return { response, ackText: await response.text(), error_code: null };
          } catch {
            return { response: null, error_code: timedOut ? "timeout" : "malformed_response" };
          }
        }
        return { response, error_code: null };
      } catch {
        return { response: null, error_code: timedOut ? "timeout" : "network_error" };
      } finally {
        this.clearTimer(timer);
      }
    }

    private setTimer(handler: () => void, timeoutMs: number): unknown {
      if (typeof this.env.setTimeout === "function") return this.env.setTimeout(handler, timeoutMs);
      return (globalThis as unknown as { setTimeout: (h: () => void, ms: number) => unknown }).setTimeout(
        handler,
        timeoutMs,
      );
    }

    private clearTimer(handle: unknown): void {
      if (handle === null || handle === undefined) return;
      try {
        if (typeof this.env.clearTimeout === "function") {
          this.env.clearTimeout(handle);
        } else {
          (globalThis as unknown as { clearTimeout: (h: unknown) => void }).clearTimeout(handle);
        }
      } catch {
        // Ignore timer cleanup races.
      }
    }
  }
}
