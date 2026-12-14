/* CCA archive viewer — read-only, local only, no external requests. */
(function () {
  "use strict";

  var language = navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
  try { language = localStorage.getItem("cca.language") || language; } catch {}
  function ui(zh, en) { return language === "zh" ? zh : en; }

  var english = {
    "ChatGPT Archive": "ChatGPT Archive",
    "账号": "Account",
    "本机归档 · 只读": "Local archive · Read only",
    "本地归档": "Local archive",
    "选择一个会话开始阅读": "Select a conversation to start reading",
    "会话详情": "Conversation details",
    "证据来源": "Source",
    "最近快照": "Latest snapshot",
    "消息统计": "Messages",
    "最后更新": "Last updated",
    "跳过节点": "Skipped nodes",
    "归档提醒": "Archive warnings",
    "归档导航": "Archive navigation",
    "收起会话列表": "Collapse sidebar",
    "选择账号": "Select account",
    "搜索会话标题或消息…": "Search conversations or messages…",
    "搜索会话": "Search conversations",
    "展开会话列表": "Expand sidebar",
    "查看归档提醒": "View warnings",
    "刷新": "Refresh",
    "会话内容": "Conversation",
    "该会话的最近快照来自网页 DOM，可能缺少部分消息。": "The latest snapshot is from the web page. Some messages may be missing.",
    "部分附件只有引用记录，原件未备份。": "Some attachments have references only. The files were not saved.",
    "部分助手回复缺少对应的用户消息。": "Some assistant replies lack a corresponding user message.",
    "部分轮次缺少助手回复。": "Some turns have no assistant response.",
    "页面可能使用虚拟列表，捕获到的消息可能不完整。": "The page may use a virtual list. Some messages may be missing.",
    "历史数据中的当前分支不完整。": "The current history branch is incomplete.",
    "最近快照没有可见消息。": "No messages were visible in the latest snapshot.",
    "该会话仍在本地待归属。": "This conversation is waiting for a local owner.",
    "已验证备份": "Verified",
    "仅引用，未备份": "Reference only",
    "备份失败": "Backup failed",
    "本机历史归档": "Local archive",
    "（无标题会话）": "(Untitled)",
    "内嵌图片": "Inline image"
  };
  function label(value) {
    return language === "en" && Object.hasOwn(english, value) ? english[value] : value;
  }
  function conversationTitle(title) {
    return title === "（无标题会话）" ? label(title) : title;
  }
  function localizeShell() {
    document.documentElement.lang = ui("zh-CN", "en");
    document.title = ui("CCA 归档浏览", "CCA Archive");
    document.querySelectorAll("body *:not(script)").forEach(function (node) {
      if (!node.childElementCount && Object.hasOwn(english, node.textContent)) node.textContent = label(node.textContent);
      for (var key of ["title", "aria-label", "placeholder"]) {
        if (node.hasAttribute(key)) node.setAttribute(key, label(node.getAttribute(key)));
      }
    });
    var toggle = byId("viewer-language");
    toggle.textContent = ui("EN", "中文");
    toggle.title = ui("Switch to English", "切换到中文");
    toggle.onclick = function () {
      localStorage.setItem("cca.language", ui("en", "zh"));
      location.reload();
    };
  }

  var state = {
    accounts: [],
    account: null,
    conversations: [],
    total: 0,
    activeConversation: null,
    search: "",
    listSeq: 0,
    conversationSeq: 0,
    activeHit: null,
    accountsLoaded: false
  };

  var CONVERSATION_LIMIT = 100;
  var SEARCH_DEBOUNCE_MS = 250;

  function byId(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined && text !== null) { node.textContent = String(text); }
    return node;
  }

  function clear(node) {
    while (node.firstChild) { node.removeChild(node.firstChild); }
  }

  function formatDate(value) {
    if (!value) { return ""; }
    var date = new Date(value);
    if (isNaN(date.getTime())) { return String(value); }
    try {
      return date.toLocaleString(ui("zh-CN", "en-US"), {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit"
      });
    } catch (error) {
      return date.toISOString().replace("T", " ").slice(0, 16);
    }
  }

  function formatBytes(value) {
    if (!value && value !== 0) { return ""; }
    var units = ["B", "KB", "MB", "GB"];
    var size = Number(value);
    var index = 0;
    while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
    return size.toFixed(index === 0 ? 0 : 1) + " " + units[index];
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function appendInline(container, text) {
    if (text == null || text === "") return;
    var template = document.createElement("template");
    template.innerHTML = markdown.renderInline(String(text));
    container.appendChild(template.content);
  }

  // --- embedded markup (raw SVG / HTML fragments) -------------------------
  // Messages sometimes contain raw SVG diagrams or small HTML fragments.
  // They are rendered, but only through a strict allowlist: unknown tags are
  // unwrapped, dangerous tags dropped, attributes filtered, and links may only
  // point at http(s). Nothing here executes scripts or loads remote resources.
  var SVG_NS = "http://www.w3.org/2000/svg";
  var SAFE_SVG_TAGS = {
    svg: 1, g: 1, path: 1, rect: 1, circle: 1, ellipse: 1, line: 1, polyline: 1,
    polygon: 1, text: 1, tspan: 1, textpath: 1, defs: 1, lineargradient: 1,
    radialgradient: 1, stop: 1, clippath: 1, mask: 1, use: 1, title: 1, desc: 1,
    marker: 1, pattern: 1, symbol: 1, filter: 1, feblend: 1, fecolormatrix: 1,
    fegaussianblur: 1, feoffset: 1, femerge: 1, femergenode: 1,
  };
  var SAFE_HTML_TAGS = {
    a: 1, b: 1, strong: 1, i: 1, em: 1, u: 1, s: 1, strike: 1, del: 1, ins: 1,
    code: 1, br: 1, hr: 1, span: 1, sup: 1, sub: 1, small: 1, mark: 1, kbd: 1,
    abbr: 1, q: 1, cite: 1, var: 1, samp: 1, div: 1, p: 1, pre: 1, ul: 1, ol: 1,
    li: 1, table: 1, thead: 1, tbody: 1, tr: 1, td: 1, th: 1, blockquote: 1,
    h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1,
  };
  var DROP_TAGS = {
    script: 1, style: 1, iframe: 1, object: 1, embed: 1, link: 1, meta: 1,
    base: 1, form: 1, input: 1, button: 1, textarea: 1, select: 1, option: 1,
    audio: 1, video: 1, source: 1, track: 1, canvas: 1, img: 1, image: 1,
    foreignobject: 1, animate: 1, animatetransform: 1, animatemotion: 1, set: 1,
  };
  var SAFE_ATTRS = {
    title: 1, lang: 1, dir: 1, width: 1, height: 1, viewbox: 1,
    xmlns: 1, fill: 1, "fill-opacity": 1, "fill-rule": 1,
    "clip-rule": 1, stroke: 1, "stroke-width": 1, "stroke-linecap": 1, "stroke-linejoin": 1,
    "stroke-dasharray": 1, "stroke-opacity": 1, opacity: 1, d: 1, x: 1, y: 1,
    x1: 1, y1: 1, x2: 1, y2: 1, cx: 1, cy: 1, r: 1, rx: 1, ry: 1, points: 1,
    transform: 1, "text-anchor": 1, "dominant-baseline": 1, "font-size": 1,
    "font-weight": 1, "font-family": 1, "font-style": 1, "letter-spacing": 1,
    offset: 1, "stop-color": 1, "stop-opacity": 1, gradientunits: 1,
    gradienttransform: 1, patternunits: 1, "clip-path": 1, clippathunits: 1,
    mask: 1, "marker-end": 1, "marker-start": 1, "marker-mid": 1, href: 1,
    "aria-label": 1, "aria-hidden": 1, focusable: 1, preserveaspectratio: 1,
    textlength: 1, lengthadjust: 1, startoffset: 1, stddeviation: 1,
  };

  function stripTags(text) {
    return String(text || "").replace(/<[^>]*>/g, "");
  }

  // Turn a few common inline HTML constructs into markdown so the existing
  // markdown renderer can handle them together with markdown links/emphasis.
  function normalizeInlineHtml(text) {
    return String(text || "")
      .replace(/<a\b[^>]*?href\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, function (match, href, label) {
        return "[" + stripTags(label).trim() + "](" + href + ")";
      })
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>/gi, "**$2**")
      .replace(/<(i|em)\b[^>]*>([\s\S]*?)<\/\1>/gi, "*$2*")
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, "`$1`");
  }

  // Embedded diagrams are authored against their viewBox dimensions. ChatGPT's
  // own renderer drops such markup, so there is no reference scale to copy;
  // render at the authored size and let CSS shrink it on narrow screens instead
  // of stretching a small diagram across the whole message column.
  function normalizeSvgSize(svg) {
    var viewBox = String(svg.getAttribute("viewBox") || "").trim();
    var parts = viewBox.split(/[\s,]+/).map(Number);
    if (parts.length !== 4 || !parts.every(isFinite) || parts[2] <= 0 || parts[3] <= 0) {
      return;
    }
    svg.setAttribute("width", String(Math.round(parts[2])));
    svg.setAttribute("height", String(Math.round(parts[3])));
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.style.maxWidth = "100%";
    svg.style.height = "auto";
  }

  // The archived SVG markup is authored as JSX-like attribute names
  // (``fontSize``, ``textAnchor``, ``fillOpacity``). The HTML parser lowercases
  // them, so map them back onto the real SVG presentation attributes before the
  // allowlist check; otherwise they are dropped and the diagram renders skewed.
  var SVG_ATTR_ALIASES = {
    viewbox: "viewBox",
    preserveaspectratio: "preserveAspectRatio",
    fillopacity: "fill-opacity",
    fillrule: "fill-rule",
    strokewidth: "stroke-width",
    strokelinecap: "stroke-linecap",
    strokelinejoin: "stroke-linejoin",
    strokedasharray: "stroke-dasharray",
    strokeopacity: "stroke-opacity",
    textanchor: "text-anchor",
    dominantbaseline: "dominant-baseline",
    fontsize: "font-size",
    fontweight: "font-weight",
    fontfamily: "font-family",
    fontstyle: "font-style",
    letterspacing: "letter-spacing",
    stopcolor: "stop-color",
    stopopacity: "stop-opacity",
    gradientunits: "gradientUnits",
    gradienttransform: "gradientTransform",
    patternunits: "patternUnits",
    clippathunits: "clipPathUnits",
    clippath: "clip-path",
    markerstart: "marker-start",
    markermid: "marker-mid",
    markerend: "marker-end",
    textlength: "textLength",
    lengthadjust: "lengthAdjust",
    startoffset: "startOffset",
    stddeviation: "stdDeviation",
  };

  function normalizeSvgAttrName(name) {
    var lower = String(name || "").toLowerCase();
    return SVG_ATTR_ALIASES[lower] || lower;
  }

  var svgSequence = 0;
  function appendSanitized(node, parent, prefix) {
    if (node.nodeType === 3) {
      var textValue = String(node.nodeValue || "");
      // Template placeholders ({a.x}, {#each …}) inside an SVG cannot be
      // rendered: they come from UI component snippets, not static diagrams.
      if (parent.namespaceURI === SVG_NS && /[{}]/.test(textValue)) { return; }
      parent.appendChild(document.createTextNode(textValue));
      return;
    }
    if (node.nodeType !== 1) { return; }
    var name = (node.localName || node.tagName || "").toLowerCase();
    if (DROP_TAGS[name]) { return; }
    // Skip SVG elements whose attributes still contain template placeholders
    // so they do not produce invalid geometry (and console errors) in the
    // browser; text placeholders are skipped separately below.
    if (node.namespaceURI === SVG_NS && node.attributes) {
      var braceAttr = false;
      var checkIndex;
      for (checkIndex = 0; checkIndex < node.attributes.length; checkIndex += 1) {
        if (/[{}]/.test(String(node.attributes[checkIndex].value || ""))) {
          braceAttr = true;
          break;
        }
      }
      if (braceAttr) { return; }
    }
    var target;
    var inSvg = (parent && parent.namespaceURI === SVG_NS) || name === "svg";
    if (inSvg && SAFE_SVG_TAGS[name]) {
      target = document.createElementNS(SVG_NS, node.localName || name);
    } else if (SAFE_HTML_TAGS[name]) {
      target = document.createElement(name);
    } else {
      var wrapper = node.firstChild;
      while (wrapper) {
        var next = wrapper.nextSibling;
        appendSanitized(wrapper, parent, prefix);
        wrapper = next;
      }
      return;
    }
    if (name === "svg") prefix = "cca-svg-" + (++svgSequence) + "-";
    var attrIndex;
    for (attrIndex = 0; attrIndex < node.attributes.length; attrIndex += 1) {
      var attr = node.attributes[attrIndex];
      var rawName = String(attr.name || "");
      var normalizedName = normalizeSvgAttrName(rawName);
      var attrKey = normalizedName.toLowerCase();
      if (prefix && attrKey === "id" && /^(?:lineargradient|radialgradient|clippath|mask|marker)$/.test(name)
          && /^[\w:.-]+$/.test(attr.value)) {
        target.id = prefix + attr.value;
        continue;
      }
      if (attrKey.indexOf("on") === 0 || !SAFE_ATTRS[attrKey]) { continue; }
      if (attrKey === "href") {
        var permitted = target.namespaceURI === SVG_NS
          ? /^#[\w:.-]+$/.test(attr.value)
          : /^https?:\/\//i.test(attr.value);
        if (!permitted) continue;
      }
      if (/url\s*\(/i.test(attr.value) && !/^url\(#[\w:.-]+\)$/.test(attr.value)) continue;
      target.setAttribute(normalizedName, prefix && /^url\(#/.test(attr.value)
        ? attr.value.replace("url(#", "url(#" + prefix) : attr.value);
    }
    if (name === "a") {
      var href = target.getAttribute("href");
      if (href && /^https?:\/\//i.test(href)) {
        target.setAttribute("target", "_blank");
        target.setAttribute("rel", "noreferrer noopener");
      } else if (href) {
        target.removeAttribute("href");
      }
    }
    if (name === "svg") {
      normalizeSvgSize(target);
    }
    parent.appendChild(target);
    var child = node.firstChild;
    while (child) {
      var nextChild = child.nextSibling;
      appendSanitized(child, target, prefix);
      child = nextChild;
    }
  }

  function sanitizeMarkup(markup, container) {
    var template = document.createElement("template");
    template.innerHTML = String(markup || "");
    for (var child = template.content.firstChild; child; child = child.nextSibling) {
      appendSanitized(child, container);
    }
  }

  var MARKUP_BLOCK_RE = /^\s*<(?:svg|table|div|p|ul|ol|blockquote|h[1-6]|pre|section|figure)\b/i;
  var MARKUP_INLINE_RE = /<\s*(?:a|b|strong|i|em|u|s|code|br|span|kbd|sup|sub|mark)\b/i;

  function appendRich(parent, text) {
    var value = String(text == null ? "" : text);
    if (/<\s*svg\b/i.test(value)) {
      var block = el("div", "markup-block");
      sanitizeMarkup(value, block);
      parent.appendChild(block);
      return;
    }
    if (MARKUP_BLOCK_RE.test(value)) {
      var htmlBlock = el("div", "markup-block");
      sanitizeMarkup(value, htmlBlock);
      parent.appendChild(htmlBlock);
      return;
    }
    if (MARKUP_INLINE_RE.test(value)) {
      appendInline(parent, normalizeInlineHtml(value));
      return;
    }
    appendInline(parent, value);
  }

  var markdown = window.markdownit({ html: true, linkify: true });
  markdown.validateLink = function (url) { return /^https?:\/\//i.test(url); };
  markdown.renderer.rules.link_open = function (tokens, index, options, env, renderer) {
    tokens[index].attrSet("target", "_blank");
    tokens[index].attrSet("rel", "noopener noreferrer");
    return renderer.renderToken(tokens, index, options);
  };
  markdown.renderer.rules.image = function (tokens, index, options, env, renderer) {
    var alt = renderer.renderInlineAsText(tokens[index].children || [], options, env);
    return escapeHtml(alt ? ui("[图片：", "[Image: ") + alt + "]" : ui("[图片]", "[Image]"));
  };
  function stashMarkupBlock(source, env) {
    var block = el("div", "markup-block");
    sanitizeMarkup(source, block);
    if (env && Array.isArray(env.ccaMarkupBlocks)) {
      var slotIndex = env.ccaMarkupBlocks.length;
      env.ccaMarkupBlocks.push(block);
      return '<div class="cca-markup-slot" data-cca-slot="' + slotIndex + '"></div>';
    }
    return block.outerHTML;
  }
  markdown.renderer.rules.html_block = function (tokens, index, options, env) {
    var source = tokens[index].content;
    if (!MARKUP_BLOCK_RE.test(source)) return escapeHtml(source);
    return stashMarkupBlock(source, env);
  };
  markdown.renderer.rules.html_inline = function (tokens, index) {
    var source = tokens[index].content;
    // Only fixed inline tags are passed through. Attributes require the
    // allowlist used for complete HTML/SVG blocks.
    var tag = /^<(\/?)(strong|b|em|i|u|s|del|code|br|kbd|sup|sub|mark)\b[^>]*>$/i.exec(source);
    return tag ? "<" + tag[1] + tag[2].toLowerCase() + ">" : escapeHtml(source);
  };

  function renderMath(tex, display) {
    if (tex.length <= 16000) {
      try {
        return window.temml.renderToString(tex, {
          displayMode: display, throwOnError: true, trust: false, maxExpand: 200, maxSize: [20, 20],
        });
      } catch {
        // Preserve TeX when the notation is unsupported or over the limit.
      }
    }
    return display ? '<pre class="math"><code>' + escapeHtml(tex) + "</code></pre>" : escapeHtml(tex);
  }

  markdown.inline.ruler.before("escape", "cca_math", function (state, silent) {
    var start = state.pos;
    var source = state.src;
    var plainDollar = source[start] === "$" && source[start + 1] !== "$";
    var open = plainDollar ? "$" : source.slice(start, start + 2);
    if (open !== "$" && open !== "\\(") return false;
    var contentStart = start + open.length;
    if (plainDollar && /\s/.test(source[contentStart] || " ")) return false;
    var delimiter = plainDollar ? "$" : "\\)";
    var end = source.indexOf(delimiter, contentStart);
    while (plainDollar && end > contentStart && source[end - 1] === "\\") {
      end = source.indexOf(delimiter, end + 1);
    }
    if (end <= contentStart || end >= state.posMax) return false;
    var tex = source.slice(contentStart, end);
    if (tex.includes("\n") || (plainDollar && (/\s$/.test(tex) || /\d/.test(source[end + 1] || "")))) return false;
    if (!silent) state.push("cca_math", "math", 0).content = tex;
    state.pos = end + delimiter.length;
    return true;
  });

  markdown.block.ruler.before("fence", "cca_display_math", function (state, start, end, silent) {
    if (state.sCount[start] - state.blkIndent >= 4) return false;
    var line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
    var open = line.slice(0, 2);
    if (open !== "$$" && open !== "\\[") return false;
    var delimiter = open === "$$" ? "$$" : "\\]";
    var content = line.slice(2);
    var next = start + 1;
    while (!content.trimEnd().endsWith(delimiter) && next < end && next - start < 128 && content.length <= 16000) {
      var position = state.bMarks[next] + state.tShift[next];
      content += "\n" + state.src.slice(position, state.eMarks[next]);
      next += 1;
    }
    var trimmed = content.trimEnd();
    if (trimmed.length > 16000 || !trimmed.endsWith(delimiter)) return false;
    if (silent) return true;
    var token = state.push("cca_display_math", "math", 0);
    token.content = trimmed.slice(0, -2).trim();
    state.line = next;
    return true;
  }, { alt: ["paragraph"] });
  markdown.renderer.rules.cca_math = function (tokens, index) {
    return renderMath(tokens[index].content, false);
  };
  markdown.renderer.rules.cca_display_math = function (tokens, index) {
    return renderMath(tokens[index].content, true);
  };

  var ordinaryFence = markdown.renderer.rules.fence;
  markdown.renderer.rules.fence = function (tokens, index, options, env, renderer) {
    var token = tokens[index];
    if (/^(math|latex|tex)$/.test(token.info.trim())) return renderMath(token.content, true);
    if (/^\s*<svg\b[\s\S]*<\/svg>\s*$/i.test(token.content)) {
      return stashMarkupBlock(token.content, env);
    }
    return ordinaryFence(tokens, index, options, env, renderer);
  };

  var diagrams = new IntersectionObserver(function (entries, observer) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      var pre = entry.target;
      observer.unobserve(pre);
      var frame = el("iframe");
      frame.title = "Mermaid";
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("inert", "");
      frame.style.cssText = "width:100%;border:0;display:block;height:0";
      frame.onload = function () {
        var channel = new MessageChannel();
        channel.port1.onmessage = function (event) {
          var height = event.data;
          if (!Number.isFinite(height) || height < 0 || height > 50000) {
            channel.port1.close();
            frame.remove();
            return;
          }
          frame.style.height = height + "px";
          if (height && !pre.parentElement.classList.contains("mermaid-source")) {
            var details = el("details", "mermaid-source");
            var summary = el("summary");
            summary.textContent = ui("Mermaid 源码", "Mermaid source");
            pre.replaceWith(details);
            details.append(summary, pre);
          }
        };
        frame.contentWindow.postMessage(pre.textContent, "*", [channel.port2]);
      };
      frame.src = "/viewer/diagram.html";
      pre.before(frame);
    });
  }, { rootMargin: "400px" });

  function renderMarkdown(container, text) {
    var env = { ccaMarkupBlocks: [] };
    var template = document.createElement("template");
    template.innerHTML = markdown.render(String(text), env);
    var slots = template.content.querySelectorAll(".cca-markup-slot[data-cca-slot]");
    slots.forEach(function (slot) {
      var idx = Number(slot.getAttribute("data-cca-slot"));
      var block = env.ccaMarkupBlocks[idx];
      if (block) slot.replaceWith(block);
      else slot.remove();
    });
    container.appendChild(template.content);
  }

  function appendInlineRich(node, text) {
    var value = String(text == null ? "" : text);
    if (MARKUP_INLINE_RE.test(value)) {
      appendInline(node, normalizeInlineHtml(value));
    } else {
      appendInline(node, value);
    }
  }

  // --- structure blocks ---------------------------------------------------
  // GenUI widgets are authored as component markup (<radio-group>, <checkbox>,
  // <input>, <slider>, <select>) with hidden per-option prompts and defaults.
  // The export keeps that markup; this renders a read-only, static view of the
  // widget: every option (or field) with its label, default state and the
  // hidden prompt shown as a second, dimmer line.
  function renderWidget(container, block) {
    var box = el("div", "widget-box");
    var controls = Array.isArray(block.controls) ? block.controls : [];
    if (controls.length === 0 && Array.isArray(block.options)) {
      controls = [{
        type: "choice",
        question: block.question,
        default: block.default,
        label: "",
        options: block.options,
      }];
    }
    if (block.grouped && controls.length) {
      renderGroupedOptions(box, block);
      controls = [];
    }
    var shownMarkup = new Set();
    for (var index = 0; index < controls.length; index += 1) {
      var control = controls[index] || {};
      var type = String(control.type || "unknown");
      if (control.unresolved === true) {
        var raw = String(control.raw || "");
        if (shownMarkup.has(raw)) continue;
        shownMarkup.add(raw);
        var rawControl = el("details", "widget-control");
        rawControl.appendChild(el("summary", "widget-note", ui("查看动态控件原文", "View control source")));
        var rawPre = el("pre", "widget-raw");
        rawPre.textContent = raw;
        rawControl.appendChild(rawPre);
        box.appendChild(rawControl);
      } else if (type === "choice") {
        box.appendChild(renderChoiceControl(control));
      } else if (type === "checkbox-group") {
        box.appendChild(renderOptions(control, false));
      } else if (type === "text") {
        box.appendChild(renderTextControl(control));
      } else if (type === "select") {
        box.appendChild(renderSelectControl(control));
      } else if (type === "slider") {
        box.appendChild(renderSliderControl(control));
      } else {
        box.appendChild(el("p", "widget-note", ui("[未支持控件：", "[Unsupported control: ") + String(control.tag || type) + "]"));
      }
    }
    var submit = String(block.submit || "").trim();
    if (submit) { box.appendChild(el("p", "widget-submit", submit)); }
    renderPrompt(box, box, block.prompt, block.controls);
    container.appendChild(box);
  }

  function widgetQuestion(control) {
    var question = String(control.question || "").trim();
    return question ? el("p", "widget-question", question) : null;
  }

  function renderChoiceControl(control) {
    var group = el("div", "widget-control");
    var question = widgetQuestion(control);
    if (question) { group.appendChild(question); }
    var options = Array.isArray(control.options) ? control.options : [];
    var defaultValue = String(control.default == null ? "" : control.default);
    var list = el("ul", "choice-list");
    for (var index = 0; index < options.length; index += 1) {
      var option = options[index] || {};
      var value = String(option.value == null ? "" : option.value);
      var isDefault = defaultValue !== "" && value === defaultValue;
      var row = el("li", "choice-option" + (isDefault ? " is-default" : ""));
      var marker = el("span", "choice-marker" + (isDefault ? " is-default" : ""));
      marker.textContent = isDefault ? "●" : "○";
      marker.setAttribute("aria-hidden", "true");
      var body = el("div", "choice-body");
      var labelLine = el("p", "choice-label");
      labelLine.appendChild(el("span", "choice-text", String(option.label || "")));
      if (isDefault) { labelLine.appendChild(el("span", "choice-badge", ui("默认", "Default"))); }
      body.appendChild(labelLine);
      var prompt = String(option.prompt || "").trim();
      if (prompt) { body.appendChild(el("p", "choice-prompt", prompt)); }
      row.appendChild(marker);
      row.appendChild(body);
      list.appendChild(row);
    }
    group.appendChild(list);
    return group;
  }

  function renderOptions(control, collapsible) {
    var multi = control.type === "checkbox-group";
    var group = el(collapsible ? "details" : "div", "widget-control");
    if (collapsible) group.open = true;
    var title = el(collapsible ? "summary" : "div", "widget-question", control.question);
    if (collapsible) title.appendChild(el("span", "group-count"));
    if (control.question) group.appendChild(title);
    if (control.origin) group.appendChild(el("p", "widget-note", control.origin));
    if (control.description) group.appendChild(el("p", "group-description", control.description));
    var list = el("div", "gen-local-group");
    if (control.columns === 2) list.classList.add("choice-grid");
    list.setAttribute("role", multi ? "group" : "radiogroup");
    if (control.question) list.setAttribute("aria-label", control.question);
    var name = "archive-choice-" + (++localRadioGroup);
    var defaults = new Set(Array.isArray(control.defaults) ? control.defaults : []);
    var options = Array.isArray(control.options) ? control.options : [];
    options.forEach(function (option) {
      if (!option) return;
      var row = el("label", "gen-local-choice");
      var input = el("input");
      input.type = multi ? "checkbox" : "radio";
      input.name = name;
      input.value = option.value ?? option.label;
      input.defaultChecked = multi ? (option.checked ?? defaults.has(option.label)) : option.value === control.default;
      var label = el("span", "choice-body", option.label);
      var note = option.note || option.prompt;
      if (note) label.appendChild(el("span", "choice-prompt", note));
      row.append(input, label);
      list.appendChild(row);
    });
    group.appendChild(list);
    return group;
  }

  function renderGroupedOptions(box, block) {
    var multi = block.controls[0].type === "checkbox-group";
    var header = el("div", "widget-question", block.question);
    box.appendChild(header);
    var groups = block.controls.map(function (control) { return renderOptions(control, multi); });
    if (multi) {
      var total = el("span", "group-count");
      header.appendChild(total);
      var actions = el("div", "group-actions");
      box.appendChild(actions);
      function action(text, run) {
        var button = el("button", "", text);
        button.type = "button";
        button.addEventListener("click", run);
        actions.appendChild(button);
        return button;
      }
      function update() {
        var count = 0;
        var size = 0;
        groups.forEach(function (group) {
          var selected = group.querySelectorAll("input:checked").length;
          var length = group.querySelectorAll("input").length;
          group.querySelector(".group-count").textContent = selected + " / " + length;
          count += selected;
          size += length;
        });
        total.textContent = ui("已选 ", "Selected ") + count + " / " + size;
        toggle.textContent = groups.every(function (group) { return group.open; }) ? ui("收起全部", "Collapse all") : ui("展开全部", "Expand all");
      }
      function reset(restore) {
        box.querySelectorAll("input").forEach(function (input) { input.checked = restore && input.defaultChecked; });
        box.dispatchEvent(new Event("input"));
        update();
      }
      action(ui("恢复推荐", "Reset to suggested"), function () { reset(true); });
      action(ui("全部清空", "Clear all"), function () { reset(false); });
      var toggle = action("", function () {
        var expand = groups.some(function (group) { return !group.open; });
        groups.forEach(function (group) { group.open = expand; });
        update();
      });
      box.addEventListener("change", update);
      groups.forEach(function (group) { group.addEventListener("toggle", update); });
      update();
    }
    groups.forEach(function (group) { box.appendChild(group); });
  }

  function renderTextControl(control) {
    var group = el("div", "widget-control");
    var label = String(control.label || "").trim() || ui("输入框", "Input");
    group.appendChild(el("p", "widget-label", label));
    var field = el("div", "widget-field");
    var value = String(control.default == null ? "" : control.default);
    if (value) {
      field.appendChild(el("span", "widget-field-value", value));
    } else {
      field.appendChild(el("span", "widget-field-placeholder", String(control.placeholder || ui("（未填写）", "(empty)"))));
    }
    group.appendChild(field);
    var placeholder = String(control.placeholder || "").trim();
    if (placeholder && value) {
      group.appendChild(el("p", "choice-prompt", ui("提示：", "Hint: ") + placeholder));
    }
    return group;
  }

  function renderSelectControl(control) {
    var group = el("div", "widget-control");
    var label = String(control.label || "").trim() || ui("下拉选择", "Dropdown");
    group.appendChild(el("p", "widget-label", label));
    var options = Array.isArray(control.options) ? control.options : [];
    var defaultValue = String(control.default == null ? "" : control.default);
    var list = el("ul", "choice-list");
    for (var index = 0; index < options.length; index += 1) {
      var option = options[index] || {};
      var value = String(option.value == null ? "" : option.value);
      var isDefault = defaultValue !== "" && value === defaultValue;
      var row = el("li", "choice-option" + (isDefault ? " is-default" : ""));
      var marker = el("span", "choice-marker" + (isDefault ? " is-default" : ""));
      marker.textContent = isDefault ? "●" : "○";
      var body = el("div", "choice-body");
      var labelLine = el("p", "choice-label");
      labelLine.appendChild(el("span", "choice-text", String(option.label || value)));
      body.appendChild(labelLine);
      row.appendChild(marker);
      row.appendChild(body);
      list.appendChild(row);
    }
    if (!options.length) {
      group.appendChild(el("p", "widget-note", ui("选项由页面脚本生成，未能在导出文本中找到可选值。", "The original page generated these choices dynamically. No options were archived.")));
    } else {
      group.appendChild(list);
    }
    return group;
  }

  function renderSliderControl(control) {
    var group = el("div", "widget-control");
    var label = String(control.label || "").trim() || ui("滑块", "Slider");
    group.appendChild(el("p", "widget-label", label));
    var min = Number(control.min);
    var max = Number(control.max);
    if (!isFinite(min)) { min = 0; }
    if (!isFinite(max)) { max = 100; }
    var track = el("div", "widget-slider");
    var fill = el("div", "widget-slider-fill");
    var current = String(control.default == null ? "" : control.default).trim();
    var numeric = Number(current);
    var ratio = 0;
    if (isFinite(numeric) && max > min) { ratio = Math.min(1, Math.max(0, (numeric - min) / (max - min))); }
    fill.style.width = Math.round(ratio * 100) + "%";
    track.appendChild(fill);
    group.appendChild(track);
    var row = el("div", "gen-local-slider-row");
    var range = el("input", "gen-local-slider");
    range.type = "range";
    range.min = String(min);
    range.max = String(max);
    range.step = String(control.step == null ? 1 : control.step);
    range.value = current !== "" && isFinite(numeric) ? String(numeric) : String(min);
    range.setAttribute("aria-label", label);
    var readout = el("output", "gen-local-slider-value", range.value);
    range.addEventListener("input", function () {
      readout.textContent = range.value;
      var val = Number(range.value);
      var pct = max > min ? Math.min(1, Math.max(0, (val - min) / (max - min))) : 0;
      fill.style.width = Math.round(pct * 100) + "%";
    });
    row.append(range, readout);
    group.appendChild(row);
    var suffix = current !== "" ? ui("当前：", "Current: ") + current : ui("未设置", "Not set");
    group.appendChild(el("p", "widget-note", min + "–" + max + ui("，步长 ", ", step ") + String(control.step == null ? 1 : control.step) + ui("， ", ", ") + suffix));
    return group;
  }

  function openImage(url, alt) {
    var dialog = byId("image-viewer");
    if (!dialog) {
      dialog = el("dialog", "image-viewer");
      dialog.id = "image-viewer";
      dialog.setAttribute("aria-label", ui("图片预览", "Image preview"));
      var close = el("button", "image-viewer-close", "×");
      close.type = "button";
      close.setAttribute("aria-label", ui("关闭图片预览", "Close preview"));
      close.addEventListener("click", function () { dialog.close(); });
      dialog.appendChild(close);
      dialog.appendChild(el("img"));
      dialog.addEventListener("click", function (event) {
        if (event.target === dialog) dialog.close();
      });
      document.body.appendChild(dialog);
    }
    var image = dialog.querySelector("img");
    image.src = url;
    image.alt = alt;
    if (!dialog.open) dialog.showModal();
  }

  function storedImage(asset, alt) {
    if (!asset || asset.status !== "verified_blob" ||
        !/^image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon)$/i.test(asset.mime || "") ||
        !/^\/viewer\/api\/accounts\/[a-z0-9._:-]+\/assets\/[a-z0-9-]+$/i.test(asset.url || "")) return null;
    var link = el("button", "inline-image");
    link.type = "button";
    var image = el("img");
    image.src = asset.url;
    image.alt = alt || asset.name || "";
    link.setAttribute("aria-label", ui("放大图片", "Enlarge image") + (image.alt ? ui("：", ": ") + image.alt : ""));
    link.addEventListener("click", function () { openImage(asset.url, image.alt); });
    image.loading = "lazy";
    image.decoding = "async";
    link.appendChild(image);
    return link;
  }

  function renderImageBlock(container, block, images) {
    var asset = images?.assets.get(block.asset_key);
    var preview = storedImage(asset, block.alt);
    if (preview) {
      var picture = preview.querySelector("img");
      var options = block.options || {};
      if (["cover","contain","fill","scale-down","none"].includes(options.fit)) picture.style.objectFit = options.fit;
      if (/^(?:\d{1,3}(?:\.\d+)?%) (?:\d{1,3}(?:\.\d+)?%)$/.test(options.position || "")) picture.style.objectPosition = options.position;
      images.used.add(block.asset_key);
      container.appendChild(preview);
    } else if (block.source_unavailable === true) {
      var placeholder = el("span", "inline-image-missing source-unavailable");
      placeholder.title = ui("原网页图片不可用", "Image unavailable on the original page");
      placeholder.setAttribute("role", "img");
      placeholder.setAttribute("aria-label", placeholder.title);
      sanitizeMarkup('<svg viewBox="0 0 24 24">' + window.ccaIconShapes.image + '</svg>', placeholder);
      container.appendChild(placeholder);
    } else {
      container.appendChild(el("span", "inline-image-missing", ui("图片未归档", "Image not archived")));
    }
  }

  function collageChildren(block) {
    if (block.component === "imagecollage") return block.children || [];
    var children = block.children || [];
    // Old DOM observations preserved a 100%-wide flexible tile beside a 40%
    // column. Reconstruct its 3 slots without the overflowing percent heights.
    if (block.component !== "row" || children.length !== 2 ||
        children[0]?.options?.width !== "100%" || children[1]?.options?.width !== "40%") return null;
    var images = [];
    function collect(node) {
      if (node.kind === "image") images.push(node);
      else if (node.component === "asyncimage") images.push(node.children?.[0] || {kind: "image"});
      else (node.children || []).forEach(collect);
    }
    children.forEach(collect);
    return images.length === 3 ? images : null;
  }

  function isImageRow(children) {
    function pictureOnly(item) {
      if (item.kind === "image" || item.component === "asyncimage") return true;
      return item.component === "box" && item.children?.length === 1 && pictureOnly(item.children[0]);
    }
    return children?.length === 2 && pictureOnly(children[0]) && !pictureOnly(children[1]);
  }

  var localRadioGroup = 0;

  function controlText(block) {
    return (block.children || []).map(function (child) {
      return typeof child.text === "string" ? child.text : controlText(child);
    }).join(" ").trim();
  }

  function layoutChoice(type, block, checked) {
    var label = el("label", "gen-local-choice");
    var input = el("input");
    input.type = type;
    input.checked = checked;
    label.append(input, el("span", "", controlText(block)));
    return label;
  }

  function renderLiveControl(container, block, images) {
    var options = block.options;
    if (block.component === "radio-group") {
      options.selected = options.value;
      options.change = block.activate;
      renderLayoutControl(container, block);
    } else if (block.component === "input" || block.component === "slider") {
      var slider = block.component === "slider";
      var field = el("input", slider ? "gen-local-slider" : "gen-local-input");
      field.type = slider ? "range" : "text";
      if (slider) {
        field.min = String(options.min ?? 0);
        field.max = String(options.max ?? 100);
        field.step = String(options.step ?? 1);
      }
      field.value = String(options.value ?? "");
      field.setAttribute("aria-label", options.placeholder || (slider ? ui("评分", "Score") : ui("名称", "Name")));
      field.onchange = function () { block.activate(slider ? field.valueAsNumber : field.value); };
      container.appendChild(field);
    } else if (block.component === "segmented-control") {
      var group = el("div", "gen-segments");
      options.options.forEach(function (entry) {
        var choice = el("button", "", entry.label);
        choice.type = "button";
        choice.setAttribute("aria-pressed", String(entry.value === options.value));
        choice.onclick = function () { block.activate(entry.value); };
        group.appendChild(choice);
      });
      container.appendChild(group);
    } else if (block.component === "checkbox") {
      var label = el("label", "gen-local-choice");
      var input = el("input");
      input.type = "checkbox";
      input.checked = options.checked;
      input.onchange = function () { block.activate(input.checked); };
      label.appendChild(input);
      var body = el("div");
      renderBlocks(body, block.children, images);
      if (options.lineThrough && input.checked) body.style.textDecoration = "line-through";
      if (!body.textContent.trim()) input.setAttribute("aria-label", container.textContent.trim());
      else label.appendChild(body);
      container.appendChild(label);
    } else {
      var press = block.component === "pressable";
      var button = el("button", press ? "gen-press" : "gen-action");
      button.type = "button";
      button.disabled = options.disabled === true;
      button.onclick = function () { block.activate(); };
      if (press) {
        if (block.expandable) button.setAttribute("aria-expanded", String(block.expanded));
        renderLayout(button, {component:"box", options:options, children:block.children}, images);
      } else button.textContent = controlText(block);
      container.appendChild(button);
    }
  }

  function renderLayoutControl(container, block) {
    var options = block.options || {};
    var heading = container.lastElementChild;
    if (block.component === "radio-group") {
      var group = el("div", "gen-local-group");
      group.setAttribute("role", "radiogroup");
      if (heading?.textContent.trim()) group.setAttribute("aria-label", heading.textContent.trim());
      group.dataset.direction = options.direction === "row" ? "row" : "col";
      var name = "archive-radio-" + (++localRadioGroup);
      (block.children || []).forEach(function (child) {
        if (child.component !== "radio") return;
        var value = child.options?.value;
        var label = layoutChoice("radio", child, value === options.selected);
        label.firstElementChild.name = name;
        label.firstElementChild.value = String(value ?? "");
        if (options.binding) label.firstElementChild.dataset.promptBinding = options.binding;
        group.appendChild(label);
      });
      if (options.change) group.addEventListener("input", event => options.change(event.target.value));
      container.appendChild(group);
    } else if (block.component === "checkbox") {
      var checkbox = layoutChoice("checkbox", block, options.checked === true);
      if (options.change) checkbox.addEventListener("input", event => options.change(event.target.checked));
      if (options.binding) checkbox.firstElementChild.dataset.promptBinding = options.binding;
      container.appendChild(checkbox);
    } else if (block.component === "input") {
      var field = el("input", "gen-local-input");
      field.type = "text";
      field.placeholder = options.placeholder || "";
      if (options.default != null) field.value = String(options.default);
      field.setAttribute("aria-label", heading?.textContent.trim() || field.placeholder || ui("答案", "Answer"));
      if (options.binding) field.dataset.promptBinding = options.binding;
      if (options.change) field.addEventListener("input", () => options.change(field.value));
      container.appendChild(field);
    } else if (block.component === "textarea") {
      var area = el("textarea", "gen-local-textarea");
      area.placeholder = options.placeholder || "";
      var rows = Number(options.rows);
      if (isFinite(rows) && rows > 0) area.rows = Math.min(12, Math.floor(rows));
      else area.rows = 3;
      if (options.default != null) area.value = String(options.default);
      area.setAttribute("aria-label", heading?.textContent.trim() || area.placeholder || ui("输入内容", "Enter text"));
      if (options.binding) area.dataset.promptBinding = options.binding;
      if (options.change) area.addEventListener("input", () => options.change(area.value));
      container.appendChild(area);
    } else if (block.component === "select") {
      var selectEl = el("select", "gen-local-select");
      selectEl.setAttribute("aria-label", heading?.textContent.trim() || ui("选择", "Select"));
      if (options.binding) selectEl.dataset.promptBinding = options.binding;
      var selectOpts = Array.isArray(options.options) ? options.options : [];
      if (!selectOpts.length && Array.isArray(block.children)) {
        block.children.forEach(function (child) {
          if (child.component === "option") {
            var optVal = child.options?.value != null ? String(child.options.value) : controlText(child);
            selectOpts.push({ label: controlText(child) || optVal, value: optVal });
          }
        });
      }
      selectOpts.forEach(function (opt) {
        var optionNode = document.createElement("option");
        optionNode.value = String(opt.value == null ? "" : opt.value);
        optionNode.textContent = String(opt.label || optionNode.value);
        if (options.selected != null && String(options.selected) === optionNode.value) {
          optionNode.selected = true;
        }
        selectEl.appendChild(optionNode);
      });
      if (options.change) selectEl.addEventListener("input", () => options.change(selectEl.value));
      container.appendChild(selectEl);
    } else if (block.component === "slider") {
      var sMin = Number(options.min);
      var sMax = Number(options.max);
      var sStep = Number(options.step);
      if (!isFinite(sMin)) sMin = 0;
      if (!isFinite(sMax)) sMax = 100;
      if (!isFinite(sStep) || sStep <= 0) sStep = 1;
      var sRow = el("div", "gen-local-slider-row");
      var sInput = el("input", "gen-local-slider");
      sInput.type = "range";
      sInput.min = String(sMin);
      sInput.max = String(sMax);
      sInput.step = String(sStep);
      var sVal = Number(options.default);
      sInput.value = isFinite(sVal) ? String(sVal) : String(sMin);
      sInput.setAttribute("aria-label", heading?.textContent.trim() || ui("滑块", "Slider"));
      if (options.binding) sInput.dataset.promptBinding = options.binding;
      var sOut = el("output", "gen-local-slider-value", sInput.value);
      sInput.addEventListener("input", function () { sOut.textContent = sInput.value; });
      sRow.append(sInput, sOut);
      container.appendChild(sRow);
    } else {
      var button = el("button", "gen-local-submit", controlText(block));
      button.type = "button";
      button.disabled = true;
      button.title = ui("提交仅在原会话可用", "Submit in the original conversation");
      if (options.block) button.classList.add("is-block");
      container.appendChild(button);
      var form = container.closest("[data-local-form]");
      renderPrompt(container, form, options.prompt);
    }
  }

  function renderPrompt(container, form, parts, controls) {
    if (!form || !Array.isArray(parts) || !parts.length) return;
    var details = el("details", "gen-local-prompt");
    var prompt = el("p");
    details.append(el("summary", "", ui("查看完整提交文本", "View full submission text")), prompt);
    container.appendChild(details);
    var order = new Set(controls?.[0]?.defaults || []);
    function updatePrompt(event) {
      if (event?.target.type === "checkbox") {
        if (event.target.checked) order.add(event.target.value);
        else order.delete(event.target.value);
      }
      var values = new Map();
      form.querySelectorAll("input[data-prompt-binding], textarea[data-prompt-binding], select[data-prompt-binding]").forEach(function (ctrl) {
        if (ctrl.type === "checkbox") values.set(ctrl.dataset.promptBinding, String(ctrl.checked));
        else if (ctrl.type !== "radio" || ctrl.checked) values.set(ctrl.dataset.promptBinding, ctrl.value);
      });
      var chunks = parts.map(function (part) {
        if (typeof part === "function") return part();
        if (typeof part === "string") return part;
        if (part.join === "selected") return order.size ? Array.from(order).join(part.sep) : (part.empty || "");
        if (part.join && controls) {
          var inputs = form.querySelectorAll("input");
          var lines = [];
          var index = 0;
          for (var control of controls) {
            for (var option of control.options) {
              var input = inputs[index++];
              if (input.checked === (part.join === "excluded")) continue;
              var key = part.join === "answers" ? control.question : option.value;
              lines.push(key + part.glue + option.label);
            }
          }
          return lines.join(part.sep);
        }
        var value = values.get(part?.binding) ?? part?.default;
        if (value === undefined) return null;
        if (part.trim) value = value.trim();
        if (part.values) {
          return Object.prototype.hasOwnProperty.call(part.values, value) ? part.values[value] : null;
        }
        return value === "" && typeof part.empty === "string" ? part.empty : value;
      });
      prompt.textContent = chunks.every(function (chunk) { return typeof chunk === "string"; })
        ? chunks.join("") : ui("当前选项的完整提交文本未归档。", "The submission text for this selection is unavailable.");
    }
    form.addEventListener("input", updatePrompt);
    queueMicrotask(updatePrompt);
  }

  var iconAliases = new Map([
    ["check-circle-filled", "circle-check"], ["book-mark", "bookmark"],
    ["file-pdf", "file-text"], ["file-ms-word", "file-text"],
  ]);

  function renderCarousel(container, block, images) {
    var slides = block.children.filter(child => child.component === "carousel-item");
    var wrapper = el("section", "gen-carousel");
    var track = el("div", "gen-track");
    track.setAttribute("aria-label", ui("轮播内容", "Carousel"));
    track.tabIndex = 0;
    var count = Math.min(slides.length, 6, Math.max(1, parseInt(block.options.visibleItems, 10) || 1));
    track.style.setProperty("--visible", count || 1);
    var gap = String(block.options.gap ?? 3);
    track.style.setProperty("--spacing", (/^\d{1,2}px$/.test(gap) ? gap : Math.min(48, Math.max(0, Number(gap) * 4)) + "px"));
    var files = new Map();
    for (var asset of images?.assets.values() || []) {
      if (asset.url) files.set(asset.name, files.has(asset.name) ? null : asset);
    }
    slides.forEach(function (slide) {
      var card = el("div", "gen-slide");
      for (var child of slide.children) {
        if (child.kind !== "markdown" || !child.text.includes("](sandbox:/")) {
          renderBlocks(card, [child], images);
          continue;
        }
        // Sandbox paths are not browser URLs. Resolve only unique files from this message.
        var text = child.text.replace(/(!?)\[([^\]\n]*)\]\(sandbox:\/[^)\n]*\/([^/)\n]+)\)/g,
          function (_, picture, label, filename) {
            var file = files.get(filename);
            if (picture) {
              renderImageBlock(card, {asset_key:file?.key, alt:label}, images);
              return "";
            }
            if (file) {
              card.appendChild(renderAsset(file));
              images.used.add(file.key);
            }
            return file ? "" : label + ui("（未归档）", " (not archived)");
          });
        if (text.trim() && text.trim() !== "·") renderMarkdown(card, text);
      }
      track.appendChild(card);
    });
    wrapper.appendChild(track);
    container.appendChild(wrapper);
    if (slides.length < 2) return;
    var controls = el("div", "gen-carousel-controls");
    function arrow(direction, label) {
      var button = el("button", "", direction < 0 ? "‹" : "›");
      button.type = "button";
      button.setAttribute("aria-label", label);
      button.onclick = function () {
        var step = track.children[1].offsetLeft - track.children[0].offsetLeft;
        track.scrollBy({left: step * direction});
      };
      controls.appendChild(button);
      return button;
    }
    var previous = arrow(-1, ui("上一张", "Previous image"));
    var next = arrow(1, ui("下一张", "Next image"));
    function sync() {
      previous.disabled = track.scrollLeft <= 1;
      next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 1;
      controls.hidden = previous.disabled && next.disabled;
    }
    wrapper.appendChild(controls);
    track.addEventListener("scroll", sync);
    new ResizeObserver(sync).observe(track);
  }

  function renderLayout(container, block, images) {
    if (block.runtime) {
      var root = el("div", "gen-live");
      try {
        window.ccaLiveLayout(root, block, function (parent, blocks) { renderBlocks(parent, blocks, images); });
      } catch {
        root.textContent = ui("此交互组件暂时无法显示。", "This interactive component could not be displayed.");
      }
      container.appendChild(root);
      return;
    }
    if (typeof block.activate === "function") {
      renderLiveControl(container, block, images);
      return;
    }
    var collage = collageChildren(block);
    var component = collage ? "imagecollage" : block.component;
    var options = block.options || {};
    if (["radio-group", "checkbox", "button", "input", "textarea", "select", "slider"].includes(component)) {
      renderLayoutControl(container, block);
      return;
    }
    if (component === "carousel") {
      renderCarousel(container, block, images);
      return;
    }
    if (component === "tabs") {
      var tabsWrap = el("div", "gen-tabs");
      var tabList = el("div", "gen-tablist");
      tabList.setAttribute("role", "tablist");
      var panels = [];
      var buttons = [];
      var tabChildren = (Array.isArray(block.children) ? block.children : []).filter(function (c) {
        return c.component === "tab";
      });
      tabChildren.forEach(function (tabBlock, idx) {
        var tabLabel = String(tabBlock.options?.title || (ui("标签 ", "Tab ") + (idx + 1)));
        var btn = el("button", "gen-tab-btn" + (idx === 0 ? " is-active" : ""), tabLabel);
        btn.type = "button";
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-selected", idx === 0 ? "true" : "false");
        var panel = el("div", "gen-tab-panel");
        panel.setAttribute("role", "tabpanel");
        if (idx !== 0) panel.hidden = true;
        renderBlocks(panel, Array.isArray(tabBlock.children) ? tabBlock.children : [], images);
        btn.addEventListener("click", function () {
          buttons.forEach(function (b, bi) {
            b.classList.toggle("is-active", bi === idx);
            b.setAttribute("aria-selected", bi === idx ? "true" : "false");
            panels[bi].hidden = bi !== idx;
          });
        });
        buttons.push(btn);
        panels.push(panel);
        tabList.appendChild(btn);
      });
      tabsWrap.appendChild(tabList);
      panels.forEach(function (p) { tabsWrap.appendChild(p); });
      container.appendChild(tabsWrap);
      return;
    }
    if (component === "progress") {
      var pWrap = el("div", "gen-progress");
      var pVal = Number(options.value ?? options.percent ?? 0);
      var pMax = Number(options.max ?? 100);
      if (!isFinite(pMax) || pMax <= 0) pMax = 100;
      if (!isFinite(pVal)) pVal = 0;
      pVal = Math.max(0, Math.min(pMax, pVal));
      var bar = document.createElement("progress");
      bar.className = "gen-progress-bar";
      bar.max = pMax;
      bar.value = pVal;
      var pText = el("span", "gen-progress-text", Math.round((pVal / pMax) * 100) + "%");
      pWrap.append(bar, pText);
      container.appendChild(pWrap);
      return;
    }
    if (component === "icon" && options.name === "square-round-corner" &&
        !block.children?.some(function (child) { return child.kind === "svg"; })) return;
    var layoutTags = {spacer:"span", box:"div", row:"div", column:"div", grid:"div", "grid-item":"div",
      table:"table", "table-row":"tr", "table-cell":"td",
      card:"div", callout:"div", tab:"div",
      text:"div", title:"div", caption:"div", label:"div", badge:"span", icon:"span", divider:"hr",
      asyncimage:"div", asyncimagegroup:"div", imagecollage:"div", br:"br",
      list:options.marker === "number" ? "ol" : "ul", "list-item":"li"};
    var tag = Object.prototype.hasOwnProperty.call(layoutTags, component) ? layoutTags[component] : "div";
    var node = el(tag, "gen-layout gen-" + tag);
    if (component === "card") node.classList.add("gen-card");
    if (component === "list" && options.connector === "solid") node.classList.add("gen-connected");
    if (component === "callout") {
      node.classList.add("gen-callout");
      if (options.variant) node.dataset.variant = String(options.variant);
    }
    if (component === "card" || component === "callout") {
      if (options.title) node.appendChild(el("div", "gen-card-title", String(options.title)));
    }
    if (collage) node.classList.add("gen-image-collage");
    if (tag === layoutTags[component]) node.dataset.layout = component;
    if (options.localForm === true) node.dataset.localForm = "";
    if (component === "row" && isImageRow(block.children)) {
      node.classList.add("gen-image-row");
      var imageWidth = /^([1-9]\d{0,2}(?:\.\d+)?)px$/.exec(block.children[0].options?.maxWidth || "");
      if (imageWidth) node.style.setProperty("--gen-image-row-width", Math.min(640, Number(imageWidth[1])) + "px");
    }

    function number(name, max) {
      var value = String(options[name] || "").trim();
      return /^\d{1,3}(?:\.\d+)?(?:px)?$/.test(value) ? Math.min(max, parseFloat(value)) : 0;
    }
    function color(value) {
      var text = String(value || "").trim();
      return /^#[0-9a-f]{3,8}$/i.test(text) || /^rgba?\([\d\s,./%]+\)$/i.test(text) ? text : "";
    }
    var background = color(options.background);
    if (background) node.style.backgroundColor = background;
    else if (["surface", "surface-secondary", "surface-tertiary", "default"].includes(options.background)) {
      node.dataset.surface = options.background;
    }
    if (options.background === "surface-inverted") node.style.backgroundColor = "var(--text)";
    var foreground = color(options.color);
    var transparent = !background || /(?:,|\/)\s*0(?:\.0+)?\s*\)$/.test(background);
    var fixed = !transparent || options.theme === "dark" || options.theme === "light";
    if (fixed) node.dataset.fixedLayoutColor = "";
    var fixedParent = container.closest("[data-fixed-layout-color]");
    var inheritedPalette = !options.colorMode && /^(?:rgb\(\s*(13|237|242|255),\s*\1,\s*\1\s*\)|#(?:0d0d0d|ededed))$/i.test(foreground);
    var applyColor = options.colorMode === "literal" || fixed || fixedParent ||
      (!options.colorMode && !inheritedPalette);
    if (foreground && options.colorMode !== "inherit" && applyColor) {
      if (component === "title" && !fixed && !fixedParent && /^#[0-9a-f]{6}$/i.test(foreground)) {
        node.style.setProperty("--gen-title-color", foreground);
        node.classList.add("gen-accent-title");
      } else {
        node.style.color = foreground;
      }
    }
    if (options.theme === "dark" || options.theme === "light") node.dataset.theme = options.theme;
    if (options.border === true) node.classList.add("gen-border");
    var radii = {sm: 6, md: 8, lg: 12, xl: 16, "2xl": 22, full: 999};
    var radius = radii[options.radius] || number("radius", 48);
    if (typeof radius === "number" && radius) node.style.borderRadius = radius + "px";
    var gap = number("gap", 48);
    if (gap) {
      var gapPx = (String(options.gap).endsWith("px") ? gap : gap * 4) + "px";
      if (component === "list") node.style.setProperty("--gen-list-gap", gapPx);
      else node.style.gap = gapPx;
    }
    var padding = number("padding", 40);
    if (padding) node.style.padding = (String(options.padding).endsWith("px") ? padding : padding * 4) + "px";
    var axis = /^\{\s*x\s*:\s*(\d{1,2})\s*,\s*y\s*:\s*(\d{1,2})\s*\}$/.exec(String(options.padding || ""));
    if (axis) node.style.padding = Math.min(12, Number(axis[2])) * 4 + "px " + Math.min(12, Number(axis[1])) * 4 + "px";
    var sizes = {"3xs":"0.62rem", "2xs":"0.67rem", xs:"0.72rem", sm:"0.85rem", md:"0.95rem", lg:"1.1rem", xl:"1.25rem", "2xl":"1.5rem", "3xl":"1.75rem"};
    if (typeof sizes[options.size] === "string") node.style.fontSize = sizes[options.size];
    else if (number("size", 300)) node.style.width = node.style.height = number("size", 300) + "px";
    var imageFrame = component === "asyncimage" && /^[1-9]\d{0,2}:[1-9]\d{0,2}$/.test(options.aspectRatio || "");
    if (imageFrame) node.classList.add("gen-cropped-image");
    for (var prop of ["width","height","minHeight","maxWidth"]) {
      if (imageFrame && prop === "height" && String(options[prop]).endsWith("%")) continue;
      var px = number(prop, 640);
      var percent = /^(100(?:\.0+)?|[1-9]?\d(?:\.\d+)?)%$/.exec(String(options[prop] || ""));
      if (px) node.style[prop] = px + "px";
      else if (percent) node.style[prop] = percent[0];
    }
    if (/^[1-9]\d{0,2}:[1-9]\d{0,2}$/.test(options.aspectRatio || "")) node.style.aspectRatio = options.aspectRatio.replace(":", " / ");
    if (options.tabularNums === true) node.classList.add("gen-tabular");
    if (options.lineThrough === true) node.style.textDecoration = "line-through";
    if (options.weight === "medium") node.style.fontWeight = "500";
    if (options.weight === "semibold") node.style.fontWeight = "600";
    if (options.weight === "bold") node.style.fontWeight = "700";
    for (var [key, property, limit] of [["fontSize","fontSize",60], ["lineHeight","lineHeight",100],
      ["radiusPx","borderRadius",100], ["gapPx","gap",64]]) {
      var px = number(key, limit);
      if (px || options[key] === "0px") node.style[property] = px + "px";
    }
    var paddingPx = String(options.paddingPx || "").split(/\s+/);
    if (paddingPx.length <= 4 && paddingPx.every(function (part) {
      return /^\d{1,3}(?:\.\d+)?px$/.test(part) && parseFloat(part) <= 80;
    })) node.style.padding = paddingPx.join(" ");
    if (/^[1-9]00$/.test(options.fontWeight || "")) node.style.fontWeight = options.fontWeight;
    if (["center", "start", "end", "flex-start", "flex-end"].includes(options.selfAlign)) node.style.alignSelf = options.selfAlign;
    if (options.color === "secondary" || options.colorToken === "secondary") node.classList.add("gen-secondary");
    if (["left","right","center"].includes(options.textAlign)) node.style.textAlign = options.textAlign;
    if (["start","center","end","stretch"].includes(options.align)) node.style.alignItems = options.align;
    if (["start","center","end"].includes(options.justify)) node.style.justifyContent = options.justify;
    if (options.justify === "between") node.style.justifyContent = "space-between";
    // An unwrapped label shares the icon's line. A separate <text> is a stacked child.
    if (component === "box" && !options.direction && block.children?.length === 2 &&
        block.children[0].component === "icon" && ["markdown", "paragraph"].includes(block.children[1].kind)) {
      node.classList.add("gen-icon-label");
      if (options.align === "center" && !options.justify) node.style.justifyContent = "center";
    }
    if (options.direction === "row") node.style.flexDirection = "row";
    if (String(options.flex) === "1") node.style.flex = "1 1 0";
    if (["wrap", "nowrap", "wrap-reverse"].includes(options.wrap)) node.style.flexWrap = options.wrap;
    if (component === "grid") node.style.setProperty("--gen-columns", Math.max(1, number("columns", 6) || 2));
    if (component === "grid-item") node.style.setProperty("--gen-span", Math.max(1, number("span", 6)));
    container.appendChild(node);
    if (collage) {
      collage.forEach(function (image) { renderImageBlock(node, image, images); });
    } else if (component === "asyncimage") {
      renderImageBlock(node, block.children?.[0] ?? {}, images);
      var picture = node.querySelector("img");
      if (picture && ["cover","contain","fill","scale-down","none"].includes(options.fit)) picture.style.objectFit = options.fit;
      if (picture && /^(?:\d{1,3}(?:\.\d+)?%) (?:\d{1,3}(?:\.\d+)?%)$/.test(options.position || "")) picture.style.objectPosition = options.position;
    } else if (component === "icon") {
      var svg = Array.isArray(block.children) && block.children.find(function (child) { return child.kind === "svg"; });
      var iconName = iconAliases.get(options.name) || options.name;
      if (window.ccaIconShapes && Object.hasOwn(window.ccaIconShapes, iconName)) {
        sanitizeMarkup('<svg viewBox="0 0 24 24">' + window.ccaIconShapes[iconName] + '</svg>', node);
        node.querySelector("svg").classList.add("gen-symbol");
      }
      if (!node.querySelector("svg") && svg) sanitizeMarkup(String(svg.markup || ""), node);
      if (!node.querySelector("svg")) node.remove();
      if (options.color === "success") node.style.color = "var(--mint-ink)";
      if (options.color === "tertiary") node.style.color = "var(--text-faint)";
      node.setAttribute("aria-hidden", "true");
    } else if (["title", "text", "caption", "label", "badge"].includes(component)) {
      for (var child of Array.isArray(block.children) ? block.children : []) {
        if (child.kind === "markdown" || child.inline_markdown) {
          appendInline(node, child.inline_markdown || child.text);
        } else if (child.kind === "paragraph") {
          node.appendChild(document.createTextNode(child.text || ""));
        } else {
          renderBlocks(node, [child], images);
        }
      }
    } else if (node.tagName !== "HR" && node.tagName !== "BR") {
      renderBlocks(node, Array.isArray(block.children) ? block.children : [], images);
    }
  }

  function renderBlocks(container, blocks, images) {
    for (var index = 0; index < blocks.length; index += 1) {
      var block = blocks[index] || {};
      var kind = block.kind;
      if (kind === "layout") {
        renderLayout(container, block, images);
      } else if (kind === "writing") {
        var writing = el("section", "writing-block");
        renderBlocks(writing, Array.isArray(block.children) ? block.children : [], images);
        container.appendChild(writing);
      } else if (kind === "paragraph") {
        var paragraphText = String(block.text || "");
        if (!block.inline_markdown && (/<\s*svg\b/i.test(paragraphText) || MARKUP_BLOCK_RE.test(paragraphText))) {
          appendRich(container, paragraphText);
        } else {
          var paragraph = el("p");
          if (block.inline_markdown) appendInline(paragraph, block.inline_markdown);
          else paragraph.textContent = paragraphText;
          container.appendChild(paragraph);
        }
      } else if (kind === "heading") {
        var level = Number(block.level);
        if (!isFinite(level)) { level = 3; }
        level = Math.min(6, Math.max(3, level + 1));
        var heading = el("h" + level);
        if (block.inline_markdown) appendInline(heading, block.inline_markdown);
        else heading.textContent = String(block.text || "");
        container.appendChild(heading);
      } else if (kind === "code") {
        var pre = el("pre");
        var code = el("code");
        code.textContent = String(block.text || "");
        pre.appendChild(code);
        if (String(block.language).toLowerCase() === "mermaid") code.className = "language-mermaid";
        container.appendChild(pre);
      } else if (kind === "quote") {
        var quote = el("blockquote");
        var lines = String(block.text || "").split(/\n/);
        for (var line = 0; line < lines.length; line += 1) {
          appendInlineRich(quote, lines[line]);
          if (line < lines.length - 1) { quote.appendChild(document.createElement("br")); }
        }
        container.appendChild(quote);
      } else if (kind === "list" && block.markdown) {
        renderMarkdown(container, block.markdown);
      } else if (kind === "list") {
        var list = el(block.ordered ? "ol" : "ul");
        var items = Array.isArray(block.items) ? block.items : [];
        for (var itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
          var item = el("li");
          appendInlineRich(item, items[itemIndex]);
          list.appendChild(item);
        }
        container.appendChild(list);
      } else if (kind === "table") {
        var rows = Array.isArray(block.rows) ? block.rows : [];
        if (!rows.length) {
          container.appendChild(el("span", "rich-note", ui("[表格内容不可用]", "[Table unavailable]")));
          continue;
        }
        var table = el("table");
        for (var rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
          var row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [rows[rowIndex]];
          var tr = el("tr");
          for (var cellIndex = 0; cellIndex < row.length; cellIndex += 1) {
            var cell = el(rowIndex === 0 ? "th" : "td");
            appendInlineRich(cell, row[cellIndex] == null ? "" : row[cellIndex]);
            tr.appendChild(cell);
          }
          table.appendChild(tr);
        }
        container.appendChild(table);
      } else if (kind === "math" && block.tex) {
        var formula = el("div", "formula");
        formula.innerHTML = renderMath(block.tex, true);
        container.appendChild(formula);
      } else if (kind === "math") {
        var math = el("pre", "math");
        var mathCode = el("code");
        mathCode.textContent = String(block.text || "");
        math.appendChild(mathCode);
        container.appendChild(math);
      } else if (kind === "link") {
        var note = el("span", "rich-note");
        note.textContent = block.target_host
          ? ui("链接：", "Link: ") + block.text + ui("（域名 ", " (domain ") + block.target_host + ui("）", ")")
          : ui("链接：", "Link: ") + (block.text || "");
        container.appendChild(note);
      } else if (kind === "image") {
        renderImageBlock(container, block, images);
      } else if (kind === "markdown") {
        renderMarkdown(container, String(block.text || ""));
      } else if (kind === "svg") {
        var svgBlock = el("div", "markup-block");
        sanitizeMarkup(String(block.markup || ""), svgBlock);
        container.appendChild(svgBlock);
      } else if (kind === "widget" || kind === "choices") {
        renderWidget(container, block);
      } else {
        container.appendChild(el("span", "rich-note", ui("[未支持富组件：", "[Unsupported component: ") + (block.component || kind || "unknown") + "]"));
      }
      container.appendChild(document.createTextNode("\n"));
    }
  }

  // --- API ----------------------------------------------------------------
  function apiUrl(path) { return path; }

  function fetchJson(path) {
    return fetch(apiUrl(path), { method: "GET", cache: "no-store", headers: { Accept: "application/json" } })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (payload) {
          if (!response.ok) {
            var message = ui("请求失败（HTTP ", "Request failed (HTTP ") + response.status + ui("）", ")");
            if (payload && payload.error && payload.error.message) { message = payload.error.message; }
            throw new Error(message);
          }
          if (!payload) { throw new Error(ui("响应不是有效 JSON", "Invalid JSON response")); }
          return payload;
        });
      });
  }

  function showError(message) {
    var banner = byId("error-banner");
    if (!banner) { return; }
    banner.textContent = message || "";
    banner.hidden = !message;
  }

  // --- sidebar ------------------------------------------------------------
  function renderAccounts() {
    var select = byId("account-select");
    clear(select);
    if (!state.accounts.length) {
      var option = el("option");
      option.textContent = ui("没有找到归档", "No archives found");
      option.value = "";
      select.appendChild(option);
      select.disabled = true;
      return;
    }
    select.disabled = false;
    state.accounts.forEach(function (account) {
      var option = el("option");
      option.value = account.id;
      option.textContent = (language === "en" ? label(account.label).replace(/^账号 /, "Account ").replace(/^本机历史归档（(.+)）$/, "Local archive ($1)") : account.label) + " · " + account.conversations + ui(" 个会话", " conversations");
      select.appendChild(option);
    });
    if (state.account) { select.value = state.account; }
  }

  function markSearchSelection() {
    var list = byId("conversation-list");
    list.querySelectorAll(".conversation-item").forEach(function (item) {
      item.setAttribute("aria-current", item.dataset.conversationId === state.activeConversation ? "true" : "false");
    });
    list.querySelectorAll(".search-hit").forEach(function (button) {
      if (button.searchHit === state.activeHit) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    });
  }

  function renderConversations() {
    var list = byId("conversation-list");
    // Rebuilding the list resets its scroll offset, which made clicking a
    // conversation jump the sidebar back to the top. Keep the reader where they
    // were unless the scrollable element itself went away.
    var previousScroll = list.scrollTop;
    clear(list);
    var status = byId("conversation-status");
    state.conversations.forEach(function (conversation) {
      var group = state.search ? el("div", "search-group") : list;
      if (state.search) {
        group.setAttribute("role", "listitem");
        list.appendChild(group);
      }
      var item = el("button", "conversation-item");
      item.type = "button";
      if (!state.search) item.setAttribute("role", "listitem");
      var title = el("span", "item-title", conversationTitle(conversation.title) || conversation.id);
      var meta = el("span", "item-meta",
        formatDate(conversation.last_activity_at) + " · " + conversation.message_count + ui(" 条消息", " messages"));
      item.appendChild(title);
      if (state.search) {
        if (conversation.search_hit_count) item.appendChild(el("span", "search-count", String(conversation.search_hit_count)));
      } else item.appendChild(meta);
      item.dataset.conversationId = conversation.id;
      item.addEventListener("click", function () { selectConversation(conversation.id); });
      group.appendChild(item);
      if (state.search) {
        var hits = conversation.search_hits || [];
        hits.forEach(function (hit) {
          var button = el("button", "search-hit");
          button.type = "button";
          button.searchHit = hit;
          button.append(
            el("span", "search-hit-before", hit.before),
            el("mark", "", hit.match),
            el("span", "search-hit-after", hit.after)
          );
          button.title = hit.before + hit.match + hit.after;
          button.addEventListener("click", function () { selectConversation(conversation.id, {hit: hit}); });
          group.appendChild(button);
        });
        if (conversation.search_hit_count > hits.length) {
          group.appendChild(el("span", "search-overflow", ui("显示前 ", "First ") + hits.length + ui(" 处", " matches")));
        }
      }
    });
    if (state.conversations.length < state.total) {
      var moreBtn = el("button", "conversation-item load-more-button", ui("加载更多（已显示 ", "Load more (showing ") + state.conversations.length + " / " + state.total + ui("）", ")"));
      moreBtn.type = "button";
      moreBtn.addEventListener("click", function () {
        moreBtn.disabled = true;
        loadConversations(true);
      });
      list.appendChild(moreBtn);
    }
    markSearchSelection();
    if (!state.accounts.length) {
      status.hidden = false;
      status.textContent = ui("没有找到归档账号。", "No archived accounts found.");
    } else if (!state.conversations.length) {
      status.hidden = false;
      status.textContent = state.search ? ui("没有匹配的会话。", "No matching conversations.") : ui("这个账号还没有归档会话。", "No conversations in this account yet.");
    } else {
      status.hidden = false;
      var totalCount = Math.max(state.total || 0, state.conversations.length);
      status.textContent = state.search
        ? ui("找到 ", "Found ") + totalCount + ui(" 个匹配会话", " matching conversations")
        : ui("共 ", "Total: ") + totalCount + ui(" 个会话", " conversations");
    }
    list.scrollTop = previousScroll;
  }

  // --- conversation -------------------------------------------------------
  function closeHeaderPopovers() {
    ["details-popover", "warning-popover"].forEach(function (id) {
      var pop = byId(id);
      if (pop && pop.matches && pop.matches(":popover-open") && typeof pop.hidePopover === "function") {
        pop.hidePopover();
      }
    });
  }

  function renderEmpty() {
    closeHeaderPopovers();
    byId("app").classList.remove("has-conversation");
    byId("conversation-head").hidden = true;
    byId("empty-state").hidden = false;
    byId("conversation-view").hidden = true;
    state.activeConversation = null;
  }

  function jumpToSearchHit(hit) {
    var article = document.getElementById("message-" + hit.message_id);
    if (!article) return;
    var group = article.closest(".tool-group");
    if (group) group.open = true;
    var content = article.querySelector(".content");
    var walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    var parts = [];
    var text = "";
    var previousBlock;
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest("[hidden], svg, .inline-image-missing") || !node.length) continue;
      var block = node.parentElement.closest("p, li, pre, td, th, h1, h2, h3, h4, h5, h6, div");
      if (parts.length && block !== previousBlock) text += "\n";
      parts.push({node: node, start: text.length, end: text.length + node.length});
      text += node.data;
      previousBlock = block;
    }
    var literal = hit.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    var matches = Array.from(text.matchAll(new RegExp(literal, "gi")));
    var target = matches[hit.occurrence];
    function compact(value) { return value.toLowerCase().replace(/[\s*_\x60~…]/g, ""); }
    var before = compact(hit.before);
    var after = compact(hit.after);
    // Markdown can put the same word in a hidden link URL. Use nearby rendered
    // text to distinguish occurrences when the raw and rendered orders differ.
    var highest = 0;
    for (var match of matches) {
      var left = compact(text.slice(Math.max(0, match.index - 50), match.index));
      var end = match.index + match[0].length;
      var right = compact(text.slice(end, end + 80));
      var score = 0;
      while (score < before.length && before.at(-1 - score) === left.at(-1 - score)) score += 1;
      var suffix = 0;
      while (suffix < after.length && after[suffix] === right[suffix]) suffix += 1;
      score += suffix;
      if (score > highest || (score === highest && match === matches[hit.occurrence])) {
        target = match;
        highest = score;
      }
    }
    if (!target) {
      article.scrollIntoView({block: "start"});
      article.classList.add("search-message-target");
      return;
    }
    var start = target.index;
    var stop = start + target[0].length;
    var first = parts.find(function (part) { return start >= part.start && start < part.end; });
    var last = parts.find(function (part) { return stop > part.start && stop <= part.end; });
    if (!first || !last) { article.scrollIntoView({block: "start"}); return; }
    var range = document.createRange();
    range.setStart(first.node, start - first.start);
    range.setEnd(last.node, stop - last.start);
    if (CSS.highlights && typeof Highlight === "function") CSS.highlights.set("archive-search-hit", new Highlight(range));
    var anchor = first.node.parentElement;
    anchor.scrollIntoView({block: "center", inline: "nearest"});
    var main = byId("main");
    if (main.scrollHeight > main.clientHeight) {
      var rect = range.getBoundingClientRect();
      main.scrollTop += rect.top - main.getBoundingClientRect().top - main.clientHeight / 2;
    }
  }

  function selectConversation(conversationId, options) {
    var opts = options || {};
    if (!state.account || !conversationId) { return; }
    if (narrowSidebarQuery.matches) { closeSidebar({ restoreFocus: false }); }
    var seq = state.conversationSeq + 1;
    state.conversationSeq = seq;
    state.activeConversation = conversationId;
    state.activeHit = opts.hit || null;
    markSearchSelection();
    var url = "/viewer/api/accounts/" + encodeURIComponent(state.account) +
      "/conversations/" + encodeURIComponent(conversationId);
    fetchJson(url).then(function (payload) {
      if (seq !== state.conversationSeq) { return; }
      renderConversation(payload);
      if (opts.hit) jumpToSearchHit(opts.hit);
      if (!opts.silent) {
        var hash = "#/" + encodeURIComponent(state.account) + "/" + encodeURIComponent(conversationId);
        if (location.hash !== hash) { history.replaceState(null, "", hash); }
      }
      showError("");
    }).catch(function (error) {
      if (seq !== state.conversationSeq) { return; }
      showError(ui("加载会话失败：", "Could not load conversation: ") + error.message);
    });
  }

  function renderConversation(payload) {
    diagrams.disconnect();
    CSS.highlights?.delete("archive-search-hit");
    closeHeaderPopovers();
    byId("app").classList.add("has-conversation");
    byId("conversation-head").hidden = false;
    byId("empty-state").hidden = true;
    var view = byId("conversation-view");
    view.hidden = false;

    var conversation = payload.conversation || {};
    var provenance = payload.provenance || {};
    var titleText = conversationTitle(conversation.title) || ui("(无标题会话)", "(Untitled)");
    var titleNode = byId("conversation-title");
    titleNode.textContent = titleText;
    titleNode.title = titleText;

    var updatedText = formatDate(conversation.last_activity_at);
    var countNumber = conversation.message_count || 0;
    byId("conversation-subtitle").textContent = updatedText
      ? updatedText + " · " + countNumber + ui(" 条消息", " messages")
      : countNumber + ui(" 条消息", " messages");

    byId("conversation-evidence").textContent = provenance.evidence || "unknown";
    byId("provenance-line").textContent = formatDate(provenance.snapshot_at) || ui("未知", "Unknown");
    byId("conversation-count").textContent = countNumber + ui(" 条逻辑消息", " messages");
    byId("conversation-meta").textContent = updatedText || ui("未知", "Unknown");
    var skippedRow = byId("skipped-nodes-row");
    if (conversation.skipped_nodes) {
      skippedRow.hidden = false;
      byId("conversation-skipped").textContent = conversation.skipped_nodes + ui(" 条无正文节点", " empty nodes");
    } else {
      skippedRow.hidden = true;
      byId("conversation-skipped").textContent = "";
    }

    var warnings = byId("warning-list");
    clear(warnings);
    var notes = Array.isArray(provenance.notes) ? provenance.notes : [];
    var warningBtn = byId("warning-button");
    var warningCount = byId("warning-count");
    warningBtn.hidden = notes.length === 0;
    warningCount.hidden = notes.length <= 1;
    warningCount.textContent = notes.length > 1 ? String(notes.length) : "";
    if (notes.length) {
      var warningLabel = ui("查看归档提醒（", "View archive warnings (") + notes.length + ui(" 条）", ")");
      warningBtn.title = warningLabel;
      warningBtn.setAttribute("aria-label", warningLabel);
    }
    notes.forEach(function (note) { warnings.appendChild(el("span", "", label(note))); });

    var list = byId("message-list");
    clear(list);
    var messages = Array.isArray(payload.messages) ? payload.messages : [];
    if (!messages.length) {
      list.appendChild(el("p", "meta", ui("这个会话还没有可显示的消息。", "No messages to display.")));
    } else {
      var fragment = document.createDocumentFragment();
      var group;
      messages.forEach(function (message) {
        var article = renderMessage(message);
        if (!message.tool_kind || article.querySelector(".inline-image")) {
          group = null;
          fragment.appendChild(article);
          return;
        }
        if (!group) {
          group = el("details", "tool-group");
          group.appendChild(el("summary", "", ui("分析过程", "Analysis")));
          fragment.appendChild(group);
        }
        group.appendChild(article);
      });
      list.appendChild(fragment);
      list.querySelectorAll("pre > code.language-mermaid").forEach(function (code) {
        diagrams.observe(code.parentElement);
      });
    }

    var unlinked = byId("unlinked-assets");
    clear(unlinked);
    var unlinkedAssets = Array.isArray(payload.unlinked_assets) ? payload.unlinked_assets : [];
    unlinked.hidden = unlinkedAssets.length === 0;
    if (unlinkedAssets.length) {
      unlinked.appendChild(el("h2", "", ui("未关联到消息的附件引用", "Unlinked attachments")));
      var box = el("div", "assets");
      unlinkedAssets.forEach(function (asset) { box.appendChild(renderAsset(asset)); });
      unlinked.appendChild(box);
    }
    byId("main").scrollTop = 0;
  }

  function renderMessage(message) {
    var article = el("article", "message " + (message.role === "user" ? "message-user" : "message-assistant"));
    article.id = "message-" + message.id;
    var avatar = el("div", "avatar", message.role === "user" ? ui("用", "U") : "G");
    var body = el("div", "message-body");
    var head = el("header", "message-head");
    var role = message.role === "user" ? ui("用户", "User") : "ChatGPT";
    if (message.tool_kind) {
      role = message.tool_kind === "code" ? ui("执行代码", "Code execution") : ui("工具输出", "Tool output");
      avatar.textContent = "›";
    }
    head.appendChild(el("span", "role", role));
    var timeNode = el("time", "", formatDate(message.at));
    if (message.at_is_provider) {
      timeNode.title = message.finished_at
        ? ui("发送时间 ", "Sent ") + formatDate(message.at) + ui(" · 完成时间 ", " · Completed ") + formatDate(message.finished_at)
        : ui("发送时间（来自 ChatGPT 历史接口）", "Sent time from ChatGPT history");
    } else {
      timeNode.title = ui("时间未知（本条来自网页抓取，显示的是抓取时间）", "Sent time unknown. Showing capture time.");
      timeNode.className = "time-approximate";
    }
    head.appendChild(timeNode);
    if (message.source === "dom") {
      var domBadge = el("span", "dom-source", "DOM");
      domBadge.title = ui("本条来自网页 DOM 捕获", "Captured from the web page");
      head.appendChild(domBadge);
    }
    if (message.unfinished) {
      head.appendChild(el("span", "unfinished", ui("未完成", "Unfinished")));
    }
    if (message.capture_limited) {
      head.appendChild(el("span", "unfinished", ui("部分内容受采集限制", "Capture limited")));
    }
    if (message.versions > 1) {
      head.appendChild(el("span", "version-count", message.versions + ui(" 个版本", " versions")));
    }
    body.appendChild(head);

    var content = el("div", "content");
    var assets = Array.isArray(message.assets) ? message.assets : [];
    var images = {assets: new Map(assets.map(function (asset) { return [asset.key, asset]; })), used: new Set()};
    var blocks = Array.isArray(message.structure) ? message.structure : [];
    if (message.role === "user") {
      var thumbnails = el("div", "user-image-thumbnails");
      assets.forEach(function (asset) {
        var image = storedImage(asset);
        if (!image) return;
        images.used.add(asset.key);
        thumbnails.appendChild(image);
      });
      if (thumbnails.childElementCount) {
        article.classList.add("has-image-attachments");
        body.appendChild(thumbnails);
        blocks = blocks.filter(function (block) { return block.kind !== "image"; });
      }
    }
    if (blocks.length) {
      renderBlocks(content, blocks, images);
    } else if (message.text && message.content_kind === "text") {
      content.appendChild(el("p", "plain-text", message.text));
    } else if (message.text) {
      renderMarkdown(content, message.text);
    }
    if (message.tool_kind === "output") {
      var imageAsset = assets.some(function (asset) { return /^image\//i.test(asset.mime || ""); });
      content.querySelectorAll("pre > code.language-text").forEach(function (code) {
        var output = code.textContent;
        var cleaned = output.replace(/^<<ImageDisplayed>>[ \t]*$/gm, "");
        if (cleaned === output) return;
        var pre = code.parentElement;
        if (!imageAsset) pre.after(el("p", "widget-note", ui("工具输出的图片未归档", "Tool image unavailable")));
        if (cleaned.trim()) code.textContent = cleaned.trimEnd() + "\n";
        else pre.remove();
      });
    }
    body.appendChild(content);

    var previews = el("div", "asset-image-previews");
    assets.forEach(function (asset) {
      if (images.used.has(asset.key)) return;
      var preview = storedImage(asset);
      if (preview) {
        previews.appendChild(preview);
        images.used.add(asset.key);
      }
    });
    if (previews.childElementCount) body.appendChild(previews);
    var fileAssets = assets.filter(function (asset) { return !images.used.has(asset.key); });
    if (fileAssets.length) {
      var assetBox = el("div", "assets");
      fileAssets.forEach(function (asset) { assetBox.appendChild(renderAsset(asset)); });
      body.appendChild(assetBox);
    }

    article.appendChild(avatar);
    article.appendChild(body);
    return article;
  }

  function renderAsset(asset) {
    var node;
    if (asset.url) {
      node = el("a", "asset");
      node.href = asset.url;
      node.title = asset.name;
    } else {
      node = el("div", "asset is-reference");
      node.title = label(asset.status_note) || asset.status || "";
    }
    node.appendChild(el("span", "asset-icon", "📎"));
    var body = el("span", "asset-body");
    body.appendChild(el("span", "asset-name", asset.name));
    var meta = [label(asset.status_note) || asset.status];
    if (asset.size) { meta.push(formatBytes(asset.size)); }
    body.appendChild(el("span", "asset-meta", meta.filter(Boolean).join(" · ")));
    node.appendChild(body);
    return node;
  }

  // --- loading ------------------------------------------------------------
  function loadConversations(append) {
    var seq = ++state.listSeq;
    if (!state.account) { state.total = 0; renderEmpty(); renderConversations(); return; }
    var offset = append ? state.conversations.length : 0;
    var query = state.search ? "?q=" + encodeURIComponent(state.search) +
      "&limit=" + CONVERSATION_LIMIT + "&offset=" + offset : "?limit=" + CONVERSATION_LIMIT + "&offset=" + offset;
    var url = "/viewer/api/accounts/" + encodeURIComponent(state.account) + "/conversations" + query;
    return fetchJson(url).then(function (payload) {
      if (seq !== state.listSeq) return;
      var items = Array.isArray(payload.conversations) ? payload.conversations : [];
      state.conversations = append ? state.conversations.concat(items) : items;
      state.total = typeof payload.total === "number" ? payload.total : state.conversations.length;
      renderConversations();
      showError("");
    }).catch(function (error) {
      if (seq !== state.listSeq) return;
      if (!append) {
        state.conversations = [];
        state.total = 0;
      }
      renderConversations();
      showError(ui("加载会话列表失败：", "Could not load conversations: ") + error.message);
    });
  }

  function loadAccounts() {
    return fetchJson("/viewer/api/accounts").then(function (payload) {
      state.accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
      state.accountsLoaded = true;
      var route = parseRoute();
      var preferred = null;
      if (route.account) {
        state.accounts.forEach(function (account) { if (account.id === route.account) { preferred = account.id; } });
      }
      if (!preferred) {
        var fallback = null;
        state.accounts.forEach(function (account) {
          if (account.default) { fallback = account.id; }
        });
        preferred = fallback || (state.accounts[0] ? state.accounts[0].id : null);
      }
      state.account = preferred;
      renderAccounts();
      showError("");
      return loadConversations().then(function () {
        if (route.conversation && preferred === route.account) {
          var known = false;
          state.conversations.forEach(function (conversation) {
            if (conversation.id === route.conversation) { known = true; }
          });
          if (known) { selectConversation(route.conversation, { silent: true }); }
        } else {
          renderEmpty();
        }
      });
    }).catch(function (error) {
      state.accounts = [];
      state.conversations = [];
      renderAccounts();
      renderConversations();
      showError(ui("加载账号失败：", "Could not load accounts: ") + error.message);
    });
  }

  function parseRoute() {
    var hash = location.hash || "";
    if (hash.indexOf("#/") !== 0) { return { account: null, conversation: null }; }
    var parts = hash.slice(2).split("/");
    var account = null;
    var conversation = null;
    try {
      account = parts[0] ? decodeURIComponent(parts[0]) : null;
      conversation = parts[1] ? decodeURIComponent(parts[1]) : null;
    } catch (error) {
      return { account: null, conversation: null };
    }
    return { account: account, conversation: conversation };
  }

  function refreshAll() {
    var route = parseRoute();
    state.search = byId("search-input").value.trim();
    return loadAccounts().then(function () {
      if (route.conversation && state.account === route.account) {
        selectConversation(route.conversation);
      }
    });
  }

  // --- collapsible sidebar & narrow-screen drawer ------------------------
  var SIDEBAR_STORAGE_KEY = "cca.viewer.sidebarCollapsed";
  var narrowSidebarQuery = window.matchMedia("(max-width: 760px)");
  var desktopSidebarCollapsed = false;
  var drawerRestoreFocus = true;

  try {
    desktopSidebarCollapsed = window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch (error) {
    desktopSidebarCollapsed = false;
  }

  function setPageInert(value) {
    var header = document.querySelector(".app-header");
    var main = byId("main");
    if (header) { header.inert = value; }
    if (main) { main.inert = value; }
  }

  function updateSidebarToggleState(expanded) {
    var openBtn = byId("sidebar-open");
    var closeBtn = byId("sidebar-close");
    if (openBtn) { openBtn.setAttribute("aria-expanded", String(expanded)); }
    if (closeBtn) { closeBtn.setAttribute("aria-expanded", String(expanded)); }
  }

  function forceCloseDrawer() {
    var sidebar = byId("sidebar");
    if (!sidebar) { return; }
    if (sidebar.matches && sidebar.matches(":popover-open") && typeof sidebar.hidePopover === "function") {
      sidebar.hidePopover();
    }
    setPageInert(false);
    sidebar.removeAttribute("aria-modal");
    sidebar.style.removeProperty("--drawer-backdrop");
    updateSidebarToggleState(false);
  }

  function syncSidebarMode() {
    var app = byId("app");
    var sidebar = byId("sidebar");
    var closeBtn = byId("sidebar-close");
    if (!app || !sidebar) { return; }
    if (narrowSidebarQuery.matches) {
      app.classList.remove("is-sidebar-collapsed");
      sidebar.setAttribute("popover", "manual");
      sidebar.setAttribute("role", "dialog");
      if (closeBtn) { closeBtn.setAttribute("autofocus", ""); }
      updateSidebarToggleState(sidebar.hasAttribute("aria-modal"));
    } else {
      forceCloseDrawer();
      sidebar.removeAttribute("popover");
      sidebar.removeAttribute("role");
      if (closeBtn) { closeBtn.removeAttribute("autofocus"); }
      app.classList.toggle("is-sidebar-collapsed", desktopSidebarCollapsed);
      updateSidebarToggleState(!desktopSidebarCollapsed);
    }
  }

  function openSidebar() {
    var sidebar = byId("sidebar");
    if (!sidebar) { return; }
    if (!narrowSidebarQuery.matches) {
      desktopSidebarCollapsed = false;
      try { window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "0"); } catch (error) {}
      syncSidebarMode();
      return;
    }
    if (sidebar.hasAttribute("aria-modal")) { return; }
    var scroller = sidebar.querySelector(".sidebar-scroller");
    if (typeof sidebar.showPopover === "function") {
      sidebar.showPopover();
    }
    setPageInert(true);
    sidebar.setAttribute("aria-modal", "true");
    updateSidebarToggleState(true);
    if (!scroller) { return; }
    if (!CSS.supports("scroll-initial-target", "nearest")) {
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: "instant" });
      window.requestAnimationFrame(function () {
        window.requestAnimationFrame(function () {
          if (sidebar.hasAttribute("aria-modal")) {
            scroller.scrollTo({ left: 0, behavior: "auto" });
          }
        });
      });
    } else {
      scroller.scrollTo({ left: 0, behavior: "auto" });
    }
  }

  function closeSidebar(options) {
    var restoreFocus = !options || options.restoreFocus !== false;
    var sidebar = byId("sidebar");
    if (!sidebar) { return; }
    if (!narrowSidebarQuery.matches) {
      desktopSidebarCollapsed = true;
      try { window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "1"); } catch (error) {}
      syncSidebarMode();
      if (restoreFocus) {
        var openBtn = byId("sidebar-open");
        if (openBtn) { openBtn.focus(); }
      }
      return;
    }
    if (!sidebar.hasAttribute("aria-modal")) { return; }
    drawerRestoreFocus = restoreFocus;
    var scroller = sidebar.querySelector(".sidebar-scroller");
    if (scroller) {
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: "auto" });
    } else {
      forceCloseDrawer();
    }
  }

  function bindSidebarEvents() {
    var sidebar = byId("sidebar");
    var openBtn = byId("sidebar-open");
    var closeBtn = byId("sidebar-close");
    if (!sidebar) { return; }
    var scroller = sidebar.querySelector(".sidebar-scroller");
    var sheet = sidebar.querySelector(".sidebar-sheet");

    if (openBtn) { openBtn.addEventListener("click", openSidebar); }
    if (closeBtn) { closeBtn.addEventListener("click", function () { closeSidebar(); }); }

    sidebar.addEventListener("click", function (event) {
      if (narrowSidebarQuery.matches && sheet && !sheet.contains(event.target)) {
        closeSidebar();
      }
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && narrowSidebarQuery.matches && sidebar.hasAttribute("aria-modal")) {
        closeSidebar();
      }
    });

    if (scroller && sheet && !CSS.supports("animation-timeline: scroll()")) {
      scroller.addEventListener("scroll", function () {
        if (!narrowSidebarQuery.matches || !sheet.offsetWidth) { return; }
        var ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / sheet.offsetWidth));
        sidebar.style.setProperty("--drawer-backdrop", String(ratio));
      });
    }

    if (sheet && typeof IntersectionObserver === "function") {
      var visibleThreshold = 1 / Math.max(window.innerWidth || 320, 320);
      var observer = new IntersectionObserver(function (entries) {
        if (!narrowSidebarQuery.matches || !sidebar.hasAttribute("aria-modal")) { return; }
        var entry = entries[entries.length - 1];
        if (entry.intersectionRatio < visibleThreshold) {
          forceCloseDrawer();
          if (drawerRestoreFocus && openBtn) { openBtn.focus(); }
          drawerRestoreFocus = true;
        } else if (entry.intersectionRatio === 1) {
          updateSidebarToggleState(true);
        }
      }, { root: sidebar, threshold: [visibleThreshold, 1] });
      observer.observe(sheet);
    }

    if (typeof narrowSidebarQuery.addEventListener === "function") {
      narrowSidebarQuery.addEventListener("change", syncSidebarMode);
    }
    syncSidebarMode();
  }

  function bindEvents() {
    bindSidebarEvents();
    byId("account-select").addEventListener("change", function (event) {
      state.account = event.target.value || null;
      state.activeConversation = null;
      renderEmpty();
      if (state.account) {
        history.replaceState(null, "", "#/" + encodeURIComponent(state.account));
      } else {
        history.replaceState(null, "", location.pathname);
      }
      loadConversations();
    });

    var searchInput = byId("search-input");
    var timer = null;
    searchInput.addEventListener("input", function () {
      if (timer) { window.clearTimeout(timer); }
      timer = window.setTimeout(function () {
        state.search = searchInput.value.trim();
        loadConversations();
      }, SEARCH_DEBOUNCE_MS);
    });
    searchInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        if (timer) { window.clearTimeout(timer); }
        state.search = searchInput.value.trim();
        loadConversations();
      }
    });

    localizeShell();
    byId("refresh-button").addEventListener("click", function () { void refreshAll(); });
    window.addEventListener("hashchange", function () {
      var route = parseRoute();
      if (route.account && route.account !== state.account) {
        state.account = route.account;
        renderAccounts();
        loadConversations().then(function () {
          if (route.conversation) { selectConversation(route.conversation, { silent: true }); }
        });
      } else if (route.conversation && route.conversation !== state.activeConversation) {
        selectConversation(route.conversation, { silent: true });
      }
    });
  }

  function start() {
    bindEvents();
    void loadAccounts();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
