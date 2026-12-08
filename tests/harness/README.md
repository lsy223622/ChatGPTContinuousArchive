# `tests/harness/` — synthetic chat page + control API (M1, fixture-only)

**Evidence label: `fixture_passed` only.**

This harness is a purely synthetic "Synthetic Chat" page plus a deterministic
control API on loopback. It exists so the MV3 extension and the local archive
service can be developed and regression-tested **offline, without a real
account, without a browser profile, without any real conversation data**. It is
**not** a reproduction of any provider's private implementation.

> **It does not prove real ChatGPT compatibility.** Passing harness tests means
> page/model/control/DOM-contract/fixture behavior works on synthetic fixtures.
> Real DOM, real network behavior, real attachments, official-export parsing and
> platform permission/terms questions are all `untested` in M1.

What it is **not**:

- not the archive service (`services/archive`); it has no pairing/token auth and
  must never be exposed beyond loopback;
- not a data source for the extension — the extension observes the page's DOM
  through the dev/test adapter; it must never call the harness control API and
  must never fetch `/assets/*`;
- not a browser test: this sandbox has no browser automation. The harness is
  designed so its logic is fully testable over HTTP without a browser.

## 1. Files

```text
tests/harness/
├── __init__.py / __main__.py    # python -m harness entry point
├── harness.py                   # bootstrap shim for PYTHONPATH=tests/harness
├── server.py                    # loopback HTTP server, static whitelist, control API, CLI
├── model.py                     # per-tab conversation model + command state machine
├── scenarios.py                 # deterministic scenario metadata (GET /scenario/<name>)
├── assets.py                    # whitelisted reader for generated fixture bytes
├── web/
│   ├── index.html               # strict CSP, DOM contract root, control panel
│   ├── app.js                   # polling renderer + window.__fakePage (safe DOM APIs only)
│   ├── app.css
│   ├── chatgpt_style.html       # M2 ChatGPT-style live fixture (synthetic contract only)
│   └── chatgpt_style.js         # window.__chatgptFixture controls, session-only state
├── run_tests.py                 # stdlib unittest suite (48 tests)
└── README.md
```

Related fixtures: `tests/fixtures/` (attachment generator + event fixtures). The
harness serves those attachment bytes at `/assets/*` **for manual inspection
only**.

## 2. Requirements

- Python 3.11+ (verified on Python 3.11.7, Windows).
- Standard library only (`http.server`, `json`, `pathlib`, `threading`, `unittest`).
- Loopback only. No dependencies, no network access, no telemetry.

Generate the synthetic fixture bytes once (already committed, but this is how to
verify or regenerate them):

```powershell
python tests/fixtures/generate.py
python tests/fixtures/generate.py --check   # verify committed files + hashes
```

## 3. Start the harness

Canonical (run from the `tests` directory so the `harness` package is importable):

```powershell
cd tests
python -m harness
# -> http://127.0.0.1:8098/?tab=tab-default
```

From the repository root (also what the automated checks use):

```powershell
$env:PYTHONPATH = "tests"
python -m harness --port 8098
```

Literal `PYTHONPATH=tests/harness` also works via the small bootstrap shim:

```powershell
$env:PYTHONPATH = "tests/harness"
python -m harness --port 0 --port-file .tmp/harness-port --quiet
Get-Content .tmp/harness-port    # actual ephemeral port, e.g. 51234
```

CLI options:

| option | meaning |
| --- | --- |
| `--port N` | port on `127.0.0.1` (default `8098`; `0` = ephemeral) |
| `--port-file PATH` | write the **actual** bound port atomically (temp file + `os.replace`); removed on clean shutdown |
| `--root PATH` | repository root used to locate `tests/fixtures` |
| `--fixtures PATH` | fixtures directory containing `attachments/manifest.json` (overrides `--root`) |
| `--web-dir PATH` | alternate static page directory (default `tests/harness/web`) |
| `--quiet` | suppress startup summary lines |
| `--verbose` | log every HTTP request to stderr |

Stop with `Ctrl+C` in the foreground, or `Stop-Process -Id <pid>`. Do not leave
harness or archive servers running after a demo/test session.

## 4. Manual demo (Windows Chrome/Edge)

What the extension should show is listed per step; the harness only provides the
page and the deterministic trigger commands. Start the archive service and load
the **dev** build of the extension first (see `packages/extension/README.md` —
the dev manifest allows `http://127.0.0.1/*`; the production manifest must not).

1. **Start the harness**: `cd tests; python -m harness` — open
   `http://127.0.0.1:8098/?tab=tab-default`.
   - Expect: yellow banner **"SYNTHETIC HARNESS — not a real ChatGPT page; no
     real data"**, a seeded synthetic conversation (2 messages), a status panel
     (`revision 0`, conversation `conv-synthetic-1`, stable id, 2 visible), and
     a control panel. URL becomes `/c/conv-synthetic-1?tab=tab-default`.
   - Extension should show: capture enabled/connected, and one conversation
     `conv-synthetic-1` with 2 logical messages (`user`, `assistant`,
     `parent` edge assistant→user), completeness `visible_dom_only`.
2. **Append + stream**: set message text, click “Append user message”, then
   “Start streaming assistant”, click “Streaming update” **5 times**, then
   “Settle assistant”.
   - Page should show the assistant bubble changing text on each click and a
     dashed border while `data-stream-state="streaming"`, then solid.
   - Extension/archive should show: 1 logical user node + 1 logical assistant
     node with **≥ 5 full-text versions**, final text exactly the last version,
     no duplicate logical messages, and no reordering-corruption.
3. **Edit + regenerate**: edit the user text, then “Regenerate assistant reply”.
   - Extension/archive should show both assistant replies under the **same
     parent user message** (branch preserved), plus the edited user text as a
     new full-text version. Nothing is overwritten.
4. **Temporary → stable id**: click “Use temporary id” (URL becomes
   `/c/tmp-synthetic-1`), append a message, then click “Promote to stable id”.
   - Extension/archive should show `stable: false` → `stable: true`, the old
     `tmp-…` key recorded under `aliases`, and **no duplicate conversation** and
     **no merge** with an unrelated conversation.
5. **Attachment reference only**: open the fixture select (synthetic
   attachment names), click “Attach reference to message”.
   - The page shows an attachment chip. Extension/archive should register
     `asset_referenced` with status `referenced_only`; verified blob count must
     stay **0**. A reference is never proof a file was archived.
6. **Hide older messages**: set visible count to `1` and click “Hide older
   messages”. The DOM removes earlier messages; the model keeps them with
   `hidden: true` (status panel shows hidden count).
   - Extension should report disappeared refs, not deletion/removal of local
     data.
7. **Unsupported markup**: click “Toggle unsupported markup”. The last message
   gains an inline literal `<script>…</script>`-looking span, an unknown
   `<cca-unknown-rich-text>` element and an attachment-like element with unknown
   fields (all rendered with `textContent`).
   - Extension/archive should preserve the raw text/fields, report
     compatibility warnings/unsupported, and **execute nothing, fetch nothing**.
8. **New conversation / two tabs**: click “New conversation”, or open a second
   tab at `?tab=tab-b`. Append the **same text** in both tabs.
   - Extension/archive should show two separate conversations with distinct
     keys; identical text must never merge conversations.
9. **Reload/refresh**: click “Reload page” (or press F5).
   - Page state is re-read; settled messages must not duplicate after
     re-observation. The URL path `/c/<key>` reloads the page (SPA route).
10. **Reset**: click “Reset tab”, or `POST /control/reset` to clear all tabs.
    Reset restores the two seeded synthetic messages at `revision 0`.

Screenshots/logs of real data are out of scope; everything here is synthetic.

## 5. HTTP API reference

All JSON responses include `"ok": true/false`. Errors are
`{"ok": false, "error": {"code": "...", "message": "..."}}` with a 4xx/5xx
status. Control bodies are capped at 1 MiB.

| route | purpose |
| --- | --- |
| `GET /` | fake chat page (strict CSP) |
| `GET /app.js`, `GET /app.css` | page assets |
| `GET /chatgpt-style`, `GET /chatgpt-style/c/<id>` | **M2 synthetic ChatGPT-style DOM fixture**; default legacy message model; `?mode=modern` renders the M2.4 modern turn model (`data-turn-key`/user bubble/assistant selection+DIL/hidden old main). Controlled by `window.__chatgptFixture`. Synthetic contract, not real ChatGPT markup. |
| `GET /c/<conversation>` | SPA route that re-serves the page (reload-safe) |
| `GET /health` | JSON status: service, version, port, tabs, commands, scenarios, assets |
| `GET /state?tab=<id>&since=<rev>` | full conversation model; `since` equal to current revision returns `{unchanged:true}` |
| `GET /control/state?tab=<id>` | same model, test-friendly (no `since` short-circuit) |
| `POST /control/command` | `{tab, command, args}` → `{ok, command, revision, ...}` |
| `POST /control/reset` | reset all tabs, or one tab with `{tab}` |
| `POST /control/state` | informational page report; not persisted |
| `GET /scenarios` | compact scenario list |
| `GET /scenario/<name>` | deterministic scenario metadata (command script only) |
| `GET /assets` | fixture manifest + page reference list |
| `GET /assets/<path>` | generated synthetic fixture bytes, whitelist-only, SHA-256 verified before serving |

`tab` defaults to `tab-default`. Tab ids match
`^[A-Za-z0-9._:-]{1,64}$`. Unknown tabs are created lazily from the seeded
default conversation. State fields: `tab`, `revision`, `synthetic`,
`conversation{key,stable,title,aliases,route}`, `messages[]`,
`message_count`, `visible_count`, `hidden_count`, `streaming_count`,
`unsupported_markup`, `unsupported_details`. Each message:
`id`, `role`, `text` (full current text), `stream_state` (`streaming`|`complete`),
`parent_id`, `attachments[]{asset_key,filename,mime,size}`, `hidden`, `seq`, `rev`.

### 5.1 PowerShell examples

```powershell
$base = "http://127.0.0.1:8098"

Invoke-RestMethod "$base/health" | Format-List status,service,port,tabs

$body = @{
  tab = "tab-demo"
  command = "append_user_message"
  args = @{ text = "Synthetic question from PowerShell." }
} | ConvertTo-Json -Depth 5

Invoke-RestMethod "$base/control/command" -Method Post -Body $body -ContentType "application/json"

Invoke-RestMethod "$base/control/state?tab=tab-demo" |
  Select-Object revision,message_count,visible_count
```

### 5.2 curl examples

```bash
curl -s http://127.0.0.1:8098/health
curl -s -X POST http://127.0.0.1:8098/control/command \
  -H "Content-Type: application/json" \
  -d '{"tab":"tab-demo","command":"append_user_message","args":{"text":"Synthetic question."}}'
curl -s "http://127.0.0.1:8098/control/state?tab=tab-demo"
curl -s -X POST http://127.0.0.1:8098/control/reset \
  -H "Content-Type: application/json" -d '{}'
```

### 5.3 Scenario replay (no browser)

```powershell
$scenario = Invoke-RestMethod "http://127.0.0.1:8098/scenario/live-stream"
foreach ($step in $scenario.commands) {
  $payload = @{ tab = $step.tab; command = $step.command; args = $step.args } | ConvertTo-Json -Depth 8
  Invoke-RestMethod "http://127.0.0.1:8098/control/command" -Method Post -Body $payload -ContentType "application/json" | Out-Null
}
Invoke-RestMethod "http://127.0.0.1:8098/control/state?tab=tab-live-stream" |
  Select-Object revision,streaming_count
```

## 6. Control commands

| command | args | notes |
| --- | --- | --- |
| `reset` | `title?`, `seed?` | restore deterministic default conversation (`revision 0`) |
| `append_user_message` | `text`, `id?`, `parent_id?` | parent defaults to last message |
| `start_assistant_message` | `id?`, `parent_id?`, `text?` | starts `streaming`; parent defaults to last user message |
| `update_assistant_message` | `id`, `text` | full current text each time (never deltas); `409 not_streaming` when complete |
| `settle_assistant_message` | `id?` | defaults to the latest streaming assistant |
| `regenerate_assistant_message` | `parent_id`, `new_id?`, `text?` | creates a second assistant child under the same parent |
| `edit_user_message` | `id`, `new_text` | replaces full text, keeps id/role; user role only |
| `attach_reference` | `message_id`, `asset` or `asset_key` | `asset={asset_key,filename,mime,size}`; `asset_key` must exist in the fixture manifest |
| `hide_older_messages` | `count` | last `count` messages visible; earlier kept with `hidden:true` |
| `show_older_messages` | — | make all messages visible again |
| `toggle_unsupported_markup` | `enabled` (bool) | safe literal markup text + unknown element/extra fields |
| `set_conversation` | `id`, `stable`, `title?` | temp id must start `tmp-`; promotion (`tmp-…`→stable) keeps messages and records the old key in `aliases`; other id changes are navigation and clear messages |
| `new_conversation` | `id?`, `stable?`, `title?` | new empty conversation (`conv-synthetic-N` auto id) |
| `set_message_state` | `id`, `stream_state` | `streaming` or `complete` |
| `refresh` | — | server state unchanged (`revision` not bumped); browser reload is a page action |

Common error codes: `unknown_command`, `invalid_argument`, `invalid_command`,
`invalid_json`, `unknown_message`, `not_streaming`, `not_assistant_message`,
`not_user_message`, `invalid_stream_state`, `invalid_conversation_id`,
`invalid_temporary_id`, `invalid_message_id`, `duplicate_message_id`,
`invalid_attachment`, `unknown_asset_reference`, `no_streaming_message`,
`host_rejected`, `origin_rejected`, `payload_too_large`, `length_required`,
`unknown_scenario`, `not_found`, `method_not_allowed`.

## 7. Scenario scripts

`GET /scenario/<name>` returns `{name, synthetic, evidence_label, description,
commands[{tab,command,args}], expected, notes}`; the harness **does not execute**
scenarios — replay the commands through `/control/command`.

| name | what it drives | key `expected` fields |
| --- | --- | --- |
| `live-stream` | 5 full-text assistant updates, then settle | `state_revision: 8`, `assistant_versions_min: 5`, `final_text` |
| `daemon-outage` | 3 synthetic page observations while the archive daemon is down | `state_revision: 9`, outbox must not ACK early |
| `provisional-id` | `tmp-` conversation → stable id | `aliases`, `messages_preserved: 2` |
| `edit-regenerate` | edit user text + regenerate assistant | two assistant children under one parent |
| `asset-ref-only` | attach fixture reference, no bytes | archive `referenced_only`, `verified=0` |
| `unknown-markup` | unexpected markup-looking text + unknown elements | safe `textContent` rendering, raw preserved |
| `two-tabs` | two tabs, distinct conversations, identical text | two conversation keys (tab-a/tab-b), no text merge |
| `refresh` | settled conversation re-read after reload | `revision: 4`, refresh does not bump revision |

## 8. DOM contract implemented by the page

```html
<div id="app" data-cca-conversation
     data-conversation-id="conv-synthetic-1"
     data-conversation-stable="true"
     data-conversation-title="Synthetic conversation 1">
  <article data-testid="message" data-cca-message
           data-message-id="synthetic-m1" data-role="user"
           data-parent-id="" data-stream-state="complete">
    <div data-cca-text>visible text</div>
    <span data-cca-attachment data-asset-id="hello-text"
          data-filename="hello.txt" data-mime="text/plain"
          data-size="122">hello.txt</span>
  </article>
</div>
```

- Message order is deterministic creation order (`seq`). Hidden messages are
  **removed from the DOM** but kept in the API model with `hidden: true`.
- `data-parent-id` is `""` for roots (never omitted).
- The page updates its URL to `/c/<conversation-key>` via the History API so the
  content script observes a realistic route in `provenance.page_path`.
- `window.__fakePage` (fake page only) implements the docs/09 controller plus
  `setConversation`, `setMessageState`, `setConversation`, `newConversation`,
  `showOlderMessages`, `refresh` and `getSnapshot()`; every method returns the
  HTTP command promise.

## 9. Security properties (why this is safe to run locally)

- Binds **127.0.0.1 only**; non-loopback `Host` → `403 host_rejected`
  (DNS-rebinding defense). A browser `Origin`, when present, must be the exact
  harness origin on `127.0.0.1` (or `localhost`); otherwise `403
  origin_rejected`. Non-browser clients that omit `Origin` are allowed.
- No CORS headers are emitted (no cross-origin reads).
- Control bodies capped at 1 MiB; deterministic JSON errors without stack traces.
- Static serving uses an explicit whitelist (`/`, `/app.js`, `/app.css`, `/c/<one
  segment>`, `/chatgpt-style`, `/chatgpt-style/c/<id>`, `/chatgpt-style.js`,
  `/assets/<manifest path>`); no directory browsing, no path traversal. Fixture
  bytes are checked against the generated manifest size + SHA-256 before serving,
  and served with `Content-Security-Policy: default-src 'none'` when they are HTML.
- Page has a strict CSP meta **and** response header:
  `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'`.
  No inline scripts/handlers/styles, no third-party scripts, no telemetry.
- All model-controlled strings are written with `textContent` / `setAttribute`.
  `run_tests.py` fails if `innerHTML`/`outerHTML`/`insertAdjacentHTML`/
  `document.write`/`eval(`/`new Function` appear in `app.js`.
- The control API intentionally has **no auth**: it is a loopback-only synthetic
  development fixture, not the archive service. Never bind it to a public
  interface, never put real data in it.
- `POST /control/state` page reports are informational only; the harness model
  is always server-side.

## 10. Tests

```powershell
python tests/harness/run_tests.py        # 48 tests, starts the server in-process on port 0
python -m compileall tests/harness tests/fixtures
python tests/fixtures/generate.py --check
```

The suite covers: health; default state; append + 5 streaming full-text updates +
settle; edit; regenerate branch; temporary→stable alias; two-tab isolation;
hidden-message model retention; unsupported-markup state; attachments;
reset (command + endpoint); scenario metadata + full scenario replay; Host/Origin
rejection; 404/405/411/413 behavior; static/SPA serving; asset bytes vs manifest
SHA-256; asset path traversal; DOM contract + CSP + no-unsafe-sink source checks;
fixture-generator determinism; concurrent command serialization; and the real
`python -m harness --port 0 --port-file` CLI under both documented `PYTHONPATH`
forms.

## 11. Known limitations / untested

- No browser automation in this environment: the page's runtime rendering is
  covered by source-level contract tests + HTTP model tests, not by a real DOM
  execution. Browser/E2E verification is `untested` in M1 unless
  `tests/e2e`/Playwright becomes available.
- No real ChatGPT page, DOM, network API, account, cookie/token or attachment is
  ever used; real-provider compatibility is `untested`.
- The harness does not assert extension/archive behavior itself — it produces
  deterministic page state and scenario metadata for those test suites.
- Hidden-message/virtualized-list behavior is simulated only by server-side
  `hidden` flags, not by a real virtualized scroller.
- No encryption, no persistence, no multi-user support: state is in-memory and
  resets when the process exits.
- Windows-first; the server is stdlib-only and should run on other platforms,
  but only Windows/Python 3.11.7 was verified.
