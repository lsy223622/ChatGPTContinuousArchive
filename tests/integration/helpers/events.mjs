// Synthetic event builders for integration tests. Mirrors the public event
// contract in docs/11-M1-CONTRACT.md §1; no real content.
import crypto from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()) {
  let timePart = "";
  let remaining = now;
  for (let i = 0; i < 10; i += 1) {
    timePart = ALPHABET[remaining % 32] + timePart;
    remaining = Math.floor(remaining / 32);
  }
  let randomPart = "";
  const bytes = crypto.randomBytes(16);
  for (let i = 0; i < 16; i += 1) randomPart += ALPHABET[bytes[i] % 32];
  return timePart + randomPart;
}

export function isoNow() {
  return new Date().toISOString();
}

export function conversationEvent({
  conversationKey,
  stable = true,
  title = "Synthetic conversation",
  aliases = [],
  visibleRefs = [],
  disappearedRefs = [],
  accountScope = "local-profile-test",
  eventId = ulid(),
  observedAt = isoNow(),
  source = "synthetic_dom",
} = {}) {
  return {
    schema_version: 1,
    event_id: eventId,
    source,
    account_scope: accountScope,
    event_type: "conversation_observed",
    observed_at: observedAt,
    conversation_ref: conversationKey,
    message_ref: null,
    source_revision: null,
    payload: {
      conversation_key: conversationKey,
      stable,
      title,
      aliases,
      completeness: "visible_dom_only",
      visible_message_refs: visibleRefs,
      disappeared_message_refs: disappearedRefs,
      warnings: [],
    },
    provenance: provenance(),
  };
}

export function messageEvent({
  conversationKey,
  messageKey,
  role = "assistant",
  text,
  streamState = "settled",
  parentKey = null,
  sequence = 1,
  accountScope = "local-profile-test",
  eventId = ulid(),
  observedAt = isoNow(),
  source = "synthetic_dom",
  extraPayload = {},
} = {}) {
  return {
    schema_version: 1,
    event_id: eventId,
    source,
    account_scope: accountScope,
    event_type: "message_observed",
    observed_at: observedAt,
    conversation_ref: conversationKey,
    message_ref: messageKey,
    source_revision: null,
    payload: {
      message_key: messageKey,
      role,
      text,
      content_kind: "text",
      stream_state: streamState,
      parent_key: parentKey,
      sequence,
      completeness: "visible_dom_only",
      warnings: [],
      ...extraPayload,
    },
    provenance: provenance(),
  };
}

export function assetEvent({
  conversationKey,
  messageKey,
  assetKey,
  displayName = "synthetic-notes.txt",
  mimeHint = "text/plain",
  byteSizeHint = 42,
  accountScope = "local-profile-test",
  eventId = ulid(),
  observedAt = isoNow(),
} = {}) {
  return {
    schema_version: 1,
    event_id: eventId,
    source: "synthetic_dom",
    account_scope: accountScope,
    event_type: "asset_referenced",
    observed_at: observedAt,
    conversation_ref: conversationKey,
    message_ref: messageKey,
    source_revision: null,
    payload: {
      asset_key: assetKey,
      message_key: messageKey,
      display_name: displayName,
      mime_hint: mimeHint,
      byte_size_hint: byteSizeHint,
      status: "referenced_only",
      origin_kind: "dom_reference",
      completeness: "visible_dom_only",
      warnings: [],
    },
    provenance: provenance(),
  };
}

function provenance() {
  return {
    page_path: "/c/synthetic-conversation",
    capture_method: "dom",
    adapter_id: "synthetic_dom_v1",
    extractor_version: "0.1.0",
    selector_confidence: 0.9,
    tab_session_id: "test-tab",
    page_visible: true,
    observed_client_at: isoNow(),
  };
}
