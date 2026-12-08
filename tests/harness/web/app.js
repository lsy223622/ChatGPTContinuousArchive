'use strict';

/*
 * Synthetic Chat - fixture-only page controller for the CCA offline harness.
 *
 * SECURITY NOTES (binding):
 * - This page is purely synthetic: no real conversations, links, third-party
 *   scripts or telemetry. It only talks to its own loopback origin.
 * - All model-controlled strings are assigned with textContent / setAttribute.
 *   There is deliberately no HTML-markup sink in this file.
 * - The page polls GET /state?tab=<tab>&since=<revision> roughly every 150 ms
 *   and re-renders only when the server revision changes.
 * - window.__fakePage exists ONLY on this fake page; it is not production code.
 *
 * DOM contract implemented here (docs/11-M1-CONTRACT.md §5):
 *   #app[data-cca-conversation][data-conversation-id][data-conversation-stable][data-conversation-title]
 *   article[data-testid="message"][data-cca-message][data-message-id][data-role]
 *           [data-parent-id][data-stream-state]
 *     div[data-cca-text]
 *     span[data-cca-attachment][data-asset-id][data-filename][data-mime][data-size]
 */

(function () {
  var POLL_INTERVAL_MS = 150;
  var BANNER_TEXT = 'SYNTHETIC HARNESS \u2014 not a real ChatGPT page; no real data';
  var MAX_LOG_ITEMS = 60;
  var FALLBACK_ASSETS = [
    { key: 'hello-text', filename: 'hello.txt', mime: 'text/plain', size: 122 },
    { key: 'empty-bin', filename: 'empty.bin', mime: 'application/octet-stream', size: 0 },
    { key: 'tiny-png', filename: 'tiny-synthetic.png', mime: 'image/png', size: 100 },
    { key: 'html-as-binary', filename: 'login-page.html', mime: 'text/html', size: 542 }
  ];
  var ROUTE_PATTERN = /^\/c\/[A-Za-z0-9._:-]{1,128}$/;
  var TAB_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

  function parseTab() {
    var raw = new URLSearchParams(window.location.search).get('tab') || 'tab-default';
    return TAB_PATTERN.test(raw) ? raw : 'tab-default';
  }

  function parseConversationFromPath() {
    var match = window.location.pathname.match(/^\/c\/([A-Za-z0-9._:-]{1,128})$/);
    return match ? match[1] : null;
  }

  var TAB = parseTab();
  var requestedConversation =
    new URLSearchParams(window.location.search).get('conversation') || parseConversationFromPath();

  var dom = {
    app: document.getElementById('app'),
    status: document.getElementById('status'),
    connection: document.getElementById('connection'),
    log: document.getElementById('log'),
    emptyHint: document.getElementById('empty-hint'),
    banner: document.getElementById('harness-banner'),
    assetSelect: document.getElementById('select-asset'),
    inputConversationId: document.getElementById('input-conversation-id'),
    inputConversationTitle: document.getElementById('input-conversation-title'),
    inputText: document.getElementById('input-text'),
    inputMessageId: document.getElementById('input-message-id'),
    inputEditText: document.getElementById('input-edit-text'),
    inputHiddenCount: document.getElementById('input-hidden-count')
  };

  var currentState = null;
  var lastRevision = null;
  var fixtureAssets = FALLBACK_ASSETS.slice();
  var renderedMessages = new Map();
  var chunkCounters = new Map();
  var tempCounter = 0;
  var stableCounter = 1;
  var pollTimer = null;
  var pollInFlight = false;
  var connectionText = '';

  // ------------------------------------------------------------------ helpers
  function encodeTab() {
    return encodeURIComponent(TAB);
  }

  function setConnection(text, kind) {
    if (connectionText === text) {
      return;
    }
    connectionText = text;
    dom.connection.textContent = text;
    dom.connection.className = 'connection' + (kind ? ' connection-' + kind : '');
  }

  function logLine(message) {
    var item = document.createElement('li');
    var stamp = new Date().toISOString().slice(11, 19);
    item.textContent = '[' + stamp + 'Z] ' + String(message);
    dom.log.insertBefore(item, dom.log.firstChild);
    while (dom.log.childElementCount > MAX_LOG_ITEMS) {
      dom.log.removeChild(dom.log.lastElementChild);
    }
  }

  function errorCodeOf(body, status) {
    if (body && body.error && body.error.code) {
      return String(body.error.code);
    }
    return 'http_' + String(status);
  }

  async function apiGet(path) {
    var response = await fetch(path, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    var body = null;
    try {
      body = await response.json();
    } catch (error) {
      body = null;
    }
    if (!response.ok || !body || body.ok === false) {
      throw new Error(errorCodeOf(body, response.status));
    }
    return body;
  }

  async function command(name, args) {
    var response = await fetch('/control/command', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ tab: TAB, command: name, args: args || {} })
    });
    var body = null;
    try {
      body = await response.json();
    } catch (error) {
      body = null;
    }
    if (!response.ok || !body || body.ok !== true) {
      throw new Error(errorCodeOf(body, response.status));
    }
    return body;
  }

  async function runAction(label, name, args) {
    try {
      var result = await command(name, args);
      logLine(label + ': ' + name + ' ok (revision ' + result.revision + ')');
      await pollOnce();
      return result;
    } catch (error) {
      logLine(label + ': ' + name + ' failed (' + error.message + ')');
      setConnection('last action failed: ' + error.message, 'error');
      return null;
    }
  }

  function lastVisibleMessage(predicate) {
    if (!currentState || !Array.isArray(currentState.messages)) {
      return null;
    }
    for (var index = currentState.messages.length - 1; index >= 0; index -= 1) {
      var message = currentState.messages[index];
      if (!message.hidden && (typeof predicate !== 'function' || predicate(message))) {
        return message;
      }
    }
    return null;
  }

  function assetForCommand(asset) {
    if (typeof asset === 'string') {
      var found = fixtureAssets.find(function (item) {
        return item.key === asset;
      });
      if (!found) {
        return { asset_key: asset };
      }
      return { asset_key: found.key, filename: found.filename, mime: found.mime, size: found.size };
    }
    var record = asset || {};
    var size = record.size;
    if (size === undefined || size === null) {
      size = record.byte_size_hint || 0;
    }
    return {
      asset_key: String(record.asset_key || record.key || ''),
      filename: String(record.filename || record.display_name || ''),
      mime: String(record.mime || record.mime_hint || 'application/octet-stream'),
      size: Number(size)
    };
  }

  // --------------------------------------------------------------- rendering
  function createMessageNode(message) {
    var article = document.createElement('article');
    article.className = 'message';
    article.setAttribute('data-testid', 'message');
    article.setAttribute('data-cca-message', '');
    article.setAttribute('data-message-id', message.id);
    article.setAttribute('data-role', message.role);
    article.setAttribute('data-parent-id', message.parent_id == null ? '' : message.parent_id);
    article.setAttribute('data-stream-state', message.stream_state);

    var meta = document.createElement('div');
    meta.className = 'message-meta';
    var role = document.createElement('span');
    role.className = 'message-role';
    role.textContent = message.role;
    var identity = document.createElement('span');
    identity.className = 'message-id';
    identity.textContent = message.id;
    meta.append(role, identity);

    var text = document.createElement('div');
    text.className = 'message-text';
    text.setAttribute('data-cca-text', '');
    text.setAttribute('data-text-value', message.text);
    text.textContent = message.text;

    var attachments = document.createElement('div');
    attachments.className = 'message-attachments';

    article.append(meta, text, attachments);
    return article;
  }

  function attachmentSignature(attachments) {
    try {
      return JSON.stringify(attachments || []);
    } catch (error) {
      return 'unserializable';
    }
  }

  function rebuildAttachments(container, attachments) {
    container.textContent = '';
    var list = Array.isArray(attachments) ? attachments : [];
    for (var index = 0; index < list.length; index += 1) {
      var attachment = list[index] || {};
      var chip = document.createElement('span');
      chip.className = 'attachment-chip';
      chip.setAttribute('data-cca-attachment', '');
      chip.setAttribute('data-asset-id', String(attachment.asset_key == null ? '' : attachment.asset_key));
      chip.setAttribute('data-filename', String(attachment.filename == null ? '' : attachment.filename));
      chip.setAttribute('data-mime', String(attachment.mime == null ? '' : attachment.mime));
      chip.setAttribute('data-size', String(attachment.size == null ? '' : attachment.size));
      chip.textContent = String(attachment.filename == null ? '(unnamed fixture)' : attachment.filename);
      container.append(chip);
    }
    container.setAttribute('data-attachment-signature', attachmentSignature(list));
  }

  function removeUnsupportedNodes(article, text) {
    var inline = text.querySelector('[data-cca-unsupported]');
    if (inline) {
      inline.remove();
    }
    var unknownElement = article.querySelector('cca-unknown-rich-text');
    if (unknownElement) {
      unknownElement.remove();
    }
    var extraAttachment = article.querySelector('[data-cca-unknown-attachment]');
    if (extraAttachment) {
      extraAttachment.remove();
    }
  }

  function renderUnsupported(article, text, message, state, isLastVisible) {
    var enabled = state && state.unsupported_markup === true;
    var details = (state && state.unsupported_details) || null;
    if (!enabled || !details || !isLastVisible) {
      removeUnsupportedNodes(article, text);
      return;
    }
    var inline = text.querySelector('[data-cca-unsupported]');
    if (!inline) {
      inline = document.createElement('span');
      inline.setAttribute('data-cca-unsupported', 'true');
      inline.className = 'unsupported-inline';
      text.append(inline);
    }
    var sampleText = String(details.sample_text == null ? '' : details.sample_text);
    if (inline.textContent !== sampleText) {
      inline.textContent = sampleText;
    }
    if (!article.querySelector('cca-unknown-rich-text')) {
      var unknownTag = String(details.unknown_element_tag || 'cca-unknown-rich-text');
      if (!/^[a-z][a-z0-9-]{1,40}$/.test(unknownTag)) {
        unknownTag = 'cca-unknown-rich-text';
      }
      var unknown = document.createElement(unknownTag);
      unknown.setAttribute('data-cca-unknown-field', String(details.unknown_attribute || 'data-cca-unknown-field'));
      unknown.className = 'unsupported-element';
      unknown.textContent = 'synthetic unsupported element (unknown fields preserved)';
      article.append(unknown);
    }
    var attachments = article.querySelector('.message-attachments');
    if (attachments && !article.querySelector('[data-cca-unknown-attachment]')) {
      var extra = details.extra_attachment || {};
      var chip = document.createElement('span');
      chip.className = 'attachment-chip attachment-chip-unknown';
      chip.setAttribute('data-cca-attachment', '');
      chip.setAttribute('data-cca-unknown-attachment', 'true');
      chip.setAttribute('data-asset-id', String(extra.asset_key == null ? '' : extra.asset_key));
      chip.setAttribute('data-filename', String(extra.filename == null ? '' : extra.filename));
      chip.setAttribute('data-mime', String(extra.mime == null ? '' : extra.mime));
      chip.setAttribute('data-size', String(extra.size == null ? '' : extra.size));
      chip.textContent = String(extra.filename == null ? 'unknown attachment' : extra.filename);
      attachments.append(chip);
    }
  }

  function updateMessageNode(article, message, state, isLastVisible) {
    article.setAttribute('data-message-id', message.id);
    article.setAttribute('data-role', message.role);
    article.setAttribute('data-parent-id', message.parent_id == null ? '' : message.parent_id);
    article.setAttribute('data-stream-state', message.stream_state);
    article.className = 'message message-' + String(message.role) +
      (message.stream_state === 'streaming' ? ' message-streaming' : '');

    var text = article.querySelector('[data-cca-text]');
    if (text && text.getAttribute('data-text-value') !== message.text) {
      // Keep exactly one base text node, then re-append optional unsupported content.
      removeUnsupportedNodes(article, text);
      text.textContent = message.text;
      text.setAttribute('data-text-value', message.text);
    }

    var attachments = article.querySelector('.message-attachments');
    if (attachments && attachments.getAttribute('data-attachment-signature') !== attachmentSignature(message.attachments)) {
      rebuildAttachments(attachments, message.attachments);
    }
    renderUnsupported(article, text, message, state, isLastVisible);
  }

  function renderConversation(state) {
    var conversation = state.conversation || {};
    dom.app.setAttribute('data-cca-conversation', '');
    dom.app.setAttribute('data-conversation-id', String(conversation.key == null ? '' : conversation.key));
    dom.app.setAttribute('data-conversation-stable', conversation.stable ? 'true' : 'false');
    dom.app.setAttribute('data-conversation-title', conversation.title == null ? '' : String(conversation.title));

    var visible = (state.messages || []).filter(function (message) {
      return !message.hidden;
    });
    var desired = new Set(visible.map(function (message) {
      return message.id;
    }));
    renderedMessages.forEach(function (node, messageId) {
      if (!desired.has(messageId)) {
        if (node.parentNode) {
          node.parentNode.removeChild(node);
        }
        renderedMessages.delete(messageId);
      }
    });

    var cursor = dom.app.firstElementChild;
    var lastId = visible.length ? visible[visible.length - 1].id : null;
    visible.forEach(function (message) {
      var node = renderedMessages.get(message.id);
      if (!node) {
        node = createMessageNode(message);
        renderedMessages.set(message.id, node);
      }
      updateMessageNode(node, message, state, message.id === lastId);
      if (cursor === node) {
        cursor = node.nextElementSibling;
      } else {
        dom.app.insertBefore(node, cursor);
      }
    });
    dom.emptyHint.hidden = visible.length !== 0;
  }

  function appendStatusRow(list, label, value) {
    var term = document.createElement('dt');
    term.textContent = label;
    var detail = document.createElement('dd');
    detail.textContent = String(value);
    list.append(term, detail);
  }

  function renderStatus(state) {
    var conversation = state.conversation || {};
    dom.status.textContent = '';
    appendStatusRow(dom.status, 'tab', TAB);
    appendStatusRow(dom.status, 'revision', state.revision);
    appendStatusRow(dom.status, 'conversation key', conversation.key == null ? '' : conversation.key);
    appendStatusRow(dom.status, 'stable id', conversation.stable ? 'yes' : 'no (temporary)');
    appendStatusRow(dom.status, 'title', conversation.title == null ? '(untitled)' : conversation.title);
    appendStatusRow(
      dom.status,
      'aliases',
      Array.isArray(conversation.aliases) && conversation.aliases.length ? conversation.aliases.join(', ') : '(none)'
    );
    appendStatusRow(dom.status, 'messages', state.message_count);
    appendStatusRow(dom.status, 'visible / hidden', state.visible_count + ' / ' + state.hidden_count);
    appendStatusRow(dom.status, 'streaming', state.streaming_count);
    appendStatusRow(dom.status, 'unsupported markup', state.unsupported_markup ? 'enabled' : 'disabled');
  }

  function syncUrl(state) {
    var conversation = state.conversation || {};
    var route = conversation.route;
    if (typeof route !== 'string' || !ROUTE_PATTERN.test(route)) {
      return;
    }
    var url = new URL(window.location.href);
    url.pathname = route;
    url.searchParams.delete('conversation');
    url.searchParams.set('tab', TAB);
    var desired = url.pathname + '?' + url.searchParams.toString();
    var current = window.location.pathname + window.location.search;
    if (desired !== current) {
      window.history.replaceState({ ccaSyntheticHarness: true, tab: TAB }, '', desired);
    }
    if (document.title !== 'Synthetic Chat \u2014 ' + String(conversation.title || conversation.key || 'fixture')) {
      document.title = 'Synthetic Chat \u2014 ' + String(conversation.title || conversation.key || 'fixture');
    }
  }

  function applyState(state) {
    currentState = state;
    lastRevision = state.revision;
    renderConversation(state);
    renderStatus(state);
    syncUrl(state);
  }

  // ----------------------------------------------------------------- polling
  async function pollOnce() {
    if (pollInFlight) {
      return;
    }
    pollInFlight = true;
    try {
      var suffix = lastRevision === null ? '' : '&since=' + encodeURIComponent(String(lastRevision));
      var state = await apiGet('/state?tab=' + encodeTab() + suffix);
      setConnection('connected \u2014 polling /state every ' + POLL_INTERVAL_MS + ' ms', 'ok');
      if (state.unchanged) {
        return;
      }
      applyState(state);
    } catch (error) {
      setConnection('harness unreachable (' + error.message + ')', 'error');
    } finally {
      pollInFlight = false;
    }
  }

  function schedulePoll() {
    window.clearTimeout(pollTimer);
    pollTimer = window.setTimeout(function () {
      pollOnce().then(schedulePoll, schedulePoll);
    }, POLL_INTERVAL_MS);
  }

  // ------------------------------------------------------- fixture asset list
  async function loadFixtureAssets() {
    try {
      var manifest = await apiGet('/assets');
      if (manifest && Array.isArray(manifest.page_assets) && manifest.page_assets.length) {
        fixtureAssets = manifest.page_assets;
      }
    } catch (error) {
      logLine('fixture manifest unavailable (' + error.message + '); using built-in fallback list');
    }
    dom.assetSelect.textContent = '';
    fixtureAssets.forEach(function (asset) {
      var option = document.createElement('option');
      option.value = String(asset.key);
      option.textContent = String(asset.filename) + ' (' + String(asset.size) + ' B, ' + String(asset.mime) + ')';
      dom.assetSelect.append(option);
    });
    logLine('loaded ' + fixtureAssets.length + ' synthetic fixture asset reference(s)');
  }

  // ------------------------------------------------------ conversation select
  async function selectRequestedConversation() {
    if (!requestedConversation) {
      return;
    }
    try {
      var state = await apiGet('/control/state?tab=' + encodeTab());
      if (state.conversation && state.conversation.key !== requestedConversation) {
        await command('set_conversation', {
          id: requestedConversation,
          stable: !requestedConversation.startsWith('tmp-'),
          title: null
        });
        logLine('selected conversation from URL: ' + requestedConversation);
      }
    } catch (error) {
      logLine('could not select conversation from URL (' + error.message + ')');
    }
  }

  // --------------------------------------------------------------- controls
  function wireControls() {
    document.getElementById('btn-reset').addEventListener('click', function () {
      void runAction('reset', 'reset', {});
    });
    document.getElementById('btn-refresh').addEventListener('click', function () {
      window.location.reload();
    });
    document.getElementById('btn-new-conversation').addEventListener('click', function () {
      void runAction('new conversation', 'new_conversation', { title: 'Synthetic conversation (new)' });
    });
    document.getElementById('btn-temp-conversation').addEventListener('click', function () {
      var typed = dom.inputConversationId.value.trim();
      var temporaryId = typed.startsWith('tmp-') ? typed : 'tmp-synthetic-' + String(++tempCounter);
      dom.inputConversationId.value = temporaryId;
      void runAction('temporary conversation', 'set_conversation', {
        id: temporaryId,
        stable: false,
        title: 'Synthetic provisional conversation'
      });
    });
    document.getElementById('btn-promote').addEventListener('click', function () {
      var typed = dom.inputConversationId.value.trim();
      var stableId = !typed || typed.startsWith('conv-') ? typed || 'conv-synthetic-' + String(++stableCounter) : typed;
      var title = dom.inputConversationTitle.value.trim() || 'Synthetic promoted conversation';
      dom.inputConversationId.value = stableId;
      void runAction('promote conversation', 'set_conversation', { id: stableId, stable: true, title: title });
    });
    document.getElementById('btn-append-user').addEventListener('click', function () {
      var text = dom.inputText.value;
      var messageId = dom.inputMessageId.value.trim();
      var args = { text: text };
      if (messageId) {
        args.id = messageId;
      }
      void runAction('append user message', 'append_user_message', args);
    });
    document.getElementById('btn-start-assistant').addEventListener('click', function () {
      void runAction('start assistant', 'start_assistant_message', {});
    });
    document.getElementById('btn-update-assistant').addEventListener('click', function () {
      var streaming = lastVisibleMessage(function (message) {
        return message.role === 'assistant' && message.stream_state === 'streaming';
      });
      if (!streaming) {
        logLine('streaming update skipped: no streaming assistant message');
        return;
      }
      var next = (chunkCounters.get(streaming.id) || 0) + 1;
      chunkCounters.set(streaming.id, next);
      var fullText = streaming.text + ' [synthetic chunk ' + next + ']';
      void runAction('streaming update ' + next, 'update_assistant_message', { id: streaming.id, text: fullText });
    });
    document.getElementById('btn-settle-assistant').addEventListener('click', function () {
      void runAction('settle assistant', 'settle_assistant_message', {});
    });
    document.getElementById('btn-edit-user').addEventListener('click', function () {
      var typedId = dom.inputMessageId.value.trim();
      var target = typedId
        ? lastVisibleMessage(function (message) {
            return message.id === typedId;
          })
        : lastVisibleMessage(function (message) {
            return message.role === 'user';
          });
      if (!target) {
        logLine('edit skipped: no user message found');
        return;
      }
      void runAction('edit user message', 'edit_user_message', {
        id: target.id,
        new_text: dom.inputEditText.value
      });
    });
    document.getElementById('btn-regenerate').addEventListener('click', function () {
      var typedId = dom.inputMessageId.value.trim();
      var parent = typedId
        ? lastVisibleMessage(function (message) {
            return message.id === typedId;
          })
        : lastVisibleMessage(function (message) {
            return message.role === 'user';
          });
      if (!parent) {
        logLine('regenerate skipped: no parent message found');
        return;
      }
      void runAction('regenerate assistant', 'regenerate_assistant_message', {
        parent_id: parent.id,
        text: 'Synthetic regenerated assistant reply \u2014 alternate branch.'
      });
    });
    document.getElementById('btn-attach').addEventListener('click', function () {
      var typedId = dom.inputMessageId.value.trim();
      var target = typedId
        ? lastVisibleMessage(function (message) {
            return message.id === typedId;
          })
        : lastVisibleMessage(function () {
            return true;
          });
      if (!target) {
        logLine('attach skipped: no message found');
        return;
      }
      var assetKey = dom.assetSelect.value;
      var asset = fixtureAssets.find(function (item) {
        return item.key === assetKey;
      });
      void runAction('attach fixture reference', 'attach_reference', {
        message_id: target.id,
        asset: asset
          ? { asset_key: asset.key, filename: asset.filename, mime: asset.mime, size: asset.size }
          : assetForCommand(assetKey)
      });
    });
    document.getElementById('btn-hide-older').addEventListener('click', function () {
      var count = Number.parseInt(dom.inputHiddenCount.value, 10);
      if (!Number.isInteger(count) || count < 0) {
        logLine('hide skipped: visible count must be an integer >= 0');
        return;
      }
      void runAction('hide older messages', 'hide_older_messages', { count: count });
    });
    document.getElementById('btn-show-older').addEventListener('click', function () {
      void runAction('show older messages', 'show_older_messages', {});
    });
    document.getElementById('btn-toggle-unsupported').addEventListener('click', function () {
      var enabled = !(currentState && currentState.unsupported_markup === true);
      void runAction('toggle unsupported markup', 'toggle_unsupported_markup', { enabled: enabled });
    });
  }

  // -------------------------------------------------- window.__fakePage (dev)
  var fakePage = {
    tab: TAB,
    reset: function (seed) {
      return command('reset', seed === undefined || seed === null ? {} : { seed: String(seed) });
    },
    navigateToConversation: function (conversationId) {
      if (conversationId === undefined || conversationId === null) {
        return command('new_conversation', {});
      }
      var id = String(conversationId);
      return command('set_conversation', { id: id, stable: !id.startsWith('tmp-'), title: null });
    },
    appendUserMessage: function (content, messageId) {
      var args = { text: String(content) };
      if (messageId !== undefined && messageId !== null) {
        args.id = String(messageId);
      }
      return command('append_user_message', args);
    },
    startAssistantMessage: function (messageId) {
      return command('start_assistant_message', messageId === undefined || messageId === null ? {} : { id: String(messageId) });
    },
    updateAssistantMessage: function (messageId, fullText) {
      return command('update_assistant_message', { id: String(messageId), text: String(fullText) });
    },
    settleAssistantMessage: function (messageId) {
      return command('settle_assistant_message', messageId === undefined || messageId === null ? {} : { id: String(messageId) });
    },
    regenerateAssistantMessage: function (parentId, newId) {
      var args = { parent_id: String(parentId) };
      if (newId !== undefined && newId !== null) {
        args.new_id = String(newId);
      }
      return command('regenerate_assistant_message', args);
    },
    editUserMessage: function (messageId, newContent) {
      return command('edit_user_message', { id: String(messageId), new_text: String(newContent) });
    },
    attachReference: function (messageId, asset) {
      return command('attach_reference', { message_id: String(messageId), asset: assetForCommand(asset) });
    },
    hideOlderMessages: function (count) {
      return command('hide_older_messages', { count: Number(count) });
    },
    showOlderMessages: function () {
      return command('show_older_messages', {});
    },
    toggleUnsupportedMarkup: function (enabled) {
      return command('toggle_unsupported_markup', {
        enabled: enabled === undefined ? true : Boolean(enabled)
      });
    },
    setConversation: function (options) {
      var opts = options || {};
      var args = { id: String(opts.id || ''), stable: Boolean(opts.stable) };
      if (Object.prototype.hasOwnProperty.call(opts, 'title')) {
        args.title = opts.title === null ? null : String(opts.title);
      }
      return command('set_conversation', args);
    },
    setMessageState: function (messageId, streamState) {
      return command('set_message_state', { id: String(messageId), stream_state: String(streamState) });
    },
    newConversation: function (options) {
      var opts = options || {};
      var args = {};
      if (opts.id !== undefined && opts.id !== null) {
        args.id = String(opts.id);
      }
      if (opts.stable !== undefined) {
        args.stable = Boolean(opts.stable);
      }
      if (opts.title !== undefined && opts.title !== null) {
        args.title = String(opts.title);
      }
      return command('new_conversation', args);
    },
    refresh: function () {
      return command('refresh', {});
    },
    getSnapshot: function () {
      return apiGet('/control/state?tab=' + encodeTab());
    }
  };
  window.__fakePage = fakePage;

  // ------------------------------------------------------------------- boot
  function boot() {
    if (dom.banner) {
      dom.banner.textContent = BANNER_TEXT;
    }
    if (!dom.app) {
      return;
    }
    wireControls();
    logLine('synthetic harness page booted for tab "' + TAB + '"');
    loadFixtureAssets()
      .then(selectRequestedConversation)
      .then(function () {
        logLine('window.__fakePage is available on this fake page only');
        schedulePoll();
      });
  }

  boot();
})();
