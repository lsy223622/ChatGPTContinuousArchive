// Synthetic DOM adapter: reads only the documented fixture attributes from
// docs/11-M1-CONTRACT.md §5. It is intentionally narrow — it never guesses at
// real ChatGPT markup, and unknown markup is reported as warnings, not invented
// message content.
//
// DOM reads use textContent exclusively (never innerHTML) so that text is kept
// byte-for-byte as observed; adversarial markup stays inert text.
namespace CCA {
  export interface ElementLike {
    readonly tagName: string;
    textContent: string | null;
    innerText?: string | null;
    className?: string;
    childNodes?: ArrayLike<DomChildLike>;
    children?: ArrayLike<DomChildLike>;
    ownerDocument?: DocumentLike;
    getAttribute(name: string): string | null;
    querySelector(selector: string): ElementLike | null;
    querySelectorAll(selector: string): ArrayLike<ElementLike>;
  }

  /** Minimal DOM child shape used by the live adapter's block traversal. */
  export interface DomChildLike {
    nodeType?: number;
    textContent?: string | null;
    tagName?: string;
    className?: string;
    childNodes?: ArrayLike<DomChildLike>;
    children?: ArrayLike<DomChildLike>;
    getAttribute?(name: string): string | null;
    querySelector?(selector: string): ElementLike | null;
    querySelectorAll?(selector: string): ArrayLike<ElementLike>;
  }

  export interface DocumentLike {
    querySelector(selector: string): ElementLike | null;
    querySelectorAll(selector: string): ArrayLike<ElementLike>;
    title?: string;
    visibilityState?: string;
    body?: ElementLike | null;
    documentElement?: ElementLike | null;
    addEventListener?(type: string, listener: () => void): void;
  }

  export interface LocationLike {
    pathname?: string;
    href?: string;
    hostname?: string;
  }

  export interface AssetSnapshot {
    assetKey: string;
    /** Page-memory source for the attachment transfer only. */
    inlineImageUrl?: string;
    displayName: string | null;
    /** M2.4: safe, path-free name proposed for a future byte download. */
    suggestedFilename?: string;
    mimeHint: string | null;
    byteSizeHint: number | null;
    warnings: string[];
  }

  /** Rich-text structure captured from the live DOM, stored in the raw payload. */
  export type MessageBlock =
    | { kind: "layout"; component: string; options: Record<string, string | boolean>; children: MessageBlock[] }
    | { kind: "writing"; children: MessageBlock[] }
    | { kind: "markdown"; text: string }
    | { kind: "paragraph"; text: string; inline_markdown?: string }
    | { kind: "heading"; level: number; text: string; inline_markdown?: string }
    | { kind: "code"; language: string | null; text: string }
    | { kind: "quote"; text: string }
    | { kind: "list"; ordered: boolean; items: string[]; markdown?: string }
    | { kind: "table"; rows: string[][] }
    | { kind: "math"; text: string; tex?: string }
    | { kind: "link"; text: string; target_host: string | null }
    | { kind: "image"; alt: string | null; asset_key?: string; legacy_asset_key?: string; source_unavailable?: true }
    | { kind: "svg"; markup: string }
    | {
        kind: "choices";
        question: string | null;
        default: string | null;
        submit: string | null;
        options: Array<{ value: string; label: string; prompt: string }>;
      }
    | { kind: "unsupported"; component: string };

  export interface MessageSnapshot {
    messageKey: string;
    /** true when the key came from the DOM instead of a provisional key. */
    stable: boolean;
    role: MessageRole;
    /** Complete currently visible text, verbatim (textContent, never innerHTML). */
    text: string;
    contentKind: ContentKind;
    streamState: StreamState;
    parentKey: string | null;
    assets: AssetSnapshot[];
    warnings: string[];
    /** DOM order index within the visible message list (0-based). */
    domIndex: number;
    /**
     * Opaque identity of the observed message DOM node (not message content and
     * not a stable provider ID). Used only to detect whether two observations
     * still refer to the same rendered node across URL/DOM transitions.
     */
    domToken?: string;
    /** Optional structured representation (raw-preserved; not indexed in M2). */
    structure?: MessageBlock[];
  }

  export interface ConversationSnapshot {
    conversationKey: string;
    stable: boolean;
    title: string | null;
  }

  export interface PageSnapshot {
    conversation: ConversationSnapshot;
    messages: MessageSnapshot[];
    warnings: string[];
    selectorConfidence: number;
    pagePath: string;
    adapterState?: AdapterState;
    unsupportedCount?: number;
    provisionalCount?: number;
    /** M2.4: URL and currently mounted DOM conversation do not agree. */
    domConversationMismatch?: boolean;
  }

  export interface SyntheticDomAdapterOptions {
    tabSessionId?: string;
    selectorConfidence?: number;
    pagePath?: string;
  }

  const CONVERSATION_SELECTOR = "[data-cca-conversation]";
  const MESSAGE_SELECTOR = '[data-testid="message"]';
  const MESSAGE_FALLBACK_SELECTOR = "[data-cca-message]";
  const TEXT_SELECTOR = "[data-cca-text]";
  const ATTACHMENT_SELECTOR = "[data-cca-attachment]";

  function toArray(list: ArrayLike<ElementLike> | null | undefined): ElementLike[] {
    if (!list) return [];
    const out: ElementLike[] = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (item) out.push(item);
    }
    return out;
  }

  function attr(element: ElementLike, name: string): string | null {
    try {
      const value = element.getAttribute(name);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  function attrTrimmed(element: ElementLike, name: string): string | null {
    const value = attr(element, name);
    if (value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  function normalizeRole(value: string | null): MessageRole {
    if (!value) return "unknown";
    const lower = value.trim().toLowerCase();
    if (lower === "user" || lower === "assistant" || lower === "system") return lower;
    return "unknown";
  }

  function normalizeStreamState(value: string | null): StreamState {
    if (!value) return "unknown";
    const lower = value.trim().toLowerCase();
    if (lower === "streaming" || lower === "in_progress" || lower === "partial") return "streaming";
    if (
      lower === "complete" ||
      lower === "completed" ||
      lower === "settled" ||
      lower === "stable" ||
      lower === "final" ||
      lower === "done"
    ) {
      return "settled";
    }
    return "unknown";
  }

  function normalizeContentKind(value: string | null, hasTextNode: boolean): ContentKind {
    if (!value) return hasTextNode ? "text" : "unknown";
    const lower = value.trim().toLowerCase();
    if (lower === "markdown" || lower === "text" || lower === "unknown") return lower;
    if (lower === "md") return "markdown";
    if (lower === "plain") return "text";
    return "unknown";
  }

  function parseByteSize(value: string | null): number | null {
    if (value === null) return null;
    const trimmed = value.trim();
    if (!/^\d{1,18}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  function uniqueWarnings(warnings: string[]): string[] {
    const seen: Record<string, boolean> = {};
    const out: string[] = [];
    for (const warning of warnings) {
      if (!seen[warning]) {
        seen[warning] = true;
        out.push(warning);
      }
    }
    return out;
  }

  /**
   * Minimal adapter for the synthetic fixture page. `selectSyntheticAdapter`
   * returns null on any page that does not expose [data-cca-conversation], so
   * the content script never touches a non-synthetic page.
   */
  export class SyntheticDomAdapter {
    private readonly documentRef: DocumentLike;
    private readonly locationRef: LocationLike;
    private readonly options: SyntheticDomAdapterOptions;

    constructor(documentRef: DocumentLike, locationRef: LocationLike, options?: SyntheticDomAdapterOptions) {
      this.documentRef = documentRef;
      this.locationRef = locationRef;
      this.options = options ?? {};
    }

    hasConversation(): boolean {
      return this.conversationRoot() !== null;
    }

    conversationRoot(): ElementLike | null {
      return this.documentRef.querySelector(CONVERSATION_SELECTOR);
    }

    read(): PageSnapshot | null {
      const root = this.conversationRoot();
      if (!root) return null;

      const tabSessionId = this.options.tabSessionId ?? "tab-unknown";
      const warnings: string[] = [];

      const conversationId = attrTrimmed(root, "data-conversation-id");
      let conversationKey: string;
      let stable: boolean;
      if (conversationId) {
        conversationKey = conversationId;
        const stabilityAttr = attrTrimmed(root, "data-conversation-stable");
        if (stabilityAttr === null) {
          stable = false;
          warnings.push("missing_conversation_stability");
        } else {
          stable = stabilityAttr.toLowerCase() === "true";
        }
      } else {
        conversationKey = provisionalKey(tabSessionId, 0);
        stable = false;
        warnings.push("missing_conversation_id");
      }

      const rawTitle = attr(root, "data-conversation-title");
      const title = rawTitle === null ? null : rawTitle;

      let messageElements = toArray(root.querySelectorAll(MESSAGE_SELECTOR));
      if (messageElements.length === 0) {
        // Tolerated fallback so fixtures may use the data attribute only; this
        // is still synthetic-specific, never a real-site heuristic.
        messageElements = toArray(root.querySelectorAll(MESSAGE_FALLBACK_SELECTOR));
      }

      const messages: MessageSnapshot[] = [];
      const seenMessageIds: Record<string, boolean> = {};
      let provisionalIndex = 0;

      for (let index = 0; index < messageElements.length; index++) {
        const element = messageElements[index];
        const messageWarnings: string[] = [];
        const domMessageId = attrTrimmed(element, "data-message-id");
        let messageKey: string;
        let messageStable: boolean;
        if (domMessageId) {
          messageKey = domMessageId;
          messageStable = true;
        } else {
          messageKey = provisionalKey(tabSessionId, provisionalIndex);
          provisionalIndex += 1;
          messageStable = false;
          messageWarnings.push("missing_message_id");
        }

        if (seenMessageIds[messageKey]) {
          warnings.push("duplicate_message_id");
          continue;
        }
        seenMessageIds[messageKey] = true;

        const textElement = element.querySelector(TEXT_SELECTOR);
        let text = "";
        if (textElement) {
          text = textElement.textContent === null ? "" : textElement.textContent;
        } else {
          messageWarnings.push("missing_text_node");
        }

        const parentRaw = attr(element, "data-parent-id");
        let parentKey: string | null = null;
        if (parentRaw !== null) {
          const trimmed = parentRaw.trim();
          parentKey = trimmed.length > 0 && trimmed.toLowerCase() !== "null" ? trimmed : null;
        }

        const contentKind = normalizeContentKind(attr(element, "data-content-kind"), textElement !== null);
        const streamState = normalizeStreamState(attr(element, "data-stream-state"));
        const role = normalizeRole(attr(element, "data-role"));

        const assets: AssetSnapshot[] = [];
        const assetElements = toArray(element.querySelectorAll(ATTACHMENT_SELECTOR));
        for (let assetIndex = 0; assetIndex < assetElements.length; assetIndex++) {
          const assetElement = assetElements[assetIndex];
          const assetWarnings: string[] = [];
          const domAssetId = attrTrimmed(assetElement, "data-asset-id");
          const assetKey = domAssetId
            ? domAssetId
            : `${messageKey}:asset:${assetIndex}`;
          if (!domAssetId) assetWarnings.push("missing_asset_id");

          const filename = attr(assetElement, "data-filename");
          if (filename === null) assetWarnings.push("missing_asset_filename");
          const mime = attr(assetElement, "data-mime");
          const size = parseByteSize(attr(assetElement, "data-size"));
          if (size === null && attr(assetElement, "data-size") !== null) {
            assetWarnings.push("invalid_asset_size");
          }

          assets.push({
            assetKey,
            displayName: filename,
            suggestedFilename: CCA.assetSuggestedFilename(filename, mime, assetIndex),
            mimeHint: mime,
            byteSizeHint: size,
            warnings: uniqueWarnings(assetWarnings),
          });
        }

        messages.push({
          messageKey,
          stable: messageStable,
          role,
          text,
          contentKind,
          streamState,
          parentKey,
          assets,
          warnings: uniqueWarnings(messageWarnings),
          domIndex: index,
        });
      }

      if (messages.length === 0) warnings.push("no_visible_messages");

      return {
        conversation: { conversationKey, stable, title },
        messages,
        warnings: uniqueWarnings(warnings),
        selectorConfidence:
          typeof this.options.selectorConfidence === "number" ? this.options.selectorConfidence : 0.9,
        pagePath: this.options.pagePath ?? pagePathFromLocation(this.locationRef),
      };
    }
  }

  /** Page discriminator: returns null unless the synthetic fixture markers exist. */
  export function hasSyntheticPage(documentRef: DocumentLike | null | undefined): boolean {
    if (!documentRef || typeof documentRef.querySelector !== "function") return false;
    try {
      return documentRef.querySelector("[data-cca-conversation]") !== null;
    } catch {
      return false;
    }
  }

  /** Dev-only ChatGPT-style fixture marker; excluded from the production bundle. */
  export function hasChatGptFixture(documentRef: DocumentLike | null | undefined): boolean {
    if (!documentRef || typeof documentRef.querySelector !== "function") return false;
    try {
      return documentRef.querySelector("[data-cca-chatgpt-fixture]") !== null;
    } catch {
      return false;
    }
  }

  export function selectSyntheticAdapter(
    documentRef: DocumentLike,
    locationRef: LocationLike,
    options?: SyntheticDomAdapterOptions,
  ): SyntheticDomAdapter | null {
    const adapter = new SyntheticDomAdapter(documentRef, locationRef, options);
    return adapter.hasConversation() ? adapter : null;
  }
}
