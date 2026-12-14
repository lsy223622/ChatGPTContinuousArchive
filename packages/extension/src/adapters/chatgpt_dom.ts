// Live ChatGPT DOM adapter (M2).
//
// Design notes:
// - This is a *visible DOM only* reader. It never calls ChatGPT APIs, never
//   fetches attachment bytes and never uses page-injected agent scripts.
// - Selector/identity/streaming heuristics are adapted from
//   dialoguesai/chatgpt-shadow-extension (Apache-2.0, commit 4324653), with
//   deliberate changes documented in docs/15-M2-LIVE-DOM.md:
//     * no content hash as message identity (provisional keys are position +
//       role based and flagged `provisional_message_key`);
//     * no URL or attachment bytes are archived, only reference metadata;
//     * rich content is captured as structured blocks for raw preservation.
// - Unknown/unsupported UI is reported, never silently turned into empty text.
declare const ccaBundledIcons: ReadonlySet<string>;

namespace CCA {
  export const CHATGPT_ADAPTER_ID = "chatgpt_dom";
  export const CHATGPT_ADAPTER_VERSION = "m2.4.3";

  const CHATGPT_HOSTS: Record<string, boolean> = {
    "chatgpt.com": true,
  };
  const ROLE_SELECTOR_2 = "[data-message-author-role]";
  const STOP_SELECTOR = '[data-testid="stop-button"]';
  const GENERATED_GALLERY = '[data-testid="generated-image-gallery"]';
  const GENERATED_PREVIEW = '[data-testid="generated-image-preview"]';
  const MAX_STRUCTURE_BLOCKS = 1024;
  const MAX_STRUCTURE_BYTES = 256 * 1024;
  const THREAD_RE = /\/(?:c|share)\/([a-z0-9-]+)/i;
  const SKIP_TAGS: Record<string, boolean> = {
    button: true,
    script: true,
    style: true,
    noscript: true,
    nav: true,
    input: true,
    textarea: true,
  };
  const UNSUPPORTED_TAGS: Record<string, boolean> = {
    iframe: true,
    video: true,
    audio: true,
    canvas: true,
    object: true,
    embed: true,
  };
  const BLOCK_TAGS: Record<string, boolean> = {
    p: true,
    div: true,
    section: true,
    article: true,
    main: true,
    header: true,
    footer: true,
    li: true,
    ul: true,
    ol: true,
    dl: true,
    dt: true,
    dd: true,
    h1: true,
    h2: true,
    h3: true,
    h4: true,
    h5: true,
    h6: true,
    blockquote: true,
    pre: true,
    table: true,
    thead: true,
    tbody: true,
    tr: true,
    figure: true,
    figcaption: true,
    details: true,
    summary: true,
    hr: true,
  };

  function uniqueStrings(values: string[]): string[] {
    const out: string[] = [];
    const seen: Record<string, boolean> = {};
    for (const value of values) {
      if (seen[value]) continue;
      seen[value] = true;
      out.push(value);
    }
    return out;
  }

  function toArray<T>(value: ArrayLike<T> | null | undefined): T[] {
    if (!value) return [];
    const out: T[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (item) out.push(item);
    }
    return out;
  }

  function attr(element: ElementLike | DomChildLike | null | undefined, name: string): string | null {
    if (!element || typeof (element as ElementLike).getAttribute !== "function") return null;
    try {
      const value = (element as ElementLike).getAttribute(name);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  function attrText(element: ElementLike | DomChildLike | null | undefined, name: string): string {
    const value = attr(element, name);
    return value === null ? "" : value;
  }

  function tagNameOf(node: ElementLike | DomChildLike | null | undefined): string {
    const raw = node && typeof node.tagName === "string" ? node.tagName : "";
    return raw.toLowerCase();
  }

  function textOf(node: ElementLike | DomChildLike | null | undefined): string {
    if (!node) return "";
    const value =
      typeof (node as ElementLike).innerText === "string"
        ? (node as ElementLike).innerText
        : node.textContent;
    return String(value ?? "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function childNodesOf(node: ElementLike | DomChildLike | null | undefined): DomChildLike[] {
    if (!node) return [];
    const children = node.childNodes;
    if (children && children.length > 0) return toArray(children);
    const elements = node.children;
    return elements ? toArray(elements) : [];
  }

  function classNameOf(node: ElementLike | DomChildLike): string {
    if (typeof (node as ElementLike).className === "string") {
      return String((node as ElementLike).className).toLowerCase();
    }
    return attrText(node, "class").toLowerCase();
  }

  function locationField(location: LocationLike, name: "pathname" | "hostname"): string {
    const direct = location && typeof (location as unknown as Record<string, unknown>)[name] === "string"
      ? String((location as unknown as Record<string, unknown>)[name])
      : "";
    if (direct.length > 0) return direct;
    const href = location && typeof location.href === "string" ? location.href : "";
    if (href.length === 0) return name === "pathname" ? "/" : "";
    try {
      const parsed = new URL(href);
      return name === "pathname" ? parsed.pathname : parsed.hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  export function isChatGptLocation(location: LocationLike | null | undefined): boolean {
    if (!location) return false;
    const hostname = locationField(location, "hostname").toLowerCase();
    return CHATGPT_HOSTS[hostname] === true;
  }

  /** Login/auth shells are not conversation pages; report unsupported, never guess. */
  export function isChatGptAuthLocation(location: LocationLike | null | undefined): boolean {
    if (!location) return false;
    const pathname = locationField(location, "pathname");
    return /^\/auth\//.test(pathname) || /^\/login/.test(pathname);
  }

  /** A page is eligible when it is the real host (dev fixture is in synthetic_dom.ts). */
  export function isChatGptPage(
    document: DocumentLike | null | undefined,
    location: LocationLike | null | undefined,
  ): boolean {
    if (isChatGptLocation(location)) return true;
    // Dev-only fixture hook. The function is absent from the production bundle.
    return typeof CCA.hasChatGptFixture === "function" && CCA.hasChatGptFixture(document);
  }

  function conversationIdFromLocation(location: LocationLike): string | null {
    const pathname = locationField(location, "pathname");
    const match = THREAD_RE.exec(pathname);
    if (!match) return null;
    // Conversation IDs are UUID-ish; never accept a path segment that is not
    // plausibly an ID (prevents /c/new etc. becoming a permanent key).
    const id = match[1];
    if (/^local-chatgpt$/i.test(id)) return null;
    return /^[a-z0-9][a-z0-9-]{7,}$/i.test(id) ? id : null;
  }

  function conversationTitle(document: DocumentLike, requirePath?: string): string | null {
    try {
      const selected =
        document.querySelector('nav a[aria-current="page"]') ??
        document.querySelector('nav a[data-active="true"]') ??
        null;
      if (selected) {
        const labelled = (attrText(selected, "title") || textOf(selected)).trim();
        if (labelled && requirePath === undefined) return labelled.slice(0, 300);
        const href = attrText(selected, "href").split(/[?#]/, 1)[0].replace(/\/$/, "");
        if (requirePath !== undefined && href === requirePath.replace(/\/$/, "") &&
            labelled && !/^(ChatGPT|New chat|Untitled|新聊天|无标题会话)$/i.test(labelled)) {
          return labelled.slice(0, 300);
        }
      }
    } catch {
      // Fall through to document.title.
    }
    if (requirePath !== undefined) return null;
    const raw = typeof document.title === "string" ? document.title.trim() : "";
    if (raw.length === 0) return null;
    const cleaned = raw.replace(/\s*[-–|]\s*ChatGPT\s*$/i, "").trim();
    return cleaned.length > 0 && !/^(ChatGPT|New chat|Untitled)$/i.test(cleaned) ? cleaned.slice(0, 300) : null;
  }

  function shouldSkip(node: ElementLike | DomChildLike, allowGeneratedPreview = false): boolean {
    const tag = tagNameOf(node);
    const preview = allowGeneratedPreview && tag === "button" &&
      attrText(node, "data-testid") === "generated-image-preview";
    if (SKIP_TAGS[tag] === true && !preview) return true;
    if (attrText(node, "data-markdown-copy") === "exclude") return true;
    if (attrText(node, "data-code-block-controls").length > 0) return true;
    if (attr(node, "hidden") !== null) return true;
    if (attr(node, "aria-hidden") === "true" &&
        !(tag === "svg" && attrText(node, "data-d-component") === "icon")) return true;
    const testid = attrText(node, "data-testid").toLowerCase();
    if (/(copy|action|edit|good-response|bad-response|feedback)/.test(testid)) return true;
    const cls = classNameOf(node);
    return /\b(sr-only|visually-hidden)\b/.test(cls);
  }

  function isPlaceholderMessage(id: string, element: ElementLike): boolean {
    if (id.indexOf("request-placeholder") >= 0 || id.indexOf("placeholder-request") >= 0) return true;
    // Structural placeholder markers only. Visible text like "Thinking" is
    // legitimate user content and must never be filtered by a text regex.
    const testid = attrText(element, "data-testid").toLowerCase();
    return /(placeholder|skeleton|pending-message)/.test(testid);
  }

  function parseSize(value: string): number | null {
    if (!/^\d{1,12}$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function safeTargetHost(value: string): string | null {
    if (value.length === 0) return null;
    try {
      const parsed = new URL(value, "https://chatgpt.com/");
      const host = parsed.hostname.toLowerCase();
      if (host.length === 0 || host === "chatgpt.com" || host === "www.chatgpt.com") return host || null;
      return host;
    } catch {
      return null;
    }
  }

  function tableRows(table: ElementLike): string[][] {
    const rows: string[][] = [];
    const rowNodes = toArray(table.querySelectorAll("tr"));
    for (const row of rowNodes) {
      const cells = toArray(row.querySelectorAll("th,td")).map((cell) => textOf(cell));
      if (cells.length > 0) rows.push(cells);
      if (rows.length >= 50) break;
    }
    return rows;
  }

  function markupOf(node: ElementLike | DomChildLike | null | undefined): string {
    if (!node) return "";
    const value = (node as { outerHTML?: unknown }).outerHTML;
    return typeof value === "string" ? value : "";
  }

  /** Capture a GenUI option group (radio/checkbox) rendered by the page. */
  function choicesFrom(node: ElementLike): MessageBlock | null {
    if (typeof node.querySelectorAll !== "function") return null;
    const radios = toArray(node.querySelectorAll('[role="radio"]'));
    if (radios.length === 0) return null;
    const options = radios.map((radio) => {
      const label = textOf(radio) || attrText(radio, "value");
      return { value: label, label, prompt: "" };
    });
    let selected: string | null = null;
    for (const radio of radios) {
      const checked = attrText(radio, "aria-checked") || attrText(radio, "checked");
      if (checked.toLowerCase() === "true") selected = textOf(radio) || attrText(radio, "value");
    }
    return { kind: "choices", question: null, default: selected, submit: null, options };
  }

  function escapeInlineMarkdown(text: string): string {
    return text.replace(/[\\*_[\]#<>&!~`]/g, "\\$&");
  }

  function texOf(node: DomChildLike): string {
    const annotation = (node as ElementLike).querySelector?.('annotation[encoding="application/x-tex"]');
    return annotation?.textContent?.trim() ?? "";
  }

  function inlineMarkdown(node: DomChildLike, depth = 0, layoutText = false): { text: string; formatted: boolean } {
    if (shouldSkip(node)) return { text: "", formatted: false };
    const tag = tagNameOf(node);
    if (tag === "br") return { text: "  \n", formatted: true };
    if (tag === "code") {
      const text = String(node.textContent ?? "").replace(/[\r\n]+/g, " ");
      const fence = "`".repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)));
      const pad = /^[ `]|[ `]$/.test(text) && text.trim().length > 0 ? " " : "";
      return { text: text ? fence + pad + text + pad + fence : "", formatted: Boolean(text) };
    }
    if (tag === "math" || /(^|\s)katex(\s|$)/.test(classNameOf(node))) {
      const tex = texOf(node);
      if (tex) return { text: "\\(" + tex + "\\)", formatted: true };
    }
    if (tag === "ul" || tag === "ol") return { text: "", formatted: false };
    const children = depth < 24 ? childNodesOf(node) : [];
    const parts = children.map((child) => inlineMarkdown(child, depth + 1, layoutText));
    const text = parts.length
      ? parts.map((part) => part.text).join("")
      : escapeInlineMarkdown(String(node.textContent ?? ""));
    if (!text.trim()) return { text, formatted: parts.some((part) => part.formatted) };
    const delimiter = tag === "strong" || tag === "b" ? "**" :
      tag === "em" || tag === "i" ? "*" : tag === "s" || tag === "del" ? "~~" : "";
    if (delimiter) {
      if (layoutText) {
        const wrapper = delimiter === "**" ? "strong" : delimiter === "*" ? "em" : "del";
        return { text: "<" + wrapper + ">" + text + "</" + wrapper + ">", formatted: true };
      }
      return {
        text: text.replace(/^(\s*)([\s\S]*?\S)(\s*)$/, "$1" + delimiter + "$2" + delimiter + "$3"),
        formatted: true,
      };
    }
    if (tag === "a" && /^https?:\/\//i.test(attrText(node, "href"))) {
      try {
        const url = new URL(attrText(node, "href"));
        if (!url.username && !url.password) {
          return { text: "[" + text.trim() + "](<" + url.href.replace(/[<>]/g, encodeURIComponent) + ">)", formatted: true };
        }
      } catch {
        // A malformed link still contributes its label.
      }
    }
    return { text, formatted: parts.some((part) => part.formatted) };
  }

  function listMarkdown(node: DomChildLike, depth = 0): string {
    const ordered = tagNameOf(node) === "ol";
    const start = Number.parseInt(attrText(node, "start"), 10);
    const items = childNodesOf(node).filter((item) => tagNameOf(item) === "li");
    if (depth >= 24) return escapeInlineMarkdown(textOf(node));
    return items.map((item, index) => {
      const marker = ordered ? (Number.isNaN(start) ? index + 1 : start + index) + ". " : "- ";
      const children = childNodesOf(item);
      const content = children.length ? children.map((child) => {
        const tag = tagNameOf(child);
        if (tag === "ul" || tag === "ol") return "\n" + listMarkdown(child, depth + 1);
        const text = inlineMarkdown(child).text;
        return tag === "p" ? "\n\n" + text + "\n\n" : text;
      }).join("") : inlineMarkdown(item).text;
      const lines = content.trim().split("\n");
      return [marker + lines[0], ...lines.slice(1).map((line) => " ".repeat(marker.length) + line)].join("\n");
    }).join("\n");
  }

  const DOM_LAYOUT = new Set(["box", "row", "column", "grid", "grid-item", "title", "caption", "divider", "asyncimage", "asyncimagegroup"]);

  function layoutOptions(node: DomChildLike): Record<string, string | boolean> {
    const attrs: Record<string, string | boolean> = {};
    const style = attrText(node, "style");
    const props = [
      ["background", "background-color"], ["color", "color"], ["height", "height"],
      ["minHeight", "min-height"], ["width", "width"], ["maxWidth", "max-width"],
      ["padding", "padding"], ["gap", "gap"],
    ];
    for (const [key, css] of props) {
      const value = style.match(new RegExp("(?:^|;)\\s*" + css + "\\s*:\\s*([^;]+)"))?.[1]?.trim();
      if (!value) continue;
      if (/^(?:#[0-9a-f]{3,8}|rgba?\([\d\s,./%]+\)|\d{1,3}(?:\.\d+)?(?:px|%))$/i.test(value)) {
        attrs[key] = value;
      } else {
        const spacing = /^calc\(var\(--spacing,\s*0\.25rem\)\s*\*\s*(\d{1,2})\)$/.exec(value);
        if (spacing && (key === "gap" || key === "padding")) attrs[key] = spacing[1];
      }
    }
    const ratio = /aspect-ratio:\s*([1-9]\d{0,2})\s*\/\s*([1-9]\d{0,2})/.exec(style);
    if (ratio) attrs.aspectRatio = ratio[1] + ":" + ratio[2];
    const columns = /grid-template-columns:\s*repeat\((\d{1,2}),/.exec(style)?.[1];
    const span = /--grid-item-column:\s*span\s+(\d{1,2})/.exec(style)?.[1];
    const radius = /border-radius:\s*var\(--dil-radius-(sm|md|lg|xl|2xl|full)\)/.exec(style)?.[1];
    if (columns) attrs.columns = columns;
    if (span) attrs.span = span;
    if (radius) attrs.radius = radius;
    else if (/(?:^|;)\s*border-radius:\s*(?:9999|999)px\b/.test(style)) attrs.radius = "full";
    const mappings = [
      ["align","align"], ["justify","justify"], ["direction","direction"], ["text-align","textAlign"],
      ["size","size"], ["weight","weight"], ["theme","theme"], ["color","colorToken"],
    ];
    for (const [attribute, key] of mappings) {
      const value = attrText(node, "data-d-" + attribute);
      if (/^[a-z0-9-]{1,16}$/i.test(value)) attrs[key] = value;
    }
    if (typeof getComputedStyle === "function") {
      const computed = getComputedStyle(node as unknown as Element);
      if (computed.display === "flex" && ["wrap", "nowrap", "wrap-reverse"].includes(computed.flexWrap)) attrs.wrap = computed.flexWrap;
      const pixels = /^\d{1,3}(?:\.\d+)?px$/;
      const parts = computed.padding.split(/\s+/);
      if (parts.length <= 4 && parts.every((part) => pixels.test(part))) attrs.paddingPx = computed.padding;
      for (const [key, value] of [
        ["fontSize", computed.fontSize], ["lineHeight", computed.lineHeight],
        ["radiusPx", computed.borderRadius], ["gapPx", computed.gap],
      ]) {
        if (pixels.test(value)) attrs[key] = value;
      }
      if (/^[1-9]00$/.test(computed.fontWeight)) attrs.fontWeight = computed.fontWeight;
      if (/^rgba?\([\d\s,./%]+\)$/i.test(computed.color)) {
        attrs.color = computed.color;
        const parent = (node as unknown as Element).parentElement;
        const explicit = /(?:^|;)\s*color:\s*(?:#|rgba?\()/i.test(style);
        attrs.colorMode = explicit ? "literal" :
          parent && getComputedStyle(parent).color === computed.color ? "inherit" : "theme";
      }
      if (!attrs.background && /^rgba?\([\d\s,./%]+\)$/i.test(computed.backgroundColor)) {
        attrs.background = computed.backgroundColor;
      }
      if (["center", "start", "end", "flex-start", "flex-end"].includes(computed.alignSelf)) {
        attrs.selfAlign = computed.alignSelf;
      }
    }
    if (attr(node, "data-d-border") !== null || attr(node, "data-d-has-border") !== null) attrs.border = true;
    return attrs;
  }

  function observedImage(node: DomChildLike, messageKey: string): { url: string; key: string } | null {
    const element = node as unknown as HTMLImageElement;
    if (!element.complete || element.naturalWidth < 48 || element.naturalHeight < 48) return null;
    const source = element.currentSrc || attrText(node, "src");
    const url = inlineImageUrl(source);
    if (url) return { url, key: messageKey + ":inline:" + fingerprint([url]) };
    if (!chatGptImageBlobUrl(source)) return null;
    const preview = element.closest?.(GENERATED_PREVIEW);
    const gallery = preview?.closest(GENERATED_GALLERY);
    const body = gallery?.closest("[data-response-body]");
    if (!body || !gallery || !preview) return null;
    const galleryIndex = Array.from(body.querySelectorAll(GENERATED_GALLERY)).indexOf(gallery);
    const imageIndex = Array.from(gallery.querySelectorAll(GENERATED_PREVIEW)).indexOf(preview);
    if (galleryIndex < 0 || imageIndex < 0) return null;
    // The page creates a new blob URL on reload; message ID and gallery position persist.
    return { url: source, key: messageKey + ":inline:" + fingerprint(["generated", galleryIndex, imageIndex]) };
  }

  function imageUsable(img: ElementLike): boolean {
    if (attrText(img, "data-mime").trim().length > 0) return true;
    const width = Number(attrText(img, "width")) || Number((img as unknown as { naturalWidth?: number }).naturalWidth) || Number((img as unknown as { width?: number }).width) || 0;
    const height = Number(attrText(img, "height")) || Number((img as unknown as { naturalHeight?: number }).naturalHeight) || Number((img as unknown as { height?: number }).height) || 0;
    if (width > 0 && height > 0 && (width < 48 || height < 48)) return false;
    const alt = attrText(img, "alt").trim();
    const stableId = (attrText(img, "data-asset-id") || attrText(img, "data-file-id")).trim();
    if ((width === 0 || height === 0) && alt.length === 0 && stableId.length === 0) return false;
    if (alt.length === 0 && width > 0 && height > 0 && width <= 160 && height <= 160) return false;
    return true;
  }

  function legacyImageKeys(root: ElementLike, messageKey: string): Map<ElementLike, string> {
    const keys = new Map<ElementLike, string>();
    const seen = new Set<string>();
    for (const img of toArray(root.querySelectorAll("img"))) {
      if (!imageUsable(img)) continue;
      const id = (attrText(img, "data-asset-id") || attrText(img, "data-file-id"))
        .replace(/[^A-Za-z0-9_-]/g, "").slice(0, 96);
      const positional = messageKey + ":asset:" + keys.size;
      const candidate = id ? messageKey + ":asset:" + id : positional;
      const key = seen.has(candidate) ? positional : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      keys.set(img, key);
    }
    return keys;
  }

  function imageBlock(node: DomChildLike, messageKey: string, legacyKeys: Map<ElementLike, string>): MessageBlock {
    const image = observedImage(node, messageKey);
    const legacy = legacyKeys.get(node as ElementLike);
    const options: Record<string, string> = {};
    if (typeof getComputedStyle === "function" && tagNameOf(node) === "img") {
      const style = getComputedStyle(node as unknown as Element);
      if (["cover", "contain", "fill", "scale-down", "none"].includes(style.objectFit)) options.fit = style.objectFit;
      if (/^(?:\d{1,3}(?:\.\d+)?%)(?: \d{1,3}(?:\.\d+)?%)$/.test(style.objectPosition)) options.position = style.objectPosition;
    }
    return { kind: "image", alt: attrText(node, "alt") || null, ...(image ? { asset_key: image.key } : {}),
      ...(image && legacy ? { legacy_asset_key: legacy } : {}), ...(Object.keys(options).length ? { options } : {}) };
  }

  function writingMarkdown(node: DomChildLike): string {
    return attrText(node, "data-markdown-copy-text").replace(/\r\n?/g, "\n").trim();
  }

  function extractBlocks(root: ElementLike, warnings: string[], messageKey: string): MessageBlock[] {
    const blocks: MessageBlock[] = [];
    let limited = false;
    let total = 0;
    const legacyKeys = legacyImageKeys(root, messageKey);
    // Exact SVG content is the map key. References never cross a message boundary.
    const icons = new Map<string, { id: string; options: Record<string, string | boolean> }>();
    const visit = (node: DomChildLike, depth: number, output: MessageBlock[]): void => {
      const emit = (block: MessageBlock) => { output.push(block); total += 1; };
      if (limited) return;
      if (shouldSkip(node, true)) return;
      if (node.nodeType === 3 && !node.textContent?.trim()) return;
      if (total >= MAX_STRUCTURE_BLOCKS || depth > 24) {
        limited = true;
        return;
      }
      if (node.nodeType === 3) {
        const text = textOf(node);
        if (text) emit({ kind: "paragraph", text });
        return;
      }
      const tag = tagNameOf(node);
      if (tag === "svg") {
        const options = attrText(node, "data-d-component") === "icon" ? layoutOptions(node) : null;
        if (options) {
          const name = /(?:^|\s)lucide-([a-z0-9-]+)(?=\s|$)/.exec(classNameOf(node))?.[1];
          if (name) options.name = name;
          if (name && ccaBundledIcons.has(name)) {
            emit({ kind: "layout", component: "icon", options, children: [] });
            return;
          }
        }
        const markup = markupOf(node as ElementLike);
        if (markup.length > 30000) warnings.push("svg_capture_limited");
        else if (markup.length > 0) {
          if (!options) emit({ kind: "svg", markup });
          else {
            const previous = icons.get(markup);
            if (previous) {
              previous.options.svgId = previous.id;
              options.svgRef = previous.id;
              emit({ kind: "layout", component: "icon", options, children: [] });
            } else {
              icons.set(markup, { id: String(icons.size), options });
              emit({ kind: "layout", component: "icon", options, children: [{ kind: "svg", markup }] });
            }
          }
        }
        return;
      }
      const domComponent = attrText(node, "data-d-component").toLowerCase();
      const component = domComponent === "col" ? "column" : domComponent === "badge" ? "text" :
        domComponent === "image" && output !== blocks ? "asyncimage" : domComponent;
      const role = attrText(node, "role").toLowerCase();
      if (domComponent === "box" && role === "img" &&
          /^(?:Image unavailable|图片不可用|图像不可用)$/i.test(attrText(node, "aria-label"))) {
        emit({ kind: "image", alt: null, source_unavailable: true });
        return;
      }
      const writing = attr(node, "data-oai-writing-block-surface") !== null;
      if (component === "row" && /aspect-ratio:/.test(attrText(node, "style"))) {
        const rowParts = childNodesOf(node).filter((child) => child.nodeType === 1);
        if (rowParts.length === 2 && attrText(rowParts[1], "data-d-component") === "col") {
          const slots = toArray((node as ElementLike).querySelectorAll('[data-d-component="image"]'));
          if (slots.length === 3) {
            const children = slots.map((slot) => imageBlock(slot.querySelector("img") ?? slot, messageKey, legacyKeys));
            emit({ kind: "layout", component: "imagecollage", options: layoutOptions(node), children });
            return;
          }
        }
      }
      const inlineLeaf = output !== blocks && ["title", "text", "caption"].includes(component);
      const layout = DOM_LAYOUT.has(component) && !(component === "title" && /^h[1-6]$/.test(tag));
      if (writing || layout || inlineLeaf || domComponent === "badge") {
        const children: MessageBlock[] = [];
        const draft = writing ? writingMarkdown(node) : "";
        if (draft) {
          children.push({ kind: "markdown", text: draft });
        } else if (writing) {
          const editor = (node as ElementLike).querySelector('[role="textbox"]');
          if (editor) {
            for (const child of childNodesOf(editor)) visit(child, depth + 1, children);
          } else {
            for (const child of childNodesOf(node)) visit(child, depth + 1, children);
          }
        } else if (inlineLeaf || component === "caption" || domComponent === "badge") {
          const parts = childNodesOf(node);
          const hasIcon = parts.some(child => attrText(child, "data-d-component") === "icon");
          for (const part of hasIcon ? parts : [node]) {
            if (attrText(part, "data-d-component") === "icon") {
              visit(part, depth + 1, children);
              continue;
            }
            const text = textOf(part);
            const inline = inlineMarkdown(part, 0, true);
            if (text) children.push({ kind: "paragraph", text,
              ...(inline.formatted ? { inline_markdown: inline.text } : {}),
            });
          }
        } else if (component === "asyncimage") {
          const img = (node as ElementLike).querySelector("img");
          if (img) children.push(imageBlock(img, messageKey, legacyKeys));
        } else {
          for (const child of childNodesOf(node)) visit(child, depth + 1, children);
        }
        if (writing) emit({ kind: "writing", children });
        else {
          const options = layoutOptions(node);
          if (component === "asyncimage" && typeof getComputedStyle === "function") {
            const img = (node as ElementLike).querySelector("img");
            if (img) {
              const picture = getComputedStyle(img as unknown as Element);
              if (["cover", "contain", "fill", "scale-down", "none"].includes(picture.objectFit)) options.fit = picture.objectFit;
              if (/^(?:\d{1,3}(?:\.\d+)?%)(?: \d{1,3}(?:\.\d+)?%)$/.test(picture.objectPosition)) options.position = picture.objectPosition;
            }
          }
          emit({ kind: "layout", component, options, children });
        }
        return;
      }
      if (component.indexOf("radio-group") >= 0 || role === "radiogroup") {
        const choices = choicesFrom(node as ElementLike);
        if (choices !== null) {
          emit(choices);
          return;
        }
      }
      if (UNSUPPORTED_TAGS[tag] === true) {
        emit({ kind: "unsupported", component: tag });
        return;
      }
      if (/^h[1-6]$/.test(tag)) {
        const text = textOf(node as ElementLike);
        const inline = inlineMarkdown(node);
        if (text.length > 0) emit({ kind: "heading", level: Number(tag[1]), text,
          ...(inline.formatted ? { inline_markdown: inline.text } : {}),
        });
        return;
      }
      if (tag === "pre") {
        const code = typeof (node as ElementLike).querySelector === "function"
          ? (node as ElementLike).querySelector("code")
          : null;
        const target = code ?? (node as ElementLike);
        const cls = classNameOf(target);
        const lang = /language-([a-z0-9_+-]+)/i.exec(cls);
        const codeText = String(target.textContent ?? "").replace(/\r\n?/g, "\n");
        emit({ kind: "code", language: lang ? lang[1] : null, text: codeText });
        return;
      }
      if (tag === "table") {
        const rows = tableRows(node as ElementLike);
        if (rows.length > 0) emit({ kind: "table", rows });
        return;
      }
      if (tag === "ul" || tag === "ol") {
        const items = toArray((node as ElementLike).querySelectorAll("li")).map((item) => textOf(item));
        const markdown = listMarkdown(node);
        if (items.length > 0) emit({ kind: "list", ordered: tag === "ol", items,
          ...(markdown ? { markdown } : {}),
        });
        return;
      }
      if (tag === "blockquote") {
        const text = textOf(node as ElementLike);
        if (text.length > 0) emit({ kind: "quote", text });
        return;
      }
      if (tag === "math" || /(^|\s)(?:math|katex)(\s|$)/.test(classNameOf(node))) {
        const tex = texOf(node);
        const text = textOf(node as ElementLike);
        if (tex || text) emit({ kind: "math", text, ...(tex ? { tex } : {}) });
        return;
      }
      if (tag === "img") {
        emit(imageBlock(node, messageKey, legacyKeys));
        return;
      }
      if (tag === "a") {
        const href = attrText(node, "href");
        const text = textOf(node as ElementLike);
        if (text.length > 0) emit({ kind: "link", text, target_host: safeTargetHost(href) });
        return;
      }
      if (tag === "p") {
        const text = textOf(node as ElementLike);
        const inline = inlineMarkdown(node);
        if (text.length > 0) emit({ kind: "paragraph", text,
          ...(inline.formatted ? { inline_markdown: inline.text } : {}),
        });
        return;
      }
      const testid = attrText(node, "data-testid").toLowerCase();
      if (testid.indexOf("tool") >= 0 || testid.indexOf("citation") >= 0) {
        // Tool/citation containers have varying structures; preserve the text
        // and mark the component rather than pretending it is ordinary prose.
        emit({ kind: "unsupported", component: testid.slice(0, 80) || "tool" });
      }
      for (const child of childNodesOf(node as ElementLike)) visit(child, depth + 1, output);
    };
    for (const child of childNodesOf(root)) visit(child, 0, blocks);
    // Bound the serialized result as well as traversal: an SVG or table can
    // occupy much more of the event than a paragraph with the same block count.
    if (limited || utf8Length(JSON.stringify(blocks)) > MAX_STRUCTURE_BYTES) {
      warnings.push("structure_capture_limited");
      while (blocks.length > 0 && utf8Length(JSON.stringify(blocks)) > MAX_STRUCTURE_BYTES) {
        blocks.pop();
      }
    }
    return blocks;
  }

  function assetsFromMessage(
    messageKey: string,
    roleElement: ElementLike,
    root: ElementLike,
  ): AssetSnapshot[] {
    const assets: AssetSnapshot[] = [];
    const seen: Record<string, boolean> = {};
    const add = (element: ElementLike | DomChildLike, fallbackName: string | null): void => {
      const inlineImage = observedImage(element, messageKey);
      if (!inlineImage && tagNameOf(element) === "img" && !imageUsable(element as ElementLike)) return;
      const display =
        attrText(element, "alt") ||
        attrText(element, "title") ||
        attrText(element, "download") ||
        fallbackName ||
        (inlineImage ? "内嵌图片" : "");
      const rawStableId =
        attrText(element, "data-asset-id") ||
        attrText(element, "data-file-id");
      const stableId = rawStableId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 96);
      // A lazy inline image has no stable key until its source loads. Keep
      // the layout slot, but never turn its temporary position into a file.
      if (!inlineImage && !stableId && tagNameOf(element) === "img") {
        const img = element as unknown as HTMLImageElement;
        const source = img.currentSrc || attrText(element, "src");
        if (inlineImageUrl(source) || chatGptImageBlobUrl(source) ||
            (attr(element, "data-mime") === null && (!source || img.complete === false))) return;
      }
      const key = inlineImage ? inlineImage.key : stableId.length > 0
        ? `${messageKey}:asset:${stableId}`
        : `${messageKey}:asset:${assets.length}`;
      if (seen[key]) return;
      seen[key] = true;
      const warnings: string[] = [];
      if (stableId.length === 0) warnings.push("asset_identity_provisional");
      if (display.length === 0) warnings.push("asset_name_missing");
      const declaredMime = attrText(element, "data-mime") || attrText(element, "type") || "";
      const inferredMime = CCA.assetMimeFor(declaredMime, "", display);
      const mime = inferredMime === "application/octet-stream" ? null : inferredMime;
      if (!mime) warnings.push("asset_mime_unknown");
      const suggestedFilename = CCA.assetSuggestedFilename(display, mime, assets.length);
      assets.push({
        assetKey: key,
        ...(inlineImage ? { inlineImageUrl: inlineImage.url } : {}),
        displayName: display.length > 0 ? display.slice(0, 300) : null,
        suggestedFilename,
        mimeHint: mime ? mime.slice(0, 120) : null,
        byteSizeHint: parseSize(attrText(element, "data-size") || attrText(element, "data-bytes")),
        warnings,
      });
    };
    for (const img of toArray(root.querySelectorAll("img"))) {
      add(img, null);
    }
    for (const attachment of toArray(roleElement.querySelectorAll('[data-testid*="attachment"]'))) {
      add(attachment, textOf(attachment) || null);
    }
    void roleElement;
    return assets.slice(0, 32);
  }

  function explicitStreamState(element: ElementLike): StreamState | null {
    const direct = attrText(element, "data-message-streaming").toLowerCase();
    if (direct === "true" || direct === "streaming") return "streaming";
    if (direct === "false" || direct === "complete" || direct === "settled") return "settled";
    const state = attrText(element, "data-stream-state").toLowerCase();
    if (state === "streaming" || state === "in_progress" || state === "partial") return "streaming";
    if (state === "settled" || state === "complete" || state === "completed") return "settled";
    return null;
  }

  function contentRoot(roleElement: ElementLike): ElementLike {
    try {
      return (
        roleElement.querySelector(".markdown") ??
        roleElement.querySelector("[data-message-content]") ??
        roleElement.querySelector(".whitespace-pre-wrap") ??
        roleElement
      );
    } catch {
      return roleElement;
    }
  }

  /** Whitespace normalization only; never remove plausible message text. */
  function normalizeText(value: string): string {
    return value
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  /** Visible text with UI-control subtrees skipped and DOM block semantics preserved. */
  function visibleText(node: ElementLike | DomChildLike | null | undefined): string {
    const parts: string[] = [];
    const collect = (current: ElementLike | DomChildLike | null | undefined): void => {
      if (!current) return;
      if ((current as DomChildLike).nodeType === 3) {
        parts.push(String(current.textContent ?? ""));
        return;
      }
      if (shouldSkip(current)) return;
      if (attr(current, "data-oai-writing-block-surface") !== null) {
        const draft = writingMarkdown(current);
        if (draft) {
          parts.push("\n", draft, "\n");
          return;
        }
      }
      const tag = tagNameOf(current);
      if (tag === "br") {
        parts.push("\n");
        return;
      }
      const isBlock = BLOCK_TAGS[tag] === true;
      const isCell = tag === "td" || tag === "th";
      if (isBlock) parts.push("\n");
      if (isCell) parts.push("\t");
      const children = childNodesOf(current);
      if (children.length === 0) {
        parts.push(String(current.textContent ?? ""));
      } else {
        for (const child of children) collect(child);
      }
      if (isCell) parts.push("\t");
      if (isBlock) parts.push("\n");
    };
    collect(node);
    return normalizeText(parts.join(""));
  }

  export interface ChatGptReadOptions {
    tabSessionId?: string;
    pagePath?: string;
    selectorConfidence?: number;
  }

  interface PendingTabState {
    instance: number;
    path: string;
    keys: string[];
    nodeTokens: string[];
    contents: string[];
    hadMessages: boolean;
    hasStableMessages: boolean;
    stableSeen: boolean;
  }
  const PENDING_TAB_STATE: Record<string, PendingTabState> = {};
  const DOM_NODE_TOKENS = new WeakMap<object, string>();
  let domTokenSequence = 0;

  /** Opaque node identity; never derived from text or a provider ID. */
  function domTokenFor(element: ElementLike): string {
    const key = element as unknown as object;
    const existing = DOM_NODE_TOKENS.get(key);
    if (existing !== undefined) return existing;
    domTokenSequence += 1;
    const token = `dom:${domTokenSequence}`;
    DOM_NODE_TOKENS.set(key, token);
    return token;
  }

  function messageContentSignature(message: MessageSnapshot): string {
    return JSON.stringify([
      message.role,
      message.contentKind,
      message.text,
      message.structure === undefined ? [] : message.structure,
    ]);
  }

  function contentSignatures(messages: MessageSnapshot[]): string[] {
    return messages.map((message) => messageContentSignature(message));
  }

  function sameSignatures(left: string[], right: string[]): boolean {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }

  function pendingConversationState(tabSessionId: string): PendingTabState | null {
    return Object.prototype.hasOwnProperty.call(PENDING_TAB_STATE, tabSessionId)
      ? PENDING_TAB_STATE[tabSessionId]
      : null;
  }

  /** Start a new provisional identity only when observations prove a lifecycle break. */
  function resolvePendingConversationKey(
    tabSessionId: string,
    pathname: string,
    messages: MessageSnapshot[],
  ): string {
    const keys = messages.map((message) => message.messageKey);
    const tokens = messages.map((message) => message.domToken ?? "");
    const contents = contentSignatures(messages);
    const allStable = messages.length > 0 && messages.every((message) => message.stable);
    const previous = pendingConversationState(tabSessionId);
    let instance = 1;
    if (previous !== null) {
      const tokenOverlap = tokens.some(
        (nodeToken) => nodeToken.length > 0 && previous.nodeTokens.indexOf(nodeToken) >= 0,
      );
      // A message may be re-rendered while its provider ID is assigned later.
      // That is the same pending chat if the content/roles are unchanged and
      // the previous observation had no stable message identities at all.
      const identifierUpgrade =
        !previous.hasStableMessages && allStable && sameSignatures(previous.contents, contents);
      const lifecycleBreak =
        previous.stableSeen ||
        previous.path !== pathname ||
        (previous.hadMessages && messages.length === 0) ||
        (!tokenOverlap && !identifierUpgrade);
      instance = lifecycleBreak ? previous.instance + 1 : previous.instance;
    }
    PENDING_TAB_STATE[tabSessionId] = {
      instance,
      path: pathname,
      keys,
      nodeTokens: tokens,
      contents,
      hadMessages: messages.length > 0,
      hasStableMessages: allStable,
      stableSeen: false,
    };
    return `chatgpt-pending:${tabSessionId}:${instance}`;
  }

  /**
   * A new chat can briefly use /c/local-chatgpt:<id> and then /c/<uuid> while
   * the visible owner is still local. Reuse the existing pending instance when
   * the DOM node evidence overlaps; this keeps the assistant/content in the
   * same pending record instead of dropping the post-URL messages.
   */
  function reusePendingForUrlTransition(
    tabSessionId: string,
    pathname: string,
    messages: MessageSnapshot[],
  ): string | null {
    const previous = pendingConversationState(tabSessionId);
    if (previous === null) return null;
    const tokens = messages.map((message) => message.domToken ?? "");
    const tokenOverlap = tokens.some(
      (nodeToken) => nodeToken.length > 0 && previous.nodeTokens.indexOf(nodeToken) >= 0,
    );
    if (!tokenOverlap) return null;
    const allStable = messages.length > 0 && messages.every((message) => message.stable);
    PENDING_TAB_STATE[tabSessionId] = {
      ...previous,
      path: pathname,
      keys: messages.map((message) => message.messageKey),
      nodeTokens: tokens,
      contents: contentSignatures(messages),
      hadMessages: messages.length > 0,
      hasStableMessages: allStable,
    };
    return `chatgpt-pending:${tabSessionId}:${previous.instance}`;
  }

  function markStableTab(
    tabSessionId: string,
    pathname: string,
    messages: MessageSnapshot[],
  ): void {
    const previous = pendingConversationState(tabSessionId);
    if (previous === null) {
      PENDING_TAB_STATE[tabSessionId] = {
        instance: 0,
        path: pathname,
        keys: [],
        nodeTokens: [],
        contents: [],
        hadMessages: false,
        hasStableMessages: false,
        stableSeen: true,
      };
      return;
    }
    const tokens = messages.map((message) => message.domToken ?? "");
    const overlap = tokens.some(
      (nodeToken) => nodeToken.length > 0 && previous.nodeTokens.indexOf(nodeToken) >= 0,
    );
    // Do not let a URL-only transition commit the pending lifecycle. If the
    // stable snapshot still shows the previous pending DOM (or no DOM at all),
    // retain the pending path/instance so a return does not fabricate a new one.
    const observedNewDom = messages.length > 0 && !overlap;
    const stableSeen = previous.stableSeen || observedNewDom;
    PENDING_TAB_STATE[tabSessionId] = {
      ...previous,
      path: observedNewDom ? pathname : previous.path,
      stableSeen,
    };
  }

  /**
   * M2.4 modern ChatGPT turn schema (observed 2026-10 on the live page):
   *   main[data-app-shell-main-surface]
   *     div[data-turn-key]                         (turn; key = user message id)
   *       [data-user-message-bubble]               (optional user bubble)
   *       div[data-chatgpt-selection-conversation-id][data-chatgpt-selection-message-id]
   *         div[data-dil-message-id]               (assistant DIL renderer)
   *   Several mains can be mounted; hidden swipe/history pages are display:none.
   */
  function modernMainHasRects(element: ElementLike): boolean {
    const callable = element as unknown as { getClientRects?: () => ArrayLike<unknown> };
    if (typeof callable.getClientRects !== "function") return true;
    try {
      return callable.getClientRects().length > 0;
    } catch {
      return false;
    }
  }

  function modernMains(document: DocumentLike): ElementLike[] {
    const preferred = toArray(document.querySelectorAll("main[data-app-shell-main-surface]"));
    return preferred.length > 0 ? preferred : toArray(document.querySelectorAll("main"));
  }

  function modernSelectionConversationIds(main: ElementLike): string[] {
    const ids: string[] = [];
    for (const element of toArray(main.querySelectorAll("[data-chatgpt-selection-conversation-id]"))) {
      const value = attrText(element, "data-chatgpt-selection-conversation-id").trim();
      if (value.length > 0 && ids.indexOf(value) < 0) ids.push(value);
    }
    return ids;
  }

  function modernHasVisibleTurn(main: ElementLike): number {
    return toArray(main.querySelectorAll("[data-turn-key]")).filter((turn) => modernMainHasRects(turn)).length;
  }

  function modernChooseActiveMain(
    document: DocumentLike,
    stableId: string | null,
  ): { main: ElementLike | null; mismatch: boolean; ownerIdsPresent: boolean; ownerPending?: boolean } {
    const candidates = modernMains(document).filter(
      (main) => toArray(main.querySelectorAll("[data-turn-key]")).length > 0,
    );
    if (candidates.length === 0) return { main: null, mismatch: false, ownerIdsPresent: false };
    const withOwners = candidates.filter((main) => modernSelectionConversationIds(main).length > 0);
    // Activity is visibility. A hidden swipe/history page must never be chosen
    // merely because its owner id satisfies the URL.
    const visible = candidates.filter((main) => modernMainHasRects(main));
    if (visible.length === 0) {
      return { main: null, mismatch: false, ownerIdsPresent: withOwners.length > 0 };
    }
    if (stableId !== null) {
      const visibleWithOwners = visible.filter(
        (main) => modernSelectionConversationIds(main).length > 0,
      );
      const matching = visibleWithOwners.filter(
        (main) => modernSelectionConversationIds(main).indexOf(stableId) >= 0,
      );
      if (matching.length > 0) {
        matching.sort(
          (left, right) => modernHasVisibleTurn(right) - modernHasVisibleTurn(left),
        );
        return { main: matching[0], mismatch: false, ownerIdsPresent: true };
      }
      // A newly created chat may have a stable /c/<uuid> URL while its visible
      // owner is still the ChatGPT-local pending key. This is not a conflicting
      // conversation: keep it pending under the URL key until the owner upgrades.
      if (
        visibleWithOwners.length > 0 &&
        visibleWithOwners.every((main) =>
          modernSelectionConversationIds(main).every((id) => /^local-chatgpt:/.test(id)),
        )
      ) {
        visible.sort(
          (left, right) => modernHasVisibleTurn(right) - modernHasVisibleTurn(left),
        );
        return {
          main: visible[0],
          mismatch: false,
          ownerIdsPresent: true,
          ownerPending: true,
        };
      }
      // A visible active main with an explicit different stable owner is a
      // mismatch. Do not fall back to a hidden main that happens to match URL.
      if (visibleWithOwners.length > 0) {
        return { main: null, mismatch: true, ownerIdsPresent: true };
      }
    }
    visible.sort((left, right) => modernHasVisibleTurn(right) - modernHasVisibleTurn(left));
    return {
      main: visible[0],
      mismatch: false,
      ownerIdsPresent: withOwners.length > 0,
    };
  }

  function modernId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length < 1 || trimmed.length > 256) return null;
    if (trimmed === "undefined" || trimmed === "null") return null;
    return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : null;
  }

  function modernUserContainer(turn: ElementLike): ElementLike | null {
    const containers = toArray(turn.querySelectorAll("[data-chatgpt-search-message-ids]"));
    for (const container of containers) {
      if (container.querySelector("[data-user-message-bubble]") !== null) return container;
    }
    return null;
  }

  function modernUserId(turn: ElementLike, userBubble: ElementLike | null): string | null {
    if (userBubble === null) return null;
    const container = modernUserContainer(turn);
    const raw = container === null ? "" : attrText(container, "data-chatgpt-search-message-ids");
    const first = raw.split(/[,\s]+/).filter(Boolean)[0];
    return modernId(first) ?? modernId(attrText(turn, "data-turn-key"));
  }

  function modernAssistantRoots(turn: ElementLike): { root: ElementLike; id: string | null; suspectedDilFallback: boolean }[] {
    const selections = toArray(turn.querySelectorAll("[data-chatgpt-selection-message-id]"));
    if (selections.length > 0) {
      return selections.map((root) => ({
        root,
        id:
          modernId(attrText(root, "data-chatgpt-selection-message-id")) ??
          modernId(attrText(root, "data-dil-message-id")),
        suspectedDilFallback: false,
      }));
    }
    const dilRoots = toArray(turn.querySelectorAll("[data-dil-message-id]")).filter(
      (root) => modernTextLength(root) > 0,
    );
    // A single turn can contain several independently attributed responses.
    if (dilRoots.length > 1) {
      const sources = new Set(toArray(turn.querySelectorAll("[data-dil-source-message-id]"))
        .map(source => modernId(attrText(source, "data-dil-source-message-id"))));
      const seen = new Set<string>();
      const responses = [];
      for (const root of dilRoots) {
        const id = modernId(attrText(root, "data-dil-message-id"));
        if (id && sources.has(id) && !seen.has(id)) {
          seen.add(id);
          responses.push({ root, id, suspectedDilFallback: false });
        }
      }
      if (responses.length > 1) return responses;
    }
    if (dilRoots.length === 0) {
      return toArray(turn.querySelectorAll("[data-response-body]"))
        .filter((root) => root.querySelector(GENERATED_GALLERY) !== null)
        .map((root) => ({
          root,
          id: modernId(attrText(root, "data-chatgpt-search-message-ids")),
          suspectedDilFallback: false,
        }));
    }
    return [{
      root: dilRoots[0],
      id: modernId(attrText(dilRoots[0], "data-dil-message-id")),
      suspectedDilFallback: dilRoots.length > 1,
    }];
  }

  function modernTextLength(element: ElementLike): number {
    return visibleText(element).length;
  }

  function modernTurnState(turn: ElementLike): string | null {
    const state = turn.querySelector("[data-talvt-turn-state]");
    return state === null ? null : attrText(state, "data-talvt-turn-state").trim();
  }

  function modernStreamState(
    turn: ElementLike,
    stopButton: boolean,
    isLastAssistant: boolean,
  ): { streamState: StreamState; inferred: boolean } {
    const value = (modernTurnState(turn) ?? "").toLowerCase();
    if (/stream|in[_-]?progress|partial|generat/.test(value)) {
      return { streamState: "streaming", inferred: false };
    }
    if (/complete|settled|done/.test(value)) {
      return { streamState: "settled", inferred: false };
    }
    if (stopButton && isLastAssistant) return { streamState: "streaming", inferred: false };
    return { streamState: "settled", inferred: true };
  }

  function parseModernChatGptPage(
    document: DocumentLike,
    location: LocationLike,
    options?: ChatGptReadOptions,
  ): PageSnapshot | null | undefined {
    const modernTurnCount = toArray(document.querySelectorAll("[data-turn-key]")).length;
    if (modernTurnCount === 0) return undefined;
    const pathname = locationField(location, "pathname");
    if (/^\/auth\//.test(pathname) || /^\/login/.test(pathname)) return null;
    const stableId = conversationIdFromLocation(location);
    const tabSessionId = options && options.tabSessionId ? options.tabSessionId : "tab";
    const choice = modernChooseActiveMain(document, stableId);
    const stable = stableId !== null && choice.ownerPending !== true;
    const urlPending = stableId !== null && choice.ownerPending === true;
    const warnings: string[] = ["visible_dom_only", "modern_turn_schema"];
    if (choice.ownerIdsPresent === false) warnings.push("conversation_owner_attr_missing");
    if (urlPending) warnings.push("pending_local_conversation_owner");
    if (choice.mismatch) {
      warnings.push("dom_conversation_mismatch");
      return {
        conversation: {
          conversationKey: stableId === null ? `chatgpt-pending:${tabSessionId}:1` : `chatgpt:${stableId}`,
          stable,
          title: conversationTitle(document),
        },
        messages: [],
        warnings: uniqueStrings(warnings),
        selectorConfidence: 0.2,
        pagePath: pathname,
        adapterState: "untested",
        unsupportedCount: 0,
        provisionalCount: 0,
        domConversationMismatch: true,
      };
    }
    const main = choice.main;
    if (main === null) {
      warnings.push("no_active_conversation_dom");
      if (stable) warnings.push("dom_conversation_mismatch");
      return {
        conversation: {
          conversationKey: stableId === null ? `chatgpt-pending:${tabSessionId}:1` : `chatgpt:${stableId}`,
          stable,
          title: conversationTitle(document),
        },
        messages: [],
        warnings: uniqueStrings(warnings),
        selectorConfidence: 0.2,
        pagePath: pathname,
        adapterState: "untested",
        unsupportedCount: 0,
        provisionalCount: 0,
        domConversationMismatch: stable,
      };
    }

    const stopButton = Boolean(document.querySelector(STOP_SELECTOR));
    const turns = toArray(main.querySelectorAll("[data-turn-key]"));
    const messages: MessageSnapshot[] = [];
    let unsupportedCount = 0;
    let provisionalCount = 0;
    let turnWithoutAssistant = 0;
    let assistantWithoutUser = 0;
    let logicalIndex = 0;
    for (const turn of turns) {
      const userBubble = turn.querySelector("[data-user-message-bubble]");
      // Some image-only user turns are rendered as a user role root without the
      // optional bubble wrapper.  Do not drop them just because the bubble
      // attribute is absent.
      const userRoot = userBubble ?? turn.querySelector('[data-message-author-role="user"]');
      const userId = modernUserId(turn, userRoot);
      if (userRoot !== null) {
        const messageWarnings: string[] = [];
        let messageKey: string;
        let messageStable = true;
        if (userId !== null) {
          messageKey = `chatgpt:${userId}`;
        } else {
          messageKey = `chatgpt-prov:${tabSessionId}:user:${logicalIndex}`;
          messageStable = false;
          provisionalCount += 1;
          messageWarnings.push("provisional_message_key");
        }
        const blocks = extractBlocks(userRoot, messageWarnings, messageKey);
        const text = visibleText(userRoot);
        const assets = assetsFromMessage(messageKey, userRoot, userRoot);
        if (text.length > 0 || blocks.length > 0 || assets.length > 0) {
          if (text.length === 0) messageWarnings.push("non_text_content");
          messageWarnings.push("parent_relationship_unknown");
          messages.push({
            messageKey,
            stable: messageStable,
            role: "user",
            text,
            contentKind: blocks.length > 0 ? "markdown" : "text",
            streamState: "settled",
            parentKey: null,
            assets,
            warnings: uniqueStrings(messageWarnings),
            domIndex: logicalIndex,
            domToken: domTokenFor(userRoot),
            structure: blocks,
          });
          logicalIndex += 1;
        }
      }

      const assistantRoots = modernAssistantRoots(turn);
      if (assistantRoots.length === 0 && userRoot !== null) turnWithoutAssistant += 1;
      for (let rootIndex = 0; rootIndex < assistantRoots.length; rootIndex += 1) {
        const entry = assistantRoots[rootIndex];
        const messageWarnings: string[] = [];
        const assistantId = entry.id;
        let messageKey: string;
        let messageStable = true;
        if (assistantId !== null) {
          messageKey = `chatgpt:${assistantId}`;
        } else {
          messageKey = `chatgpt-prov:${tabSessionId}:assistant:${logicalIndex}`;
          messageStable = false;
          provisionalCount += 1;
          messageWarnings.push("provisional_message_key");
        }
        if (userRoot === null) {
          assistantWithoutUser += 1;
          messageWarnings.push("assistant_without_user_bubble");
        }
        if (entry.suspectedDilFallback) messageWarnings.push("dil_fallback_ambiguous");
        const blocks = extractBlocks(entry.root, messageWarnings, messageKey);
        const text = visibleText(entry.root);
        const assets = assetsFromMessage(messageKey, entry.root, entry.root);
        if (text.length === 0 && blocks.length === 0 && assets.length === 0) continue;
        if (text.length === 0) messageWarnings.push("non_text_content");
        const unsupported = blocks.filter((block) => block.kind === "unsupported").length;
        unsupportedCount += unsupported;
        if (unsupported > 0) messageWarnings.push("unsupported_ui");
        if (blocks.some((block) => block.kind === "code" || block.kind === "table" || block.kind === "heading" || block.kind === "list")) {
          messageWarnings.push("rich_text_structure_captured");
        }
        const stream = modernStreamState(
          turn,
          stopButton,
          rootIndex === assistantRoots.length - 1 &&
            turns.indexOf(turn) === turns.length - 1,
        );
        if (stream.inferred) messageWarnings.push("stream_settled_inferred");
        messageWarnings.push("parent_relationship_unknown");
        messages.push({
          messageKey,
          stable: messageStable,
          role: "assistant",
          text,
          contentKind: blocks.length > 0 ? "markdown" : "text",
          streamState: stream.streamState,
          parentKey: null,
          assets,
          warnings: uniqueStrings(messageWarnings),
          domIndex: logicalIndex,
          domToken: domTokenFor(entry.root),
          structure: blocks,
        });
        logicalIndex += 1;
      }
    }

    if (turnWithoutAssistant > 0) warnings.push("turn_without_assistant");
    if (assistantWithoutUser > 0) warnings.push("assistant_without_user_bubble");
    if (provisionalCount > 0) warnings.push("provisional_message_keys");
    if (unsupportedCount > 0) warnings.push("unsupported_ui_count");
    if (messages.length === 0) warnings.push("no_visible_messages");
    if (
      stable &&
      messages.length > 0 &&
      toArray(main.querySelectorAll("[data-chatgpt-selection-message-id]")).length === 0
    ) {
      warnings.push("conversation_owner_attr_missing");
    }

    let conversationKey = stableId === null ? "" : `chatgpt:${stableId}`;
    if (stable) {
      markStableTab(tabSessionId, pathname, messages);
    } else if (urlPending) {
      conversationKey =
        reusePendingForUrlTransition(tabSessionId, pathname, messages) ??
        `chatgpt:${stableId}`;
    } else {
      conversationKey = resolvePendingConversationKey(tabSessionId, pathname, messages);
    }
    const adapterState: AdapterState =
      messages.length === 0 ? "untested" : unsupportedCount > 0 ? "partially_supported" : "supported";
    return {
      conversation: { conversationKey, stable, title: conversationTitle(document, messages.length ? undefined : pathname) },
      messages,
      warnings: uniqueStrings(warnings),
      selectorConfidence:
        options && typeof options.selectorConfidence === "number"
          ? options.selectorConfidence
          : messages.length > 0
            ? 0.8
            : 0.4,
      pagePath: pathname,
      adapterState,
      unsupportedCount,
      provisionalCount,
      domConversationMismatch: false,
    };
  }


  /**
   * Read the currently visible conversation. Returns null only when the page
   * is not a ChatGPT page or is an auth/unsupported shell; individual unknown
   * messages are represented as warnings instead of dropping the whole page.
   */
  export function readChatGptPage(
    document: DocumentLike,
    location: LocationLike,
    options?: ChatGptReadOptions,
  ): PageSnapshot | null {
    if (!isChatGptPage(document, location)) return null;
    const pathname = locationField(location, "pathname");
    if (/^\/auth\//.test(pathname) || /^\/login/.test(pathname)) return null;

    const modern = parseModernChatGptPage(document, location, options);
    if (modern !== undefined) return modern;

    const stableId = conversationIdFromLocation(location);
    const tabSessionId = options && options.tabSessionId ? options.tabSessionId : "tab";
    const stable = stableId !== null;
    let conversationKey = stableId ? `chatgpt:${stableId}` : "";
    const warnings: string[] = ["visible_dom_only"];
    if (!stable) warnings.push("provisional_conversation_key");

    let roleElements: ElementLike[] = [];
    try {
      roleElements = toArray(document.querySelectorAll(ROLE_SELECTOR_2));
    } catch {
      roleElements = [];
    }
    const stopButton = Boolean(document.querySelector(STOP_SELECTOR));
    const assistantIndexes: number[] = [];
    roleElements.forEach((element, index) => {
      if (attrText(element, "data-message-author-role").toLowerCase() === "assistant") assistantIndexes.push(index);
    });
    const lastAssistantIndex = assistantIndexes.length > 0 ? assistantIndexes[assistantIndexes.length - 1] : -1;

    const messages: MessageSnapshot[] = [];
    let unsupportedCount = 0;
    let provisionalCount = 0;
    roleElements.forEach((element, domIndex) => {
      const roleRaw = attrText(element, "data-message-author-role").toLowerCase();
      if (roleRaw !== "user" && roleRaw !== "assistant") return;
      const root = contentRoot(element);
      const id = attrText(element, "data-message-id").trim();
      if (isPlaceholderMessage(id, element)) return;

      const messageWarnings: string[] = [];
      let messageKey: string;
      let messageStable: boolean;
      if (id.length > 0 && id.length <= 512) {
        messageKey = `chatgpt:${id}`;
        messageStable = true;
      } else {
        // No content hash and no conversation key: a text change must not
        // silently change identity, and a pending-conversation upgrade must be
        // able to migrate the same DOM turn to its stable conversation.
        messageKey = `chatgpt-prov:${tabSessionId}:${roleRaw}:${domIndex}`;
        messageStable = false;
        provisionalCount += 1;
        messageWarnings.push("provisional_message_key");
      }
      messageWarnings.push("parent_relationship_unknown");

      // Extract structure/assets before deciding that the turn is empty: an
      // image-only, attachment-only or canvas-only turn is still content.
      const blocks = extractBlocks(root, messageWarnings, messageKey);
      const text = visibleText(root);
      const assets = assetsFromMessage(messageKey, element, root);
      if (text.length === 0 && blocks.length === 0 && assets.length === 0) return;
      if (text.length === 0) messageWarnings.push("non_text_content");
      const unsupported = blocks.filter((block) => block.kind === "unsupported").length;
      unsupportedCount += unsupported;
      if (unsupported > 0) messageWarnings.push("unsupported_ui");
      if (blocks.some((block) => block.kind === "code" || block.kind === "table" || block.kind === "heading" || block.kind === "list")) {
        messageWarnings.push("rich_text_structure_captured");
      }
      const explicit = explicitStreamState(element);
      let streamState: StreamState;
      if (explicit !== null) {
        streamState = explicit;
      } else if (roleRaw === "user") {
        streamState = "settled";
      } else if (stopButton && domIndex === lastAssistantIndex) {
        streamState = "streaming";
      } else {
        // ChatGPT usually removes the stop button when generation ends. This is
        // a heuristic, not proof, so it is recorded explicitly in warnings.
        streamState = "settled";
        messageWarnings.push("stream_settled_inferred");
      }

      const contentKind: ContentKind =
        blocks.length > 0 ? "markdown" : "text";
      messages.push({
        messageKey,
        stable: messageStable,
        role: roleRaw as MessageRole,
        text,
        contentKind,
        streamState,
        parentKey: null,
        assets,
        warnings: uniqueStrings(messageWarnings),
        domIndex,
        domToken: domTokenFor(element),
        structure: blocks,
      });
    });

    if (messages.length > 0 && messages[messages.length - 1].streamState === "streaming") {
      warnings.push("assistant_streaming");
    }
    if (stable) {
      markStableTab(tabSessionId, pathname, messages);
    } else {
      conversationKey = resolvePendingConversationKey(tabSessionId, pathname, messages);
    }
    if (provisionalCount > 0) warnings.push("provisional_message_keys");
    if (unsupportedCount > 0) warnings.push("unsupported_ui_count");
    if (messages.length === 0) warnings.push("no_visible_messages");
    const adapterState: AdapterState =
      messages.length === 0 ? "untested" : unsupportedCount > 0 ? "partially_supported" : "supported";
    return {
      conversation: { conversationKey, stable, title: conversationTitle(document, messages.length ? undefined : pathname) },
      messages,
      warnings: uniqueStrings(warnings),
      selectorConfidence:
        options && typeof options.selectorConfidence === "number"
          ? options.selectorConfidence
          : messages.length > 0
            ? 0.8
            : 0.4,
      pagePath: options && options.pagePath ? options.pagePath : pathname,
      adapterState,
      unsupportedCount,
      provisionalCount,
    };
  }
}
