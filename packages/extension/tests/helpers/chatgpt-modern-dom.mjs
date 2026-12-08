// Synthetic M2.4 modern-ChatGPT turn DOM. Structure is based on anonymized
// observations of the live 2026-10 chat surface; every id/text here is fake.
import { createNode, createDocument } from "./chatgpt-dom.mjs";

function setRects(node, visible) {
  node.getClientRects = () => (visible ? [{ width: 100, height: 20 }] : []);
  return node;
}

function paragraph(text) {
  return createNode("p", { "data-d-text-flow": "", "data-d-component": "text" }, [], text);
}

function richContent(parts) {
  const content = createNode("div", {});
  for (const part of parts || []) {
    if (part.kind === "code") {
      const block = createNode("div", { "data-code-block": "true" });
      const bar = createNode("div", { "data-markdown-copy": "exclude", contenteditable: "false" }, [], "复制代码");
      const pre = createNode("pre");
      const code = createNode("code", { class: "language-js" }, [], part.text);
      pre.children.push(code);
      code.parent = pre;
      block.children.push(bar, pre);
      bar.parent = block;
      pre.parent = block;
      content.children.push(block);
    } else if (part.kind === "table") {
      const table = createNode("table");
      for (const row of part.rows) {
        const tr = createNode("tr");
        for (const cell of row) {
          const td = createNode("td", {}, [], cell);
          tr.children.push(td);
          td.parent = tr;
        }
        table.children.push(tr);
        tr.parent = table;
      }
      content.children.push(table);
    } else if (part.kind === "list") {
      const list = createNode(part.ordered ? "ol" : "ul");
      for (const item of part.items) {
        const li = createNode("li", {}, [], item);
        list.children.push(li);
        li.parent = list;
      }
      content.children.push(list);
    } else if (part.kind === "heading") {
      content.children.push(createNode(`h${part.level || 2}`, {}, [], part.text));
    } else if (part.kind === "image") {
      content.children.push(createNode("img", {
        alt: part.alt || "synthetic attachment",
        "data-mime": part.mime || "image/png",
        "data-size": String(part.size || 0),
      }));
    } else {
      content.children.push(paragraph(part.text || ""));
    }
  }
  return content;
}

function makeTurn(options) {
  const {
    userId,
    assistantId,
    conversationId,
    userText = null,
    userImage = null,
    assistantParts = [],
    assistantText = null,
    state = "complete",
    extraDilIds = [],
  } = options;
  const turn = createNode("div", { "data-turn-key": userId || "synthetic-turn" });
  const stateNode = createNode("div", { "data-talvt-turn-state": state });
  turn.children.push(stateNode);
  stateNode.parent = turn;

  if (userText !== null) {
    const userGroup = createNode("div", {
      class: "group/user-message",
      "data-chatgpt-search-unit-key": "synthetic-user-unit",
      "data-chatgpt-search-message-ids": userId || "",
    });
    const bubble = createNode("div", {
      "data-user-message-bubble": "true",
      class: "bg-user-message",
    });
    const inner = createNode("div", { class: "whitespace-pre-wrap" }, [], userText);
    bubble.children.push(inner);
    inner.parent = bubble;
    userGroup.children.push(bubble);
    bubble.parent = userGroup;
    turn.children.push(userGroup);
    userGroup.parent = turn;
  }

  if (userImage !== null) {
    // Image-only user turn without the optional data-user-message-bubble
    // wrapper; the adapter must still recognize the user role root.
    const userRoot = createNode("div", {
      "data-message-author-role": "user",
      "data-message-id": userId || "",
    });
    userRoot.children.push(createNode("img", {
      alt: userImage.alt || "用户附件",
      "data-mime": userImage.mime || "image/png",
      "data-size": String(userImage.size || 0),
    }));
    userRoot.children[0].parent = userRoot;
    turn.children.push(userRoot);
    userRoot.parent = turn;
  }

  if (assistantText !== null || assistantParts.length > 0) {
    const assistantRole = createNode("h4", {
      "data-conversation-role": "assistant",
      class: "sr-only",
    }, [], "Assistant");
    turn.children.push(assistantRole);
    assistantRole.parent = turn;
    const selection = createNode("div", {
      class: "group assistant-selection",
      "data-chatgpt-selection-conversation-id": conversationId,
      "data-chatgpt-selection-message-id": assistantId || "",
    });
    const dil = createNode("div", { "data-dil-message-id": assistantId || "" });
    const content = richContent(
      assistantParts.length > 0
        ? assistantParts
        : [{ kind: "paragraph", text: assistantText || "" }],
    );
    dil.children.push(content);
    content.parent = dil;
    selection.children.push(dil);
    dil.parent = selection;
    turn.children.push(selection);
    selection.parent = turn;
    for (const extra of extraDilIds) {
      const empty = createNode("div", { "data-dil-message-id": extra });
      selection.children.push(empty);
      empty.parent = selection;
    }
  }
  const controls = createNode("div", { class: "turn-action-controls" });
  const button = createNode("button", { "data-testid": "copy-turn", "aria-label": "复制" }, [], "复制");
  controls.children.push(button);
  button.parent = controls;
  turn.children.push(controls);
  controls.parent = turn;
  return turn;
}

function makeMain(turns, visible) {
  const main = createNode("main", {
    "data-app-shell-main-surface": "1",
    "data-codex-history-swipe-page": "1",
  });
  const shell = createNode("div", { "data-app-shell-active-page": "1" });
  shell.children.push(...turns);
  for (const turn of turns) turn.parent = shell;
  main.children.push(shell);
  shell.parent = main;
  return setRects(main, visible);
}

export function createModernChatGptFixture(options = {}) {
  const { document, body } = createDocument();
  const conversationId = options.conversationId || "11111111-1111-4111-8111-111111111111";
  const oldConversationId = options.oldConversationId || "22222222-2222-4222-8222-222222222222";
  const domConversationId = options.domConversationId || conversationId;
  const path = options.pathname || `/c/${conversationId}`;

  const activeTurns = (options.turns || [
    {
      userText: "Synthetic user question",
      userId: "33333333-3333-4333-8333-333333333333",
      assistantId: "44444444-4444-4444-8444-444444444444",
      assistantParts: [
        { kind: "paragraph", text: "Synthetic assistant answer" },
        { kind: "heading", level: 2, text: "Synthetic heading" },
        { kind: "list", ordered: false, items: ["Synthetic item one", "Synthetic item two"] },
        { kind: "code", text: "const synthetic = true;" },
        { kind: "table", rows: [["Synthetic A", "Synthetic B"], ["1", "2"]] },
      ],
    },
  ]).map((turn) => makeTurn({
    ...turn,
    conversationId: domConversationId,
  }));
  const oldTurns = [
    makeTurn({
      userId: "55555555-5555-4555-8555-555555555555",
      assistantId: "66666666-6666-4666-8666-666666666666",
      conversationId: oldConversationId,
      userText: "Hidden old synthetic user",
      assistantText: "Hidden old synthetic assistant",
    }),
  ];
  const activeMain = makeMain(activeTurns, true);
  const hiddenMain = makeMain(oldTurns, false);
  if (options.includeHiddenMain !== false) {
    body.children.push(hiddenMain);
    hiddenMain.parent = body;
  }
  body.children.push(activeMain);
  activeMain.parent = body;
  const location = {
    get pathname() { return path; },
    get hostname() { return "chatgpt.com"; },
    get href() { return `https://chatgpt.com${path}`; },
  };
  return { document, location, body, activeMain, hiddenMain, conversationId, oldConversationId };
}
