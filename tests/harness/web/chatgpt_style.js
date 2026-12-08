// Synthetic "ChatGPT-style" DOM fixture for the live adapter E2E. This is test
// content only: no network, no account, no real ChatGPT markup claim.
(() => {
  const DEFAULT_ID = "11111111-1111-4111-8111-111111111111";
  const DEFAULT_TITLE = "Synthetic live conversation";
  const state = {
    conversationId: DEFAULT_ID,
    title: DEFAULT_TITLE,
    messages: [
      { id: "user-1", role: "user", text: "Synthetic live question" },
      { id: "assistant-1", role: "assistant", text: "Synthetic live answer" },
    ],
    streaming: false,
    counter: 2,
    modern: new URLSearchParams(location.search).get("mode") === "modern",
  };
  const turns = document.getElementById("turns");
  const titleLink = document.getElementById("chat-title");
  const STATE_KEY = "cca-chatgpt-fixture-state-v1";

  function saveState() {
    try {
      sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch {
      // Fixture state persistence is best effort only.
    }
  }

  function restoreState() {
    try {
      const raw = sessionStorage.getItem(STATE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.messages)) return false;
      state.conversationId = parsed.conversationId || DEFAULT_ID;
      state.title = parsed.title || DEFAULT_TITLE;
      state.messages = parsed.messages;
      state.streaming = parsed.streaming === true;
      state.counter = parsed.counter || state.messages.length + 2;
      return true;
    } catch {
      return false;
    }
  }

  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs || {})) node.setAttribute(name, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function messageMarkdown(message) {
    const markdown = el("div", { class: "markdown" });
    if (message.paragraphs) {
      for (const paragraph of message.paragraphs) markdown.appendChild(el("p", {}, paragraph));
      return markdown;
    }
    if (message.inline) {
      const paragraph = el("p");
      const renderInline = (parts, parent) => {
        for (const part of parts || []) {
          const node = el(part.tag || "span");
          if (part.children) renderInline(part.children, node);
          if (part.text !== undefined && !part.children) node.textContent = part.text;
          parent.appendChild(node);
        }
      };
      renderInline(message.inline, paragraph);
      markdown.appendChild(paragraph);
      return markdown;
    }
    if (message.code) {
      const pre = el("pre");
      const code = el("code", { class: message.language ? `language-${message.language}` : "" }, message.code);
      pre.appendChild(code);
      markdown.appendChild(pre);
      return markdown;
    }
    if (message.table) {
      const table = el("table");
      for (const row of message.table) {
        const tr = el("tr");
        for (const cell of row) tr.appendChild(el("td", {}, cell));
        table.appendChild(tr);
      }
      markdown.appendChild(table);
      return markdown;
    }
    markdown.appendChild(el("p", {}, message.text || ""));
    if (message.quote) markdown.appendChild(el("blockquote", {}, message.quote));
    if (message.list) {
      const ul = el("ul");
      for (const item of message.list) ul.appendChild(el("li", {}, item));
      markdown.appendChild(ul);
    }
    if (message.image) {
      markdown.appendChild(
        el("img", {
          alt: message.image.alt || "",
          "data-mime": message.image.mime || "image/png",
          "data-size": String(message.image.size || 0),
        }),
      );
    }
    if (message.unsupported) markdown.appendChild(el(message.unsupported));
    return markdown;
  }

  function modernTurnBase(turnKey) {
    const turn = el("div", { "data-turn-key": turnKey });
    turn.appendChild(el("div", { "data-talvt-turn-state": state.streaming ? "streaming" : "complete" }));
    return turn;
  }

  function modernMessageMarkdown(message) {
    const markdown = el("div", { class: "markdown" });
    if (message.paragraphs) {
      for (const paragraph of message.paragraphs) markdown.appendChild(el("p", {}, paragraph));
    } else if (message.inline) {
      const paragraph = el("p");
      const renderInline = (parts, parent) => {
        for (const part of parts || []) {
          const node = el(part.tag || "span");
          if (part.children) renderInline(part.children, node);
          if (part.text !== undefined && !part.children) node.textContent = part.text;
          parent.appendChild(node);
        }
      };
      renderInline(message.inline, paragraph);
      markdown.appendChild(paragraph);
    } else if (message.text) {
      markdown.appendChild(el("p", {}, message.text));
    }
    if (message.code) {
      const pre = el("pre");
      pre.appendChild(el("code", { class: message.language ? `language-${message.language}` : "" }, message.code));
      markdown.appendChild(pre);
    }
    if (message.table) {
      const table = el("table");
      for (const row of message.table) {
        const tr = el("tr");
        for (const cell of row) tr.appendChild(el("td", {}, cell));
        table.appendChild(tr);
      }
      markdown.appendChild(table);
    }
    if (message.list) {
      const ul = el("ul");
      for (const item of message.list) ul.appendChild(el("li", {}, item));
      markdown.appendChild(ul);
    }
    if (message.quote) markdown.appendChild(el("blockquote", {}, message.quote));
    if (message.image) {
      markdown.appendChild(el("img", {
        alt: message.image.alt || "",
        "data-mime": message.image.mime || "image/png",
        "data-size": String(message.image.size || 0),
      }));
    }
    return markdown;
  }

  function renderModern() {
    turns.textContent = "";
    const activeMain = el("main", {
      "data-app-shell-main-surface": "1",
      "data-codex-history-swipe-page": "1",
    });
    const hiddenMain = el("main", {
      "data-app-shell-main-surface": "1",
      "data-codex-history-swipe-page": "1",
    });
    hiddenMain.style.display = "none";
    const oldTurn = modernTurnBase("hidden-old-user");
    const oldUserGroup = el("div", {
      "data-chatgpt-search-unit-key": "hidden-old-unit",
      "data-chatgpt-search-message-ids": "hidden-old-user",
    });
    const oldBubble = el("div", { "data-user-message-bubble": "true" });
    oldBubble.appendChild(el("div", { class: "whitespace-pre-wrap" }, "Hidden old synthetic user"));
    oldUserGroup.appendChild(oldBubble);
    oldTurn.appendChild(oldUserGroup);
    oldTurn.appendChild(el("h4", { "data-conversation-role": "assistant", class: "sr-only" }, "Assistant"));
    const oldSelection = el("div", {
      "data-chatgpt-selection-conversation-id": "22222222-2222-4222-8222-222222222222",
      "data-chatgpt-selection-message-id": "hidden-old-assistant",
    });
    const oldDil = el("div", { "data-dil-message-id": "hidden-old-assistant" });
    oldDil.appendChild(el("p", {}, "Hidden old synthetic assistant"));
    oldSelection.appendChild(oldDil);
    oldTurn.appendChild(oldSelection);
    hiddenMain.appendChild(oldTurn);

    let index = 0;
    while (index < state.messages.length) {
      const message = state.messages[index];
      const next = state.messages[index + 1];
      if (message.role === "user") {
        const turn = modernTurnBase(message.id || `user-${index}`);
        const group = el("div", {
          "data-chatgpt-search-unit-key": `unit-${index}`,
          "data-chatgpt-search-message-ids": message.id || `user-${index}`,
        });
        const bubble = el("div", { "data-user-message-bubble": "true" });
        bubble.appendChild(modernMessageMarkdown(message));
        group.appendChild(bubble);
        turn.appendChild(group);
        if (next && next.role === "assistant") {
          turn.appendChild(el("h4", { "data-conversation-role": "assistant", class: "sr-only" }, "Assistant"));
          const selection = el("div", {
            "data-chatgpt-selection-conversation-id": state.conversationId || "pending-synthetic",
            "data-chatgpt-selection-message-id": next.id || `assistant-${index + 1}`,
          });
          const dil = el("div", { "data-dil-message-id": next.id || `assistant-${index + 1}` });
          dil.appendChild(modernMessageMarkdown(next));
          selection.appendChild(dil);
          turn.appendChild(selection);
          index += 1;
        }
        activeMain.appendChild(turn);
      } else {
        const turn = modernTurnBase(message.id || `assistant-${index}`);
        turn.appendChild(el("h4", { "data-conversation-role": "assistant", class: "sr-only" }, "Assistant"));
        const selection = el("div", {
          "data-chatgpt-selection-conversation-id": state.conversationId || "pending-synthetic",
          "data-chatgpt-selection-message-id": message.id || `assistant-${index}`,
        });
        const dil = el("div", { "data-dil-message-id": message.id || `assistant-${index}` });
        dil.appendChild(modernMessageMarkdown(message));
        selection.appendChild(dil);
        turn.appendChild(selection);
        activeMain.appendChild(turn);
      }
      index += 1;
    }
    turns.appendChild(hiddenMain);
    turns.appendChild(activeMain);
    if (state.streaming) {
      activeMain.appendChild(el("button", { "data-testid": "stop-button" }, "Stop generating"));
    }
    saveState();
  }

  function render() {
    titleLink.textContent = state.title;
    titleLink.setAttribute("title", state.title);
    document.title = `${state.title} - ChatGPT`;
    document.getElementById("chatgpt-fixture").setAttribute("data-cca-chatgpt-fixture", "1");
    if (state.modern) {
      renderModern();
      return;
    }
    turns.textContent = "";
    state.messages.forEach((message, index) => {
      const article = el("article", { "data-testid": `conversation-turn-${index + 1}` });
      const role = el("div", {
        "data-message-author-role": message.role,
        ...(message.id ? { "data-message-id": message.id } : {}),
      });
      role.appendChild(messageMarkdown(message));
      article.appendChild(role);
      turns.appendChild(article);
    });
    if (state.streaming) {
      turns.appendChild(el("button", { "data-testid": "stop-button" }, "Stop generating"));
    }
    saveState();
  }

  function setPathForConversation(conversationId) {
    const path = conversationId ? `/chatgpt-style/c/${conversationId}` : "/chatgpt-style";
    history.pushState({ conversationId }, "", path);
  }

  function setPathOnly(path) {
    // URL-first/DOM-later transition: update the address bar without rendering.
    history.replaceState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  function setMessageAttributeByIndex(index, name, value) {
    const role = document.querySelectorAll("[data-message-author-role]")[index];
    if (!role) throw new Error(`message ${index} not found`);
    role.setAttribute(name, value);
    if (name === "data-message-id" && state.messages[index]) state.messages[index].id = value;
  }

  function setConversation({ id, title, messages }) {
    state.conversationId = id || null;
    state.title = title || "Synthetic live conversation";
    state.messages = Array.isArray(messages) ? messages.map((message) => ({ ...message })) : [];
    state.streaming = false;
    setPathForConversation(state.conversationId);
    render();
  }

  function appendMessage({ role, text, id, image, unsupported, code, language, table, paragraphs, inline }) {
    state.counter += 1;
    const message = {
      id: id || `msg-${state.counter}`,
      role,
      text: text || "",
      ...(image ? { image } : {}),
      ...(unsupported ? { unsupported } : {}),
      ...(code ? { code } : {}),
      ...(language ? { language } : {}),
      ...(table ? { table } : {}),
      ...(paragraphs ? { paragraphs } : {}),
      ...(inline ? { inline } : {}),
    };
    state.messages.push(message);
    render();
    return message.id;
  }

  function setAssistantText(text, streaming = true) {
    const last = [...state.messages].reverse().find((message) => message.role === "assistant");
    if (!last) throw new Error("no assistant message");
    last.text = String(text);
    state.streaming = streaming === true;
    render();
  }

  function settleAssistant() {
    state.streaming = false;
    render();
  }

  function addAsset({ alt, mime, size }) {
    const last = [...state.messages].reverse().find((message) => message.role === "assistant");
    if (!last) throw new Error("no assistant message");
    last.image = { alt: alt || "synthetic attachment", mime: mime || "image/png", size: size || 0 };
    render();
  }

  function editMessage(id, text) {
    const message = state.messages.find((item) => item.id === id);
    if (!message) throw new Error("message not found");
    message.text = String(text);
    render();
  }

  function regenerateAssistant({ id, text }) {
    const index = state.messages.map((message) => message.role).lastIndexOf("assistant");
    if (index < 0) throw new Error("no assistant message");
    state.counter += 1;
    state.messages[index] = { id: id || `msg-${state.counter}`, role: "assistant", text: String(text || "") };
    state.streaming = false;
    render();
  }

  function reset() {
    state.conversationId = DEFAULT_ID;
    state.title = DEFAULT_TITLE;
    state.messages = [
      { id: "user-1", role: "user", text: "Synthetic live question" },
      { id: "assistant-1", role: "assistant", text: "Synthetic live answer" },
    ];
    state.streaming = false;
    state.counter = 2;
    try {
      sessionStorage.removeItem(STATE_KEY);
    } catch {
      // Best effort only.
    }
    setPathForConversation(DEFAULT_ID);
    render();
  }

  window.__chatgptFixture = {
    getState: () => JSON.parse(JSON.stringify(state)),
    setConversation,
    appendMessage,
    setAssistantText,
    settleAssistant,
    addAsset,
    editMessage,
    regenerateAssistant,
    reset,
    setPathOnly,
    setMessageAttributeByIndex,
  };
  const restored = restoreState();
  if (!restored) {
    if (new URLSearchParams(location.search).get("mode") === "pending") {
      state.conversationId = null;
      state.title = "Pending synthetic conversation A";
      state.messages = [{ id: "pending-a-1", role: "user", text: "pending A visible message" }];
      history.replaceState({ conversationId: null }, "", "/chatgpt-style");
    } else if (!location.pathname.startsWith("/chatgpt-style/c/")) {
      setPathForConversation(DEFAULT_ID);
    }
  }
  render();
})();
