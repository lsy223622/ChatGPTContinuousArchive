// Persistent, ACK-gated outbox. This is the extension's durability core:
//
//  - events are persisted to chrome.storage.local BEFORE enqueue() returns ok;
//  - only durable_accepted / duplicate ACK results may remove an entry;
//  - invalid results move into a bounded quarantine (event_id + error_code kept);
//  - retryable results increment attempts and persist an exponential backoff;
//  - nothing is ever silently dropped: every rejection carries an error_code,
//    and hard capacity only rejects NEW events (never evicts old ones);
//  - storage write failure rolls back the in-memory state and returns
//    storage_write_failed so the content script can pause capture;
//  - all mutations are serialized (single writer) and restart-safe.
namespace CCA {
  export interface OutboxStorageLike {
    get(key: string): Promise<Record<string, unknown> | undefined>;
    set(key: string, value: unknown): Promise<void>;
  }

  export interface OutboxLimitOverrides {
    maxEntries?: number;
    maxBytes?: number;
    riskRatio?: number;
    riskClearRatio?: number;
    rejectedMax?: number;
    rejectedMaxBytes?: number;
    retryBaseMs?: number;
    retryCapMs?: number;
    retryAfterCapMs?: number;
    eventMaxBytes?: number;
    batchMaxEvents?: number;
    batchMaxBytes?: number;
  }

  export interface OutboxOptions {
    storage: OutboxStorageLike;
    key?: string;
    now?: () => number;
    random?: () => number;
    limits?: OutboxLimitOverrides;
  }

  export interface EnqueueOutcome {
    ok: boolean;
    queued: number;
    duplicates: number;
    rejected: number;
    results: EnqueueItemResult[];
    capture_at_risk: boolean;
    paused: boolean;
    error_code: string | null;
    pending: number;
    pending_bytes: number;
  }

  export interface OutboxBatch {
    events: Envelope[];
    entries: OutboxEntry[];
    bytes: number;
    /** Earliest epoch-ms at which a not-yet-eligible entry becomes retryable. */
    next_attempt_at: number | null;
  }

  export interface MarkResult {
    event_id: string;
    status: string;
    error_code?: string | null;
    retry_after_ms?: number;
  }

  export interface MarkOutcome {
    ok: boolean;
    applied: number;
    durable: number;
    duplicate: number;
    invalid: number;
    retryable: number;
    quarantine_overflow: number;
    error_code: string | null;
    capture_at_risk: boolean;
  }

  interface EffectiveLimits {
    maxEntries: number;
    maxBytes: number;
    riskRatio: number;
    riskClearRatio: number;
    rejectedMax: number;
    rejectedMaxBytes: number;
    retryBaseMs: number;
    retryCapMs: number;
    retryAfterCapMs: number;
    eventMaxBytes: number;
    batchMaxEvents: number;
    batchMaxBytes: number;
  }

  function numericLimit(candidate: number | undefined, fallback: number, min: number): number {
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= min
      ? Math.floor(candidate)
      : fallback;
  }

  function emptyStats(): OutboxPersistedStats {
    return {
      enqueued_total: 0,
      durable_total: 0,
      invalid_total: 0,
      rejected_total: 0,
      last_durable_at: null,
      last_error_code: null,
    };
  }

  function createEmptyState(): OutboxState {
    return {
      schema_version: OUTBOX_SCHEMA_VERSION,
      seq: 0,
      entries: [],
      rejected: [],
      capture_at_risk: false,
      paused: false,
      paused_reason: null,
      stats: emptyStats(),
    };
  }

  export class Outbox {
    private readonly storage: OutboxStorageLike;
    private readonly storageKey: string;
    private readonly now: () => number;
    private readonly random: () => number;
    private readonly limits: EffectiveLimits;
    private state: OutboxState;
    private stateBytes: number;
    /** Volatile error for the last failed persistence attempt (not durable). */
    private transientErrorCode: string | null;
    private loaded: boolean;
    private mutex: Promise<unknown>;

    constructor(options: OutboxOptions) {
      if (!options || !options.storage) throw new Error("Outbox requires a storage adapter");
      this.storage = options.storage;
      this.storageKey = options.key ?? STORAGE_KEY_OUTBOX;
      this.now = typeof options.now === "function" ? options.now : () => Date.now();
      this.random = typeof options.random === "function" ? options.random : Math.random;
      const overrides = options.limits ?? {};
      this.limits = {
        maxEntries: numericLimit(overrides.maxEntries, LIMITS.outboxMaxEntries, 1),
        maxBytes: numericLimit(overrides.maxBytes, LIMITS.outboxMaxBytes, 1),
        riskRatio:
          typeof overrides.riskRatio === "number" && overrides.riskRatio > 0 && overrides.riskRatio <= 1
            ? overrides.riskRatio
            : LIMITS.outboxRiskRatio,
        riskClearRatio:
          typeof overrides.riskClearRatio === "number" && overrides.riskClearRatio >= 0 && overrides.riskClearRatio <= 1
            ? overrides.riskClearRatio
            : LIMITS.outboxRiskClearRatio,
        rejectedMax: numericLimit(overrides.rejectedMax, LIMITS.outboxRejectedMax, 1),
        rejectedMaxBytes: numericLimit(
          overrides.rejectedMaxBytes,
          LIMITS.outboxRejectedMaxBytes,
          1024,
        ),
        retryBaseMs: numericLimit(overrides.retryBaseMs, LIMITS.retryBaseMs, 1),
        retryCapMs: numericLimit(overrides.retryCapMs, LIMITS.retryCapMs, 1),
        retryAfterCapMs: numericLimit(overrides.retryAfterCapMs, LIMITS.retryAfterCapMs, 1),
        eventMaxBytes: numericLimit(overrides.eventMaxBytes, LIMITS.eventMaxBytes, 1),
        batchMaxEvents: numericLimit(overrides.batchMaxEvents, LIMITS.batchMaxEvents, 1),
        batchMaxBytes: numericLimit(overrides.batchMaxBytes, LIMITS.batchMaxBytes, 1),
      };
      this.state = createEmptyState();
      this.stateBytes = 0;
      this.transientErrorCode = null;
      this.loaded = false;
      this.mutex = Promise.resolve();
    }

    /** Serialize every mutation through one promise chain (single writer). */
    private runExclusive<T>(task: () => Promise<T>): Promise<T> {
      const result = this.mutex.then(() => task());
      this.mutex = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }

    /** Load persisted state (idempotent, restart-safe). */
    load(): Promise<OutboxStats> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        return this.stats();
      });
    }

    private async ensureLoadedInternal(): Promise<void> {
      if (this.loaded) return;
      this.loaded = true;
      let raw: Record<string, unknown> | undefined;
      try {
        raw = await this.storage.get(this.storageKey);
      } catch {
        this.state = createEmptyState();
        this.state.paused = true;
        this.state.paused_reason = "outbox_unavailable";
        this.state.capture_at_risk = true;
        this.state.stats.last_error_code = "outbox_unavailable";
        this.stateBytes = 0;
        return;
      }
      if (raw === undefined || raw === null) {
        this.state = createEmptyState();
        this.stateBytes = 0;
        return;
      }
      const normalized = this.normalizeStoredState(raw);
      this.state = normalized.state;
      this.stateBytes = this.computeEntryBytes(this.state.entries);
      this.updateRiskState(this.state);
      if (normalized.corrupt) {
        this.state.paused = true;
        this.state.paused_reason = "outbox_corrupt";
        this.state.capture_at_risk = true;
        this.state.stats.last_error_code = "outbox_corrupt";
      }
    }

    private normalizeStoredState(raw: Record<string, unknown>): { state: OutboxState; corrupt: boolean } {
      let corrupt = false;
      const state = createEmptyState();
      if (!isRecord(raw) || raw.schema_version !== OUTBOX_SCHEMA_VERSION) {
        corrupt = true;
        return { state, corrupt };
      }
      state.seq = isInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0;
      const rawEntries = Array.isArray(raw.entries) ? raw.entries : [];
      const seenIds = new Set<string>();
      for (const rawEntry of rawEntries) {
        const entry = this.normalizeEntry(rawEntry);
        if (!entry) {
          corrupt = true;
          continue;
        }
        if (seenIds.has(entry.event.event_id)) {
          corrupt = true;
          continue;
        }
        seenIds.add(entry.event.event_id);
        state.entries.push(entry);
      }
      const rawRejected = Array.isArray(raw.rejected) ? raw.rejected : [];
      for (const rawRejectedEntry of rawRejected) {
        if (!isRecord(rawRejectedEntry)) {
          corrupt = true;
          continue;
        }
        if (state.rejected.length >= this.limits.rejectedMax) break;
        if (!isNonEmptyString(rawRejectedEntry.event_id) || !isNonEmptyString(rawRejectedEntry.error_code)) {
          corrupt = true;
          continue;
        }
        const retained = rawRejectedEntry.event;
        const retainedEvent = isEnvelope(retained) ? cloneJson(retained) : undefined;
        const retainedRaw =
          retainedEvent === undefined && rawRejectedEntry.raw !== undefined
            ? cloneJson(rawRejectedEntry.raw)
            : undefined;
        let bytes = isInteger(rawRejectedEntry.bytes) ? rawRejectedEntry.bytes : 0;
        if (bytes === 0) {
          try {
            bytes = utf8Length(JSON.stringify(retainedEvent ?? retainedRaw ?? null));
          } catch {
            bytes = 0;
          }
        }
        state.rejected.push({
          event_id: rawRejectedEntry.event_id,
          error_code: rawRejectedEntry.error_code,
          at: typeof rawRejectedEntry.at === "string" ? rawRejectedEntry.at : isoNow(this.now()),
          event: retainedEvent,
          raw: retainedRaw,
          bytes,
        });
      }
      state.capture_at_risk = raw.capture_at_risk === true;
      state.paused = raw.paused === true;
      state.paused_reason =
        typeof raw.paused_reason === "string" && raw.paused_reason.length > 0 ? raw.paused_reason : null;
      if (isRecord(raw.stats)) {
        const rawStats = raw.stats;
        state.stats = {
          enqueued_total: isInteger(rawStats.enqueued_total) ? rawStats.enqueued_total : 0,
          durable_total: isInteger(rawStats.durable_total) ? rawStats.durable_total : 0,
          invalid_total: isInteger(rawStats.invalid_total) ? rawStats.invalid_total : 0,
          rejected_total: isInteger(rawStats.rejected_total) ? rawStats.rejected_total : 0,
          last_durable_at: typeof rawStats.last_durable_at === "string" ? rawStats.last_durable_at : null,
          last_error_code: typeof rawStats.last_error_code === "string" ? rawStats.last_error_code : null,
        };
      }
      return { state, corrupt };
    }

    private normalizeEntry(raw: unknown): OutboxEntry | null {
      if (!isRecord(raw)) return null;
      const event = raw.event;
      if (!isEnvelope(event)) return null;
      return {
        event,
        enqueued_at: typeof raw.enqueued_at === "string" ? raw.enqueued_at : isoNow(this.now()),
        attempts: isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
        next_attempt_at:
          typeof raw.next_attempt_at === "number" && Number.isFinite(raw.next_attempt_at) && raw.next_attempt_at >= 0
            ? raw.next_attempt_at
            : 0,
        last_error_code: typeof raw.last_error_code === "string" ? raw.last_error_code : null,
      };
    }

    /** Enqueue a batch; persists first, then resolves. */
    enqueue(events: Envelope[]): Promise<EnqueueOutcome> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        const baseOutcome: EnqueueOutcome = {
          ok: false,
          queued: 0,
          duplicates: 0,
          rejected: 0,
          results: [],
          capture_at_risk: this.state.capture_at_risk,
          paused: this.state.paused,
          error_code: null,
          pending: this.state.entries.length,
          pending_bytes: this.stateBytes,
        };
        if (!Array.isArray(events) || events.length === 0) {
          return { ...baseOutcome, error_code: "invalid_request" };
        }
        // A corrupt/unavailable store must reject new events explicitly instead
        // of overwriting evidence or pretending to persist.
        if (this.state.paused && (this.state.paused_reason === "outbox_corrupt" || this.state.paused_reason === "outbox_unavailable")) {
          return {
            ...baseOutcome,
            error_code: "outbox_unavailable",
            results: events.map((event, index) => ({
              event_id:
                isRecord(event) && typeof event.event_id === "string" && isValidEventId(event.event_id)
                  ? event.event_id
                  : `invalid:${this.state.seq}:${index}`,
              status: "not_persisted",
              error_code: "outbox_unavailable",
            })),
          };
        }

        const next = cloneJson(this.state);
        const incoming = events as unknown[];
        let queued = 0;
        let duplicates = 0;
        let rejected = 0;
        let notPersisted = 0;
        let approximateBytes = this.stateBytes;
        const results: EnqueueItemResult[] = [];
        const existingIds = new Set<string>();
        const quarantinedIds = new Set<string>();
        for (const entry of next.entries) existingIds.add(entry.event.event_id);
        for (const entry of next.rejected) quarantinedIds.add(entry.event_id);

        for (let index = 0; index < incoming.length; index++) {
          const event = incoming[index];
          if (!isEnvelope(event)) {
            const fallbackId =
              isRecord(event) && typeof event.event_id === "string" && isValidEventId(event.event_id)
                ? event.event_id
                : `invalid:${next.seq}:${index}`;
            const stored = this.tryQuarantine(next, fallbackId, "invalid_event", event);
            if (stored) {
              rejected += 1;
              results.push({ event_id: fallbackId, status: "quarantined", error_code: "invalid_event" });
            } else {
              notPersisted += 1;
              results.push({ event_id: fallbackId, status: "not_persisted", error_code: "quarantine_full" });
            }
            continue;
          }
          const eventBytes = utf8Length(JSON.stringify(event));
          if (eventBytes > this.limits.eventMaxBytes) {
            const stored = this.tryQuarantine(next, event.event_id, "event_too_large", event);
            if (stored) {
              rejected += 1;
              results.push({ event_id: event.event_id, status: "quarantined", error_code: "event_too_large" });
            } else {
              notPersisted += 1;
              results.push({ event_id: event.event_id, status: "not_persisted", error_code: "quarantine_full" });
            }
            continue;
          }
          if (existingIds.has(event.event_id) || quarantinedIds.has(event.event_id)) {
            duplicates += 1;
            results.push({ event_id: event.event_id, status: "duplicate" });
            continue;
          }
          if (
            next.entries.length >= this.limits.maxEntries ||
            approximateBytes + eventBytes > this.limits.maxBytes
          ) {
            // Hard cap: preserve the full envelope in the bounded quarantine so
            // it can be exported/replayed, or report not_persisted so the
            // content script keeps the exact event and retries.
            const stored = this.tryQuarantine(next, event.event_id, "outbox_full", event);
            if (stored) {
              rejected += 1;
              results.push({ event_id: event.event_id, status: "quarantined", error_code: "outbox_full" });
            } else {
              notPersisted += 1;
              results.push({ event_id: event.event_id, status: "not_persisted", error_code: "quarantine_full" });
            }
            continue;
          }
          next.entries.push({
            event: cloneJson(event),
            enqueued_at: isoNow(this.now()),
            attempts: 0,
            next_attempt_at: 0,
            last_error_code: null,
          });
          existingIds.add(event.event_id);
          approximateBytes += eventBytes;
          queued += 1;
          results.push({ event_id: event.event_id, status: "queued" });
        }

        if (queued === 0 && rejected === 0 && duplicates === 0 && notPersisted === 0) {
          return { ...baseOutcome, ok: true, error_code: null };
        }

        next.seq += 1;
        next.stats.enqueued_total += queued;
        if (notPersisted > 0) {
          next.capture_at_risk = true;
          next.stats.last_error_code = "quarantine_full";
        } else if (rejected > 0) {
          next.stats.last_error_code = "events_quarantined";
        }
        const nextBytes = this.computeEntryBytes(next.entries);
        this.updateRiskState(next, nextBytes);
        if (notPersisted > 0) next.capture_at_risk = true;
        const persisted = await this.persist(next);
        if (!persisted) {
          // Keep the last durable in-memory state matching storage; do not
          // publish risk flags that were never written.
          this.transientErrorCode = "storage_write_failed";
          return {
            ...baseOutcome,
            capture_at_risk: this.state.capture_at_risk,
            paused: this.state.paused,
            error_code: "storage_write_failed",
            pending: this.state.entries.length,
            pending_bytes: this.stateBytes,
            results: results.map((result) => ({
              event_id: result.event_id,
              status: "not_persisted" as const,
              error_code: "storage_write_failed",
            })),
          };
        }
        this.transientErrorCode = null;
        this.state = next;
        this.stateBytes = nextBytes;
        return {
          ok: true,
          queued,
          duplicates,
          rejected,
          results,
          capture_at_risk: next.capture_at_risk,
          paused: next.paused,
          error_code: null,
          pending: next.entries.length,
          pending_bytes: nextBytes,
        };
      });
    }

    private quarantineBytes(state: OutboxState): number {
      let total = 0;
      for (const entry of state.rejected) {
        total += typeof entry.bytes === "number" ? entry.bytes : 0;
      }
      return total;
    }

    /** Store the complete rejected envelope within the bounded quarantine. */
    private tryQuarantine(
      state: OutboxState,
      eventId: string,
      errorCode: string,
      rawEvent?: unknown,
    ): boolean {
      let event: Envelope | undefined;
      let raw: unknown;
      let bytes = 0;
      try {
        event = isEnvelope(rawEvent) ? cloneJson(rawEvent) : undefined;
        raw = rawEvent !== undefined && !event ? cloneJson(rawEvent) : undefined;
        bytes = utf8Length(JSON.stringify(event ?? raw ?? null));
      } catch {
        event = undefined;
        raw = undefined;
        bytes = 0;
      }
      if (
        state.rejected.length >= this.limits.rejectedMax ||
        this.quarantineBytes(state) + bytes > this.limits.rejectedMaxBytes
      ) {
        state.stats.last_error_code = "quarantine_full";
        return false;
      }
      state.stats.rejected_total += 1;
      state.rejected.push({
        event_id: eventId,
        error_code: errorCode,
        at: isoNow(this.now()),
        event,
        raw,
        bytes,
      });
      return true;
    }

    /**
     * Snapshot entries eligible to send right now. Entries are NOT removed; only
     * markResults() with a durable/duplicate ACK removes them.
     */
    takeBatch(options?: { maxEvents?: number; maxBytes?: number }): Promise<OutboxBatch> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        const maxEvents = numericLimit(options && options.maxEvents, this.limits.batchMaxEvents, 1);
        const maxBytes = numericLimit(options && options.maxBytes, this.limits.batchMaxBytes, 1);
        const nowMs = this.now();
        const events: Envelope[] = [];
        const entries: OutboxEntry[] = [];
        let bytes = 0;
        let nextAttemptAt: number | null = null;
        if (this.state.paused && this.state.paused_reason === "outbox_corrupt") {
          return { events, entries, bytes: 0, next_attempt_at: null };
        }
        for (const entry of this.state.entries) {
          if (entry.next_attempt_at > nowMs) {
            if (nextAttemptAt === null || entry.next_attempt_at < nextAttemptAt) {
              nextAttemptAt = entry.next_attempt_at;
            }
            continue;
          }
          if (entries.length >= maxEvents) continue;
          const eventBytes = utf8Length(JSON.stringify(entry.event));
          if (entries.length > 0 && bytes + eventBytes > maxBytes) continue;
          events.push(cloneJson(entry.event));
          entries.push(cloneJson(entry));
          bytes += eventBytes;
        }
        return { events, entries, bytes, next_attempt_at: nextAttemptAt };
      });
    }

    /** Apply per-event ACK results. Only durable/duplicate are removed. */
    markResults(results: MarkResult[]): Promise<MarkOutcome> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        const outcome: MarkOutcome = {
          ok: false,
          applied: 0,
          durable: 0,
          duplicate: 0,
          invalid: 0,
          retryable: 0,
          quarantine_overflow: 0,
          error_code: null,
          capture_at_risk: this.state.capture_at_risk,
        };
        if (!Array.isArray(results) || results.length === 0) {
          return { ...outcome, ok: true };
        }
        const byId = new Map<string, MarkResult>();
        for (const result of results) {
          if (!isRecord(result) || !isNonEmptyString(result.event_id)) continue;
          if (!byId.has(result.event_id)) byId.set(result.event_id, result as unknown as MarkResult);
        }
        const next = cloneJson(this.state);
        const nowMs = this.now();
        const remaining: OutboxEntry[] = [];
        for (const entry of next.entries) {
          const result = byId.get(entry.event.event_id);
          if (!result) {
            remaining.push(entry);
            continue;
          }
          outcome.applied += 1;
          const status = typeof result.status === "string" ? result.status : "";
          const errorCode = typeof result.error_code === "string" && result.error_code.length > 0 ? result.error_code : null;
          if (status === "durable_accepted" || status === "duplicate") {
            if (status === "durable_accepted") outcome.durable += 1;
            else outcome.duplicate += 1;
            next.stats.durable_total += 1;
            next.stats.last_durable_at = isoNow(nowMs);
            next.stats.last_error_code = null;
            continue;
          }
          if (status === "invalid") {
            outcome.invalid += 1;
            next.stats.invalid_total += 1;
            const stored = this.tryQuarantine(
              next,
              entry.event.event_id,
              errorCode ?? "invalid_payload",
              entry.event,
            );
            if (stored) {
              continue;
            }
            // Quarantine is full: keep the full event in the outbox rather than
            // removing the only durable copy.  It remains visible as pending and
            // can be quarantined/exported after the user frees space.
            outcome.quarantine_overflow += 1;
            next.stats.rejected_total += 1;
            entry.attempts += 1;
            entry.next_attempt_at = nowMs + this.limits.retryCapMs;
            entry.last_error_code = "quarantine_full";
            next.stats.last_error_code = "quarantine_full";
            remaining.push(entry);
            continue;
          }
          // retryable_error, unknown or missing status: keep the event, back off.
          outcome.retryable += 1;
          entry.attempts += 1;
          const retryAfter = result.retry_after_ms;
          const delay =
            typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
              ? Math.min(Math.round(retryAfter), this.limits.retryAfterCapMs)
              : this.backoffDelayMs(entry.attempts);
          entry.next_attempt_at = nowMs + delay;
          entry.last_error_code = errorCode ?? (status === "retryable_error" ? "retryable_error" : "unknown_result_status");
          next.stats.last_error_code = entry.last_error_code;
          remaining.push(entry);
        }
        next.entries = remaining;
        next.seq += 1;
        const nextBytes = this.computeEntryBytes(next.entries);
        this.updateRiskState(next, nextBytes);
        const persisted = await this.persist(next);
        if (!persisted) {
          // Never forget an ACK we could not persist: keep entries so the next
          // flush resends the same event_id (server dedupes).
          this.transientErrorCode = "storage_write_failed";
          return {
            ...outcome,
            ok: false,
            error_code: "storage_write_failed",
            capture_at_risk: this.state.capture_at_risk,
          };
        }
        this.transientErrorCode = null;
        this.state = next;
        this.stateBytes = nextBytes;
        return {
          ...outcome,
          ok: true,
          capture_at_risk: next.capture_at_risk,
          error_code: null,
        };
      });
    }

    /** Persist the paused flag (e.g. action_required after 401/403). */
    setPaused(paused: boolean, reason?: string | null): Promise<boolean> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        const next = cloneJson(this.state);
        next.paused = paused === true;
        next.paused_reason = next.paused ? (typeof reason === "string" && reason.length > 0 ? reason : "paused") : null;
        next.seq += 1;
        const persisted = await this.persist(next);
        if (!persisted) {
          // Do not publish state that was not durably written: a worker restart
          // would otherwise appear to have accepted a pause that never existed.
          this.transientErrorCode = "storage_write_failed";
          return false;
        }
        this.transientErrorCode = null;
        this.state = next;
        return true;
      });
    }

    /** Persist the capture_at_risk advisory flag (quota pressure reported by content). */
    setCaptureAtRisk(atRisk: boolean): Promise<boolean> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        const next = cloneJson(this.state);
        next.capture_at_risk = atRisk === true;
        if (!next.capture_at_risk) {
          this.updateRiskState(next, this.computeEntryBytes(next.entries));
        }
        next.seq += 1;
        const persisted = await this.persist(next);
        if (!persisted) {
          this.transientErrorCode = "storage_write_failed";
          return false;
        }
        this.transientErrorCode = null;
        this.state = next;
        this.stateBytes = this.computeEntryBytes(this.state.entries);
        return true;
      });
    }

    /** Export the retained quarantine (full envelopes) for user inspection. */
    exportRejected(): Promise<{ ok: boolean; rejected: RejectedEntry[]; error_code: string | null }> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        return {
          ok: true,
          rejected: cloneJson(this.state.rejected),
          error_code: null,
        };
      });
    }

    /** Move recoverable quarantined envelopes back into the send queue. */
    retryRejected(): Promise<{ ok: boolean; moved: number; skipped: number; error_code: string | null }> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        const next = cloneJson(this.state);
        const remaining: RejectedEntry[] = [];
        let moved = 0;
        let skipped = 0;
        let approximateBytes = this.computeEntryBytes(next.entries);
        const existingIds = new Set<string>();
        for (const entry of next.entries) existingIds.add(entry.event.event_id);
        for (const rejected of next.rejected) {
          // Older quarantines may retain only a raw non-envelope value. A raw
          // envelope is still safe to revalidate and requeue.
          const event = rejected.event ?? (isEnvelope(rejected.raw) ? rejected.raw : undefined);
          if (!isEnvelope(event) || existingIds.has(event.event_id)) {
            if (isEnvelope(event) && existingIds.has(event.event_id)) {
              // Already queued under the same id: safe to drop the quarantine copy.
              skipped += 1;
              continue;
            }
            remaining.push(rejected);
            skipped += 1;
            continue;
          }
          const eventBytes = utf8Length(JSON.stringify(event));
          if (
            next.entries.length >= this.limits.maxEntries ||
            approximateBytes + eventBytes > this.limits.maxBytes
          ) {
            remaining.push(rejected);
            skipped += 1;
            continue;
          }
          next.entries.push({
            event: cloneJson(event),
            enqueued_at: isoNow(this.now()),
            attempts: 0,
            next_attempt_at: 0,
            last_error_code: "retried_from_quarantine",
          });
          existingIds.add(event.event_id);
          approximateBytes += eventBytes;
          moved += 1;
        }
        next.rejected = remaining;
        next.seq += 1;
        const nextBytes = this.computeEntryBytes(next.entries);
        this.updateRiskState(next, nextBytes);
        const persisted = await this.persist(next);
        if (!persisted) {
          return { ok: false, moved: 0, skipped: next.rejected.length, error_code: "storage_write_failed" };
        }
        this.state = next;
        this.stateBytes = nextBytes;
        return { ok: true, moved, skipped, error_code: null };
      });
    }

    /** Explicit local cleanup of the quarantine (user-initiated only). */
    clearRejected(): Promise<{ ok: boolean; cleared: number; error_code: string | null }> {
      return this.runExclusive(async () => {
        await this.ensureLoadedInternal();
        const next = cloneJson(this.state);
        const cleared = next.rejected.length;
        next.rejected = [];
        next.seq += 1;
        this.updateRiskState(next);
        const persisted = await this.persist(next);
        if (!persisted) {
          return { ok: false, cleared: 0, error_code: "storage_write_failed" };
        }
        this.state = next;
        this.stateBytes = this.computeEntryBytes(next.entries);
        return { ok: true, cleared, error_code: null };
      });
    }

    stats(): OutboxStats {
      const riskRatio =
        Math.max(
          this.state.entries.length / this.limits.maxEntries,
          this.stateBytes / this.limits.maxBytes,
        ) || 0;
      return {
        pending: this.state.entries.length,
        pending_bytes: this.stateBytes,
        rejected: this.state.rejected.length,
        rejected_total: this.state.stats.rejected_total,
        rejected_bytes: this.quarantineBytes(this.state),
        rejected_limit_bytes: this.limits.rejectedMaxBytes,
        capture_at_risk: this.state.capture_at_risk,
        paused: this.state.paused,
        last_durable_at: this.state.stats.last_durable_at,
        last_error_code: this.state.stats.last_error_code ?? this.transientErrorCode,
        queue_limit: this.limits.maxEntries,
        queue_bytes_limit: this.limits.maxBytes,
        queue_used_ratio: Math.min(1, Math.max(0, riskRatio)),
        rejected_limit: this.limits.rejectedMax,
        enqueued_total: this.state.stats.enqueued_total,
        durable_total: this.state.stats.durable_total,
        invalid_total: this.state.stats.invalid_total,
      };
    }

    isPausedForActionRequired(): boolean {
      return this.state.paused && this.state.paused_reason === "action_required";
    }

    /** Test/debug helper: deep copy of the persisted state. */
    debugState(): OutboxState {
      return cloneJson(this.state);
    }

    getLimits(): EffectiveLimits {
      return { ...this.limits };
    }

    private computeEntryBytes(entries: OutboxEntry[]): number {
      return utf8Length(JSON.stringify(entries));
    }

    private backoffDelayMs(attempts: number): number {
      const exponent = Math.min(Math.max(attempts - 1, 0), 20);
      const base = Math.min(this.limits.retryBaseMs * Math.pow(2, exponent), this.limits.retryCapMs);
      // Jitter stays within the cap: ±25% of the capped base delay.
      const jitter = 0.75 + this.random() * 0.5;
      return Math.max(1, Math.round(base * jitter));
    }

    /**
     * 90% risk threshold with hysteresis: set at >= 90%, clear only at <= 80%
     * so a nearly-full queue does not flap the at-risk banner.
     */
    private updateRiskState(state: OutboxState, bytesOverride?: number): void {
      const bytes = typeof bytesOverride === "number" ? bytesOverride : this.computeEntryBytes(state.entries);
      const ratio = Math.max(state.entries.length / this.limits.maxEntries, bytes / this.limits.maxBytes);
      if (!state.capture_at_risk && ratio >= this.limits.riskRatio) {
        state.capture_at_risk = true;
      } else if (state.capture_at_risk && ratio <= this.limits.riskClearRatio) {
        state.capture_at_risk = false;
      }
    }

    private async persist(next: OutboxState): Promise<boolean> {
      try {
        await this.storage.set(this.storageKey, cloneJson(next));
        return true;
      } catch {
        return false;
      }
    }
  }
}
