// Pure-ish extraction state machine: turns a PageSnapshot (adapter output) into
// §1 event envelopes. All mutation of "what did we already emit" state lives
// here so the observer only has to debounce/mutation-plumb.
//
// Rules encoded here:
//  - every message event carries the complete current visible text, never a delta;
//  - each observation gets an increasing per-message sequence;
//  - a conversation_observed event is emitted before messages/assets when the
//    conversation identity/title/visible-ref set changes, and it carries
//    disappeared_message_refs instead of ever emitting a delete;
//  - provisional conversation keys become aliases once a stable key appears;
//    unrelated conversations are never merged;
//  - completeness is fixed to visible_dom_only.
namespace CCA {
  export interface ExtractorContext {
    accountScope: string;
    source: EventSource;
    tabSessionId: string;
    now: () => number;
    ulid?: (nowMs?: number, random?: () => number) => string;
    extractorVersion?: string;
    adapterId?: string;
  }

  export interface ObserveOptions {
    pageVisible?: boolean;
    nowMs?: number;
  }

  interface MessageStateRecord {
    sequence: number;
    fingerprint: string;
    /** Content-only fingerprint: excludes message key and stream state. */
    contentFingerprint: string;
    /** Opaque DOM-node token from the adapter (not archived). */
    domToken: string;
    /** True when the observed message key came from the page, not a provisional key. */
    stable: boolean;
  }

  interface ConversationStateRecord {
    conversationKey: string;
    stable: boolean;
    aliases: string[];
    title: string | null;
    pagePath: string | null;
    visibleRefs: string[];
    /** Opaque per-message DOM-node tokens from the accepted observation. */
    domTokens: string[];
  }

  function structureFingerprint(structure: MessageBlock[] | undefined): string {
    return structure !== undefined && structure.length > 0 ? JSON.stringify(structure) : "";
  }

  /** Deterministic change-detection key for one visible message. */
  export function messageFingerprint(message: MessageSnapshot): string {
    return fingerprint([
      message.messageKey,
      message.role,
      message.text,
      message.streamState,
      message.parentKey === null ? "" : message.parentKey,
      message.contentKind,
      structureFingerprint(message.structure),
    ]);
  }

  /** Content-only fingerprint (no key/DOM state), used for identity-upgrade evidence. */
  export function messageContentFingerprint(message: MessageSnapshot): string {
    return fingerprint([
      message.role,
      message.text,
      message.parentKey === null ? "" : message.parentKey,
      message.contentKind,
      structureFingerprint(message.structure),
    ]);
  }

  function assetFingerprint(asset: AssetSnapshot): string {
    return fingerprint([
      asset.assetKey,
      asset.displayName === null ? "" : asset.displayName,
      asset.mimeHint === null ? "" : asset.mimeHint,
      asset.byteSizeHint === null ? "" : String(asset.byteSizeHint),
    ]);
  }

  /**
   * Fingerprint reconstructed from an event payload. Used when an observation
   * is committed only after the background confirms durable enqueue.
   */
  function messageFingerprintFromPayload(payload: MessageObservedPayload): string {
    return fingerprint([
      payload.message_key,
      payload.role,
      payload.text,
      payload.stream_state,
      payload.parent_key === null ? "" : payload.parent_key,
      payload.content_kind,
      payload.structure && payload.structure.length > 0 ? JSON.stringify(payload.structure) : "",
    ]);
  }

  function messageContentFingerprintFromPayload(payload: MessageObservedPayload): string {
    return fingerprint([
      payload.role,
      payload.text,
      payload.parent_key === null ? "" : payload.parent_key,
      payload.content_kind,
      payload.structure && payload.structure.length > 0 ? JSON.stringify(payload.structure) : "",
    ]);
  }

  function assetFingerprintFromPayload(payload: AssetReferencedPayload): string {
    return fingerprint([
      payload.asset_key,
      payload.display_name === null ? "" : payload.display_name,
      payload.mime_hint === null ? "" : payload.mime_hint,
      payload.byte_size_hint === null ? "" : String(payload.byte_size_hint),
    ]);
  }

  function sameStringList(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function uniqueStrings(values: string[]): string[] {
    const seen: Record<string, boolean> = {};
    const out: string[] = [];
    for (const value of values) {
      if (!seen[value]) {
        seen[value] = true;
        out.push(value);
      }
    }
    return out;
  }

  export class Extractor {
    private readonly context: ExtractorContext;
    private conversation: ConversationStateRecord | null;
    /** key: conversationKey + "\u0000" + messageKey */
    private messageStates: Record<string, MessageStateRecord>;
    /** key: conversationKey + "\u0000" + messageKey + "\u0000" + assetKey */
    private assetStates: Record<string, string>;
    /** Event-id → opaque DOM/message evidence, committed only with the event. */
    private pendingDomTokens: Record<string, string>;
    private pendingContentFingerprints: Record<string, string>;
    private pendingConversationDomTokens: Record<string, string[]>;
    private identityState: "pending" | "stable" | "transitioning" | "ambiguous";
    private aliasEmittedCount: number;
    private aliasRejectedCount: number;
    private unresolvedScans: number;

    constructor(context: ExtractorContext) {
      this.context = context;
      this.conversation = null;
      this.messageStates = {};
      this.assetStates = {};
      this.pendingDomTokens = {};
      this.pendingContentFingerprints = {};
      this.pendingConversationDomTokens = {};
      this.identityState = "pending";
      this.aliasEmittedCount = 0;
      this.aliasRejectedCount = 0;
      this.unresolvedScans = 0;
    }

    reset(): void {
      this.conversation = null;
      this.messageStates = {};
      this.assetStates = {};
      this.pendingDomTokens = {};
      this.pendingContentFingerprints = {};
      this.pendingConversationDomTokens = {};
      this.identityState = "pending";
      this.aliasEmittedCount = 0;
      this.aliasRejectedCount = 0;
      this.unresolvedScans = 0;
    }

    /** Content-free identity diagnostics for popup/export. */
    getIdentityDiagnostics(): {
      state: "pending" | "stable" | "transitioning" | "ambiguous";
      alias_emitted: number;
      alias_rejected: number;
      unresolved_scans: number;
    } {
      return {
        state: this.identityState,
        alias_emitted: this.aliasEmittedCount,
        alias_rejected: this.aliasRejectedCount,
        unresolved_scans: this.unresolvedScans,
      };
    }

    getConversationState(): ConversationStateRecord | null {
      return this.conversation === null ? null : { ...this.conversation, visibleRefs: [...this.conversation.visibleRefs] };
    }

    /** Current visible refs as of the last observe() call (for tests/status). */
    getVisibleRefs(): string[] {
      return this.conversation === null ? [] : [...this.conversation.visibleRefs];
    }

    /**
     * Observe one complete page snapshot and return every envelope that changed.
     * Envelope order: conversation_observed first (if any), then message events
     * in DOM order with that message's changed asset references after it.
     */
    observe(page: PageSnapshot, options?: ObserveOptions): Envelope[] {
      const observedMs =
        options && typeof options.nowMs === "number" ? options.nowMs : this.context.now();
      const observedAt = isoNow(observedMs);
      const pageVisible = options && typeof options.pageVisible === "boolean" ? options.pageVisible : true;
      const nextKey = page.conversation.conversationKey;
      const nextStable = page.conversation.stable;
      const previous = this.conversation;
      if (page.domConversationMismatch === true) {
        this.identityState = "ambiguous";
        this.aliasRejectedCount += 1;
        this.unresolvedScans += 1;
        return [];
      }
      if (page.messages.length === 0 && (!nextStable ||
          (this.context.source === SOURCE_DOM_LIVE && !page.conversation.title?.trim()))) {
        this.identityState = "pending";
        return [];
      }
      this.identityState = nextStable ? "stable" : "pending";

      const events: Envelope[] = [];
      const visibleRefs = page.messages.map((message) => message.messageKey);
      let aliases: string[] = [];
      let promotionEvidence: ConversationObservedPayload["promotion_evidence"];
      let conversationChanged = false;
      let disappeared: string[] = [];

      if (previous === null) {
        conversationChanged = true;
      } else if (previous.conversationKey !== nextKey) {
        conversationChanged = true;
        const sameDom = this.sameDomOwnership(previous, page);
        if (
          this.context.source === SOURCE_DOM_LIVE &&
          sameDom &&
          !(!previous.stable && nextStable)
        ) {
          // A URL/key change while the old DOM is still present is not proof of
          // a new conversation. This applies to stable→stable and
          // stable→pending as well as pending→stable. Wait for real DOM
          // replacement or a pending→stable promotion with evidence.
          this.identityState = "ambiguous";
          this.aliasRejectedCount += 1;
          this.unresolvedScans += 1;
          return [];
        }
        if (!previous.stable && nextStable) {
          const sharedStable = this.sharedStableMessageRefs(previous, page);
          if (this.context.source !== SOURCE_DOM_LIVE) {
            // Synthetic fixtures expose deterministic message identities.
            if (sharedStable.length > 0) {
              aliases = uniqueStrings([...previous.aliases, previous.conversationKey]);
              promotionEvidence = "shared_stable_message_ids";
            }
          } else {
            const newStableMessage = this.hasNewStableMessage(previous, page);
            const identifierUpgrade = this.isStableMessageIdUpgrade(previous, page);
            if (sharedStable.length > 0) {
              // Continuity of a stable message ID is useful, but not enough when
              // the DOM is unchanged and only stream state/text changed. Require
              // either new stable content or a changed DOM generation.
              if (newStableMessage || !sameDom) {
                aliases = uniqueStrings([...previous.aliases, previous.conversationKey]);
                promotionEvidence = "shared_stable_message_ids";
                this.identityState = "stable";
                this.aliasEmittedCount += 1;
              } else {
                this.identityState = "ambiguous";
                this.aliasRejectedCount += 1;
                this.unresolvedScans += 1;
                return [];
              }
            } else if (identifierUpgrade) {
              // Same rendered node(s), stable IDs appeared, content unchanged:
              // an ID upgrade, not a new conversation.
              aliases = uniqueStrings([...previous.aliases, previous.conversationKey]);
              promotionEvidence = "stable_message_id_upgrade";
              this.identityState = "stable";
              this.aliasEmittedCount += 1;
            } else if (!sameDom) {
              // The old DOM has been replaced: this is an independent stable
              // conversation, not an alias of the pending one.
              aliases = [];
              this.aliasRejectedCount += 1;
              this.identityState = "stable";
            } else {
              // URL-only transition, stale old DOM, or state-only change. Do not
              // commit old content to the new conversation.
              this.identityState = "ambiguous";
              this.aliasRejectedCount += 1;
              this.unresolvedScans += 1;
              return [];
            }
          }
        }
      } else {
        const previousRefs = previous.visibleRefs;
        for (const ref of previousRefs) {
          if (visibleRefs.indexOf(ref) === -1) {
            disappeared.push(ref);
            // No state mutation here: disappearance is only committed when the
            // conversation event is durably enqueued.  A reappearing unchanged
            // message is already archived; a changed one has a new fingerprint.
          }
        }
        const refsChanged = !sameStringList(previousRefs, visibleRefs);
        conversationChanged =
          refsChanged ||
          previous.stable !== nextStable ||
          previous.title !== page.conversation.title ||
          previous.pagePath !== page.pagePath ||
          disappeared.length > 0;
        aliases = previous.aliases.slice();
      }

      if (conversationChanged) {
        const conversationWarnings = page.warnings.slice();
        if (disappeared.length > 0) conversationWarnings.push("virtualized_list_possible");
        if (
          previous !== null &&
          previous.conversationKey !== nextKey &&
          !previous.stable &&
          nextStable &&
          aliases.length === 0
        ) {
          conversationWarnings.push("provisional_conversation_unresolved");
        }
        const conversationPayload: ConversationObservedPayload = {
          conversation_key: nextKey,
          stable: nextStable,
          title: page.conversation.title,
          aliases: aliases.slice(),
          completeness: COMPLETENESS_VISIBLE,
          visible_message_refs: visibleRefs.slice(),
          disappeared_message_refs: disappeared.slice(),
          warnings: uniqueStrings(conversationWarnings),
        };
        if (promotionEvidence !== undefined) {
          conversationPayload.promotion_evidence = promotionEvidence;
        }
        const conversationEvent = this.buildEnvelope(
          "conversation_observed",
          observedAt,
          observedMs,
          nextKey,
          null,
          conversationPayload,
          page,
          pageVisible,
        );
        this.pendingConversationDomTokens[conversationEvent.event_id] =
          page.messages.map((message) => message.domToken ?? "");
        events.push(conversationEvent);
      }

      let stateConversationKey = nextKey;
      if (
        previous !== null &&
        previous.conversationKey !== nextKey &&
        !previous.stable &&
        nextStable &&
        aliases.indexOf(previous.conversationKey) >= 0
      ) {
        // Message state is still stored under the provisional key until this
        // upgrade conversation event is durably applied.
        stateConversationKey = previous.conversationKey;
      }

      for (let index = 0; index < page.messages.length; index++) {
        const message = page.messages[index];
        const stateKey = this.messageStateKey(stateConversationKey, message.messageKey);
        const stableStateKey = this.messageStateKey(nextKey, message.messageKey);
        const previousMessage =
          this.messageStates[stateKey] ?? this.messageStates[stableStateKey];
        const nextFingerprint = messageFingerprint(message);
        if (previousMessage && previousMessage.fingerprint === nextFingerprint) {
          // Unchanged text/state: still emit newly attached/changed assets below.
          this.emitChangedAssets(
            events,
            page,
            nextKey,
            stateConversationKey,
            message,
            observedAt,
            observedMs,
            pageVisible,
          );
          continue;
        }
        const sequence = previousMessage ? previousMessage.sequence + 1 : 1;
        // Do NOT advance messageStates here: the caller commits it only after
        // the background reports durable enqueue for this event_id.

        const messageWarnings = message.warnings.slice();
        if (!message.stable) messageWarnings.push("provisional_message_key");
        const payload: MessageObservedPayload = {
          message_key: message.messageKey,
          role: message.role,
          text: message.text,
          content_kind: message.contentKind,
          stream_state: message.streamState,
          parent_key: message.parentKey,
          sequence,
          completeness: COMPLETENESS_VISIBLE,
          warnings: uniqueStrings(messageWarnings),
        };
        if (message.structure && message.structure.length > 0) {
          payload.structure = message.structure;
        }
        events.push(
          this.buildMessageEnvelope(
            page,
            observedAt,
            observedMs,
            nextKey,
            message,
            payload,
            pageVisible,
          ),
        );
        this.emitChangedAssets(
          events,
          page,
          nextKey,
          stateConversationKey,
          message,
          observedAt,
          observedMs,
          pageVisible,
        );
      }

      return events;
    }

    /**
     * Commit observation state only for events the background confirmed as
     * durably enqueued (queued/duplicate/quarantined).  Failed events are
     * retried by CaptureEngine with the same event ids; their state must remain
     * "not observed" so the retry can still be produced.
     */
    applyAccepted(
      events: Envelope[],
      acceptedEventIds: Record<string, boolean>,
    ): void {
      for (let index = 0; index < events.length; index++) {
        const event = events[index];
        if (!acceptedEventIds[event.event_id]) continue;
        if (event.event_type === "conversation_observed") {
          const payload = event.payload as ConversationObservedPayload;
          const previous = this.conversation;
          if (
            previous !== null &&
            previous.conversationKey !== payload.conversation_key
          ) {
            if (
              !previous.stable &&
              payload.stable &&
              payload.aliases.indexOf(previous.conversationKey) >= 0
            ) {
              this.migrateMessageState(
                previous.conversationKey,
                payload.conversation_key,
              );
            } else {
              this.dropConversationState(previous.conversationKey);
            }
          }
          this.conversation = {
            conversationKey: payload.conversation_key,
            stable: payload.stable,
            aliases: payload.aliases.slice(),
            title: payload.title,
            pagePath: event.provenance.page_path,
            visibleRefs: payload.visible_message_refs.slice(),
            domTokens: (this.pendingConversationDomTokens[event.event_id] ?? []).slice(),
          };
          delete this.pendingConversationDomTokens[event.event_id];
        } else if (event.event_type === "message_observed") {
          const payload = event.payload as MessageObservedPayload;
          this.messageStates[this.messageStateKey(event.conversation_ref, payload.message_key)] = {
            sequence: payload.sequence,
            fingerprint: messageFingerprintFromPayload(payload),
            contentFingerprint: messageContentFingerprintFromPayload(payload),
            domToken: this.pendingDomTokens[event.event_id] ?? "",
            stable: payload.warnings.indexOf("provisional_message_key") < 0,
          };
          delete this.pendingDomTokens[event.event_id];
          delete this.pendingContentFingerprints[event.event_id];
        } else if (event.event_type === "asset_referenced") {
          const payload = event.payload as AssetReferencedPayload;
          this.assetStates[
            `${event.conversation_ref}\u0000${payload.message_key}\u0000${payload.asset_key}`
          ] = assetFingerprintFromPayload(payload);
        }
      }
    }

    private emitChangedAssets(
      events: Envelope[],
      page: PageSnapshot,
      conversationKey: string,
      stateConversationKey: string,
      message: MessageSnapshot,
      observedAt: string,
      observedMs: number,
      pageVisible: boolean,
    ): void {
      for (const asset of message.assets) {
        const stateKey = `${stateConversationKey}\u0000${message.messageKey}\u0000${asset.assetKey}`;
        const stableStateKey = `${conversationKey}\u0000${message.messageKey}\u0000${asset.assetKey}`;
        const nextFingerprint = assetFingerprint(asset);
        const known =
          this.assetStates[stateKey] ??
          this.assetStates[stableStateKey];
        if (known === nextFingerprint) continue;
        // Do NOT advance assetStates before durable enqueue confirmation.
        const assetWarnings = asset.warnings.slice();
        const payload: AssetReferencedPayload = {
          asset_key: asset.assetKey,
          message_key: message.messageKey,
          display_name: asset.displayName,
          ...(asset.suggestedFilename ? { suggested_filename: asset.suggestedFilename } : {}),
          mime_hint: asset.mimeHint,
          byte_size_hint: asset.byteSizeHint,
          status: "referenced_only",
          origin_kind: "dom_reference",
          completeness: COMPLETENESS_VISIBLE,
          warnings: uniqueStrings(assetWarnings),
        };
        events.push(
          this.buildEnvelope(
            "asset_referenced",
            observedAt,
            observedMs,
            conversationKey,
            message.messageKey,
            payload,
            page,
            pageVisible,
          ),
        );
      }
    }

    private messageStateKey(conversationKey: string, messageKey: string): string {
      return `${conversationKey}\u0000${messageKey}`;
    }

    /**
     * Stable DOM message IDs visible before and after a pending→stable URL
     * transition. A shared stable ID is positive evidence that both snapshots
     * are the same conversation; text similarity is deliberately not used.
     */
    private sharedStableMessageRefs(
      previous: ConversationStateRecord,
      page: PageSnapshot,
    ): string[] {
      const nextStableRefs: Record<string, boolean> = {};
      for (const message of page.messages) {
        if (message.stable) nextStableRefs[message.messageKey] = true;
      }
      const shared: string[] = [];
      for (const ref of previous.visibleRefs) {
        if (!nextStableRefs[ref]) continue;
        const state = this.messageStates[this.messageStateKey(previous.conversationKey, ref)];
        if (state && state.stable) shared.push(ref);
      }
      return shared;
    }

    /** True when at least one opaque DOM node token is shared across observations. */
    private sameDomOwnership(previous: ConversationStateRecord, page: PageSnapshot): boolean {
      const previousTokens = previous.domTokens.length > 0
        ? previous.domTokens
        : previous.visibleRefs
            .map((ref) => this.messageStates[this.messageStateKey(previous.conversationKey, ref)])
            .filter((state) => state !== undefined && state.domToken.length > 0)
            .map((state) => state.domToken);
      const currentTokens = page.messages
        .map((message) => message.domToken ?? "")
        .filter((token) => token.length > 0);
      if (previousTokens.length === 0 || currentTokens.length === 0) return false;
      return currentTokens.some((token) => previousTokens.indexOf(token) >= 0);
    }

    /** A stable provider message ID not present in the previous observation. */
    private hasNewStableMessage(previous: ConversationStateRecord, page: PageSnapshot): boolean {
      for (const message of page.messages) {
        if (message.stable && previous.visibleRefs.indexOf(message.messageKey) < 0) return true;
      }
      return false;
    }

    /**
     * A provider ID appearing for the same rendered message(s) is an identity
     * upgrade, not a new chat. Requires unchanged content/roles and a shared
     * DOM-node token from before the ID appeared.
     */
    private isStableMessageIdUpgrade(
      previous: ConversationStateRecord,
      page: PageSnapshot,
    ): boolean {
      if (!this.sameDomOwnership(previous, page)) return false;
      if (page.messages.length !== previous.visibleRefs.length || page.messages.length === 0) {
        return false;
      }
      for (let index = 0; index < page.messages.length; index += 1) {
        const message = page.messages[index];
        if (!message.stable) return false;
        const state = this.messageStates[
          this.messageStateKey(previous.conversationKey, previous.visibleRefs[index])
        ];
        if (!state || state.stable) return false;
        if (state.contentFingerprint !== messageContentFingerprint(message)) return false;
      }
      return true;
    }

    /** Alias upgrade: keep sequence/fingerprint continuity under the stable key. */
    private migrateMessageState(oldConversationKey: string, newConversationKey: string): void {
      const oldPrefix = `${oldConversationKey}\u0000`;
      const nextMessageStates: Record<string, MessageStateRecord> = {};
      for (const key of Object.keys(this.messageStates)) {
        if (key.indexOf(oldPrefix) === 0) {
          const target = `${newConversationKey}\u0000${key.slice(oldPrefix.length)}`;
          // A message event accepted under the stable key is newer evidence
          // than the migrated provisional state; never overwrite it.
          if (!Object.prototype.hasOwnProperty.call(this.messageStates, target)) {
            nextMessageStates[target] = this.messageStates[key];
          }
        } else {
          nextMessageStates[key] = this.messageStates[key];
        }
      }
      this.messageStates = nextMessageStates;
      const assetPrefix = `${oldConversationKey}\u0000`;
      const nextAssetStates: Record<string, string> = {};
      for (const key of Object.keys(this.assetStates)) {
        if (key.indexOf(assetPrefix) === 0) {
          const target = `${newConversationKey}\u0000${key.slice(assetPrefix.length)}`;
          if (!Object.prototype.hasOwnProperty.call(this.assetStates, target)) {
            nextAssetStates[target] = this.assetStates[key];
          }
        } else {
          nextAssetStates[key] = this.assetStates[key];
        }
      }
      this.assetStates = nextAssetStates;
    }

    private dropConversationState(conversationKey: string): void {
      const prefix = `${conversationKey}\u0000`;
      for (const key of Object.keys(this.messageStates)) {
        if (key.indexOf(prefix) === 0) delete this.messageStates[key];
      }
      for (const key of Object.keys(this.assetStates)) {
        if (key.indexOf(prefix) === 0) delete this.assetStates[key];
      }
    }

    private buildMessageEnvelope(
      page: PageSnapshot,
      observedAt: string,
      observedMs: number,
      conversationRef: string,
      message: MessageSnapshot,
      payload: MessageObservedPayload,
      pageVisible: boolean,
    ): Envelope {
      const envelope = this.buildEnvelope(
        "message_observed",
        observedAt,
        observedMs,
        conversationRef,
        message.messageKey,
        payload,
        page,
        pageVisible,
      );
      this.pendingDomTokens[envelope.event_id] = message.domToken ?? "";
      this.pendingContentFingerprints[envelope.event_id] = messageContentFingerprint(message);
      return envelope;
    }

    private buildEnvelope(
      eventType: string,
      observedAt: string,
      observedMs: number,
      conversationRef: string,
      messageRef: string | null,
      payload: EventPayload,
      page: PageSnapshot,
      pageVisible: boolean,
    ): Envelope {
      const makeId = this.context.ulid ?? CCA.ulid;
      const provenance: Provenance = {
        page_path: page.pagePath,
        capture_method: "dom",
        adapter_id: this.context.adapterId ?? "synthetic_dom_v1",
        extractor_version: this.context.extractorVersion ?? EXTENSION_VERSION,
        selector_confidence: page.selectorConfidence,
        tab_session_id: this.context.tabSessionId,
        page_visible: pageVisible,
        observed_client_at: observedAt,
      };
      const envelope: Envelope = {
        schema_version: SCHEMA_VERSION,
        event_id: makeId(observedMs),
        source: this.context.source,
        account_scope: this.context.accountScope,
        event_type: eventType,
        observed_at: observedAt,
        conversation_ref: conversationRef,
        message_ref: messageRef,
        source_revision: null,
        payload,
        provenance,
      };
      return envelope;
    }
  }
}
