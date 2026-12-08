# Architecture

ChatGPT Continuous Archive (CCA) is a **browser-first, local-first** archival system. Everything is stored on your own machine under a directory you control, with no cloud backend or external telemetry.

## Data Flow

```mermaid
flowchart LR
    EXT["Chrome / Edge MV3 Extension<br/>(DOM Observer + Optional History Sync)"]
    OUTBOX["Persistent Outbox<br/>(chrome.storage.local)"]
    API["Local Archive Service<br/>(127.0.0.1 HTTP API v1)"]
    RAW["Immutable Raw Events<br/>(events/YYYY/MM/*.json)"]
    SQLITE["SQLite Index<br/>(index/archive.sqlite3)"]
    BLOBS["SHA-256 Blob Store<br/>(blobs/sha256/)"]
    MD["Markdown Views<br/>(views/markdown/)"]
    VIEWER["Local Read-Only Viewer<br/>(/viewer)"]

    EXT --> OUTBOX
    OUTBOX -->|"Bearer Token + Idempotent Batch"| API
    API -->|"fsync + atomic commit"| RAW
    API --> SQLITE
    API --> BLOBS
    SQLITE -->|"async background render"| MD
    SQLITE --> VIEWER
    BLOBS --> VIEWER
```

## Core Components

### 1. Browser Extension (`packages/extension`)
- **Live Capture**: Observes messages rendered in active ChatGPT tabs (`chatgpt.com` / `chat.openai.com`) and records each observed state as an append-only event.
- **Persistent Outbox**: Events are queued locally in `chrome.storage.local` and retried automatically if the local service is offline or restarted. An event is removed from the outbox **only** after the local service confirms durable persistence (`durable_accepted` or `duplicate`).
- **Optional History Sync**: Disabled by default. When explicitly enabled, uses same-origin requests in your signed-in browser session to discover older conversations and fetch full message trees and attachments, with rate-limit backoff (`429` `Retry-After`) and automatic pause on auth errors (`401`/`403`).

### 2. Local Archive Service (`services/archive`)
- **Loopback HTTP API v1**: Binds exclusively to `127.0.0.1` (default port `8765`), enforcing `Host` and `Origin` validation and Bearer-token authentication for all write/status endpoints.
- **Immutable Raw Layer**: Accepted events are written as canonical UTF-8 JSON files under `events/YYYY/MM/<event_id>.json`. Conflicting payloads for an existing `event_id` are rejected without overwriting raw files.
- **SQLite Canonical Index**: Projects events into `index/archive.sqlite3` (WAL mode, `synchronous=FULL`, foreign keys enabled) inside the same durable write path.
- **Content-Addressed Blob Store**: Uploaded attachments are SHA-256 verified and deduplicated under `blobs/sha256/<prefix>/<sha256>`.
- **Deterministic Markdown & Catalog**: Background rendering keeps `views/markdown/<conversation_id>.md` and `views/markdown/_catalog.md` up to date without blocking ingestion.

### 3. Windows Desktop App & Local Viewer (`gui/winui` & `services/archive/src/cca/web`)
- **Windows Desktop Host**: A native WinUI 3 tray application (`CCA-Archive.exe`) that manages the archive service lifecycle, pairing code generation, archive folder selection, and diagnostics.
- **Local Read-Only Viewer (`/viewer`)**: Served directly by the archive service on `http://127.0.0.1:<port>/viewer` with offline `markdown-it` and `Temml` rendering, full-text search, account switching, provenance badges, and attachment previews.

## Archive Directory Layout

```text
<archive-root>/
├── archive_format.json
├── events/YYYY/MM/<event_id>.json
├── sources/snapshots/...
├── blobs/sha256/<ab>/<sha256>
├── index/archive.sqlite3
├── views/markdown/
│   ├── _catalog.md
│   └── <conversation_id>.md
├── accounts/<scope>/...           # Per-account isolated archives (multi-account)
├── reports/verify-<run_id>.json
└── state/
    ├── pairing.json
    ├── client-token.json
    └── server.json
```

## Durability, Provenance & Security

- **Provenance Tracking**: Messages captured from the live page DOM are marked `visible_dom_only` (reflecting only what was visible in the browser), while full-history captures preserve provider timestamps and edit branches. Attachments track reference metadata separately from verified blob bytes (`verified_blob` vs. `referenced_only`).
- **Offline Verification & Recovery**: `cca verify` audits raw events, snapshots, blobs, and SQLite consistency offline. `cca rebuild` can reconstruct the SQLite index from immutable raw event files.
- **Read-Only Toward ChatGPT**: CCA never modifies, edits, or deletes conversations on ChatGPT, and never persists ChatGPT session cookies or credentials.
