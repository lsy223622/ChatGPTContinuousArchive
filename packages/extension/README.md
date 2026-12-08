# CCA Browser Extension (`packages/extension`)

Chrome / Edge Manifest V3 extension for ChatGPT Continuous Archive. Captures visible conversations on `chatgpt.com` in real time, optionally syncs full conversation trees and attachments via same-origin requests, and delivers events reliably through a persistent outbox to the local archive service (`http://127.0.0.1:<port>`).

## Architecture Overview

```text
ChatGPT DOM ──(content.js)──▶ {type:"cca.events"} ──▶ service worker (background.js)
                                                          ├─ persistent outbox (chrome.storage.local)
                                                          └─ Sender ──▶ POST http://127.0.0.1:<port>/v1/events
popup.html / popup.js ◀── cca.status / cca.pair / cca.set_capture / cca.flush
```

- **Live Capture (`content.js` + `adapters/chatgpt_dom.ts`)**: Observes visible messages on `chatgpt.com` with debounced snapshots (600 ms trailing + 2 s max wait), preserving block boundaries, rich blocks (code, quotes, tables), and referenced-only attachments (`completeness: "visible_dom_only"`).
- **Persistent Outbox (`background/outbox.ts` + `background/sender.ts`)**: Stores pending events in `chrome.storage.local`, batches up to 50 events / 512 KiB, retries with persisted exponential backoff, and deletes an entry **only** after `durable_accepted` or `duplicate`.
- **Optional History Sync (`background/history_api.ts` + `page_bridge.ts`)**: Disabled by default. When enabled by the user, enumerates conversations and downloads full message trees and attachments (up to 1 GiB per file via chunked upload sessions for files > 32 MiB), handling `429` `Retry-After` backoff and `401`/`403` auth pause.
- **Popup (`popup/popup.html` + `popup/popup.ts`)**: Compact status dashboard for live capture, history sync controls (Auto/Manual, Full scan, Sync this conversation, Capture full thread), pairing, and privacy-safe diagnostic export.

## Build & Test

Run from the repository root (requires Node.js 22+):

```powershell
npm ci
npm run build                    # tsc + concat -> packages/extension/dist/{dev,prod}
node scripts/test-extension.mjs  # build + node:test unit suite
node scripts/tsc.mjs             # type-check only
```

Built artifacts:

```text
packages/extension/dist/
├── build-summary.json
├── dev/    manifest.json content.js page_bridge.js background.js popup.js popup/popup.html
└── prod/   manifest.json content.js page_bridge.js background.js popup.js popup/popup.html
```

## Module Layout

```text
packages/extension/
├── bundle.config.json                      # content / content_live / background / popup / page_bridge
├── manifest.config.json
├── tsconfig.json
├── src/
│   ├── page_bridge.ts                      # MAIN-world auth header bridge (no retrievable copy)
│   ├── shared/{protocol,ids,time}.ts       # envelope types/validation, ULID, time/bytes
│   ├── adapters/
│   │   ├── asset_meta.ts                   # MIME/filename sanitization
│   │   ├── chatgpt_dom.ts                  # live ChatGPT DOM adapter
│   │   ├── synthetic_dom.ts                # dev fixture adapter (excluded from prod)
│   │   └── registry_common.ts              # adapter selection
│   ├── content/{extractor,observer,index}.ts
│   ├── background/{outbox,sender,status,history_api,service-worker}.ts
│   └── popup/{popup.html,popup.ts}
└── tests/                                  # node:test offline unit suite
```

## Security & Privacy Boundaries

- **Loopback only**: All archive requests are restricted to `http://127.0.0.1[:port]`. No external telemetry or remote servers.
- **Storage isolation**: `chrome.storage.local` is restricted to `TRUSTED_CONTEXTS` so content scripts cannot read the local archive bearer token or config.
- **Sender authorization**: Content scripts may only send `cca.events`, `cca.capture.risk`, `cca.content.config`, `cca.history.auth`, and `cca.inline_images`; admin commands (`cca.pair`, `cca.set_capture`, `cca.flush`, `cca.status`, etc.) are restricted to extension pages.
- **Read-only toward ChatGPT**: The extension never modifies or deletes remote ChatGPT conversations.
