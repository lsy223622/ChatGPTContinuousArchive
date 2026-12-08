// Minimal deterministic DOM for live-ChatGPT adapter tests. It implements only
// the selector shapes the adapter uses and never touches a browser.
function parseSimpleSelector(selector) {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  let tag = null;
  let attrName = null;
  let attrValue = null;
  let attrOp = null;
  let className = null;
  let rest = trimmed;
  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
  if (tagMatch) {
    tag = tagMatch[1].toLowerCase();
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith(".")) {
      const match = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!match) throw new Error(`unsupported selector: ${selector}`);
      className = match[1];
      rest = rest.slice(match[0].length);
    } else if (rest.startsWith("[")) {
      const match = /^\[([a-zA-Z0-9_-]+)(?:([*^$]?=)"([^"]*)")?\]/.exec(rest);
      if (!match) throw new Error(`unsupported selector: ${selector}`);
      attrName = match[1];
      attrOp = match[2] ?? null;
      attrValue = match[3] ?? null;
      rest = rest.slice(match[0].length);
    } else {
      throw new Error(`unsupported selector: ${selector}`);
    }
  }
  return { tag, attrName, attrOp, attrValue, className };
}

function matches(node, parsed) {
  if (parsed.tag && node.tagName.toLowerCase() !== parsed.tag) return false;
  if (parsed.className) {
    const classes = String(node.className ?? "").split(/\s+/);
    if (!classes.includes(parsed.className)) return false;
  }
  if (parsed.attrName) {
    const value = node.getAttribute(parsed.attrName);
    if (value === null) return false;
    if (parsed.attrOp === "=" && value !== parsed.attrValue) return false;
    if (parsed.attrOp === "*=" && !value.includes(parsed.attrValue)) return false;
    if (parsed.attrOp === "^=" && !value.startsWith(parsed.attrValue)) return false;
    if (parsed.attrOp === "$=" && !value.endsWith(parsed.attrValue)) return false;
  }
  return true;
}

function splitSelector(selector) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of selector.trim()) {
    if (char === "[") depth += 1;
    if (char === "]") depth -= 1;
    if (char === " " && depth === 0) {
      if (current) parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function queryAll(root, selector, into = []) {
  const groups = selector.split(",").map((part) => splitSelector(part));
  const visit = (node) => {
    for (const child of node.children) {
      for (const chain of groups) {
        if (matchesChain(child, chain)) {
          if (!into.includes(child)) into.push(child);
          break;
        }
      }
      visit(child);
    }
  };
  visit(root);
  return into;
}

function matchesChain(node, chain) {
  if (chain.length === 0) return false;
  if (!matches(node, parseSimpleSelector(chain[chain.length - 1]))) return false;
  let index = chain.length - 2;
  let current = node.parent;
  while (index >= 0) {
    let found = false;
    while (current) {
      if (matches(current, parseSimpleSelector(chain[index]))) {
        found = true;
        current = current.parent;
        break;
      }
      current = current.parent;
    }
    if (!found) return false;
    index -= 1;
  }
  return true;
}

function createNode(tag, attrs = {}, children = [], text = null) {
  const attributes = { ...attrs };
  const node = {
    nodeType: 1,
    tagName: String(tag).toLowerCase(),
    className: attributes.class ?? "",
    children: [],
    parent: null,
    _text: text,
    get textContent() {
      if (this._text !== null) return this._text;
      return this.children.map((child) => child.textContent).join("");
    },
    set textContent(value) {
      this._text = value === null || value === undefined ? null : String(value);
      this.children = [];
    },
    get innerText() {
      return this.textContent;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
    },
    setAttribute(name, value) {
      attributes[name] = String(value);
      if (name === "class") this.className = String(value);
    },
    querySelector(selector) {
      const found = queryAll(this, selector);
      return found.length > 0 ? found[0] : null;
    },
    querySelectorAll(selector) {
      return queryAll(this, selector);
    },
  };
  for (const child of children) {
    child.parent = node;
    node.children.push(child);
  }
  return node;
}

function createDocument(title = "Fixture conversation") {
  const body = createNode("body");
  const documentRef = {
    title,
    body,
    documentElement: body,
    visibilityState: "visible",
    querySelector(selector) {
      const found = queryAll(body, selector);
      return found.length > 0 ? found[0] : null;
    },
    querySelectorAll(selector) {
      return queryAll(body, selector);
    },
  };
  return { document: documentRef, body };
}

/**
 * Chat-style fixture. `messages` items: {id?, role, text, code?, language?,
 * table?, list?, quote?, image?, unsupported?}.
 */
function createChatGptFixture(options = {}) {
  const { document, body } = createDocument();
  const state = {
    pathname: options.pathname ?? "/",
    title: options.title ?? "Synthetic live conversation",
    messages: (options.messages ?? []).map((message) => ({ ...message })),
    streaming: options.streaming === true,
    fixture: options.fixture === true,
  };
  document.title = state.title;
  const location = {
    get pathname() {
      return state.pathname;
    },
    get hostname() {
      return "chatgpt.com";
    },
    get href() {
      return `https://chatgpt.com${state.pathname}`;
    },
  };

  function renderInline(parts, parent) {
    for (const part of parts || []) {
      if (typeof part === "string") {
        parent.children.push(createNode("span", {}, [], part));
        parent.children[parent.children.length - 1].parent = parent;
        continue;
      }
      const node = createNode(part.tag || "span");
      renderInline(part.children, node);
      if (part.text !== undefined && !part.children) node.textContent = part.text;
      node.parent = parent;
      parent.children.push(node);
    }
  }

  function render() {
    body.children = [];
    const main = createNode("main");
    if (state.fixture) main.setAttribute("data-cca-chatgpt-fixture", "1");
    body.children.push(main);
    main.parent = body;
    const nav = createNode("nav");
    const selected = createNode("a", { "aria-current": "page", title: state.title }, [], state.title);
    nav.children.push(selected);
    main.children.push(nav);
    state.messages.forEach((message, index) => {
      const article = createNode("article", { "data-testid": `conversation-turn-${index + 1}` });
      const role = createNode("div", {
        "data-message-author-role": message.role,
        ...(message.id ? { "data-message-id": message.id } : {}),
      });
      const markdown = createNode("div", { class: "markdown" });
      let primary = false;
      if (message.paragraphs) {
        primary = true;
        for (const paragraph of message.paragraphs) {
          markdown.children.push(createNode("p", {}, [], paragraph));
        }
      }
      if (message.inline) {
        primary = true;
        const paragraph = createNode("p");
        renderInline(message.inline, paragraph);
        markdown.children.push(paragraph);
      }
      if (message.code) {
        primary = true;
        const pre = createNode("pre");
        const code = createNode("code", {
          class: message.language ? `language-${message.language}` : "",
        }, [], message.code);
        pre.children.push(code);
        code.parent = pre;
        markdown.children.push(pre);
      }
      if (message.table) {
        primary = true;
        const table = createNode("table");
        for (const row of message.table) {
          const tr = createNode("tr");
          for (const cell of row) {
            const td = createNode("td", {}, [], cell);
            tr.children.push(td);
            td.parent = tr;
          }
          table.children.push(tr);
          tr.parent = table;
        }
        markdown.children.push(table);
      }
      if (!primary) {
        markdown.children.push(createNode("p", {}, [], message.text ?? ""));
      }
      if (message.quote) {
        markdown.children.push(createNode("blockquote", {}, [], message.quote));
      }
      if (message.list) {
        const ul = createNode("ul");
        for (const item of message.list) {
          const li = createNode("li", {}, [], item);
          ul.children.push(li);
          li.parent = ul;
        }
        markdown.children.push(ul);
      }
      if (message.image) {
        markdown.children.push(createNode("img", {
          alt: message.image.alt ?? "",
          "data-mime": message.image.mime ?? "image/png",
          "data-size": String(message.image.size ?? 0),
          ...(message.image.assetId ? { "data-asset-id": message.image.assetId } : {}),
        }));
      }
      if (message.attachment) {
        markdown.children.push(createNode("div", {
          "data-testid": "attachment",
          "data-file-id": message.attachment.id ?? "",
          "data-mime": message.attachment.mime ?? "application/octet-stream",
          "data-size": String(message.attachment.size ?? 0),
        }, [], message.attachment.name ?? ""));
      }
      if (message.unsupported) {
        markdown.children.push(createNode(message.unsupported));
      }
      for (const child of markdown.children) child.parent = markdown;
      role.children.push(markdown);
      markdown.parent = role;
      article.children.push(role);
      role.parent = article;
      main.children.push(article);
      article.parent = main;
    });
    if (state.streaming) {
      main.children.push(createNode("button", { "data-testid": "stop-button" }, [], "Stop"));
    }
  }

  render();
  const mutationCallbacks = new Set();
  return {
    document,
    location,
    state,
    render,
    _registerMutationCallback(callback) {
      mutationCallbacks.add(callback);
    },
    _unregisterMutationCallback(callback) {
      mutationCallbacks.delete(callback);
    },
    fireMutation() {
      for (const callback of [...mutationCallbacks]) {
        try {
          callback([{ type: "childList", target: body, addedNodes: [], removedNodes: [] }]);
        } catch {
          // Test fixture observer errors are surfaced by the engine tests.
        }
      }
    },
    get root() {
      return body;
    },
    setPath(pathname) {
      // SPA route changes may update the URL before React replaces the DOM.
      state.pathname = pathname;
    },
    setMessages(messages) {
      state.messages = messages.map((message) => ({ ...message }));
      render();
    },
    setMessageAttribute(index, name, value) {
      const roles = document.querySelectorAll("[data-message-author-role]");
      if (!roles[index]) throw new Error(`message ${index} not found`);
      roles[index].setAttribute(name, value);
      if (name === "data-message-id") state.messages[index].id = value;
    },
    setStreaming(streaming) {
      state.streaming = streaming;
      render();
    },
    setTitle(title) {
      state.title = title;
      document.title = title;
      render();
    },
  };
}

export { createChatGptFixture, createNode, createDocument };
