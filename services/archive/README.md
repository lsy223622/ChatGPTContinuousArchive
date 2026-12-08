# CCA Local Archive Service (`services/archive`)

Local-first archival core for ChatGPT Continuous Archive (CCA). Implemented using the Python 3.11+ standard library only (`dependencies = []`), providing a loopback HTTP API (`127.0.0.1`), an immutable raw-event layer, a SQLite canonical index, a SHA-256 content-addressed blob store, deterministic Markdown exports, a built-in read-only web viewer (`/viewer`), and offline `verify`/`rebuild` tooling.

## Quick Start

Windows PowerShell, from the repository root:

```powershell
$env:PYTHONPATH = "$PWD\services\archive\src"
python -m cca init --root .\my-archive
python -m cca serve --root .\my-archive
```

In another terminal:

```powershell
$env:PYTHONPATH = "$PWD\services\archive\src"
python -m cca pair --root .\my-archive --rotate
python -m cca status --root .\my-archive
python -m cca verify --root .\my-archive
python -m cca render --root .\my-archive
```

`cca serve` automatically keeps derived views current: it renders existing conversations on startup in the background and re-renders affected conversations after each accepted event batch or uploaded asset.

## CLI Reference

All commands accept `--json-out PATH` to write machine-readable JSON atomically.

| Command | Purpose | Exit codes |
|---|---|---|
| `cca init --root DIR [--json-out PATH]` | Create archive layout + DB; issue initial pairing code | 0; 1 on error |
| `cca pair --root DIR [--rotate] [--json-out PATH]` | Issue or rotate the one-time pairing code | 0; 1 if pending code exists without `--rotate` |
| `cca serve --root DIR [--port 8765] [--port-file PATH] [--json-out PATH]` | Run the HTTP API and `/viewer` on `127.0.0.1` | 0 on clean shutdown; 1 on error |
| `cca status --root DIR [--json-out PATH]` | Show counts, asset states, and recent error codes | 0 |
| `cca verify --root DIR [--json-out PATH]` | Offline integrity audit of raw events, snapshots, blobs, and SQLite | 0 OK; 2 corruption/problems; 1 unusable |
| `cca render --root DIR [--mode readable\|history] [--conversation ID] [--json-out PATH]` | Render readable Markdown (default) or full history Markdown | 0; 1 unknown conversation |
| `cca reorder --root DIR [--json-out PATH]` | Re-derive `message_nodes.sequence` from stored snapshots | 0; 1 error |
| `cca rebuild --root DIR [--output-db PATH] [--apply] [--force] [--json-out PATH]` | Rebuild SQLite index from immutable raw event files | 0 OK; 2 unreadable/mismatch; 1 error |
| `cca asset-ingest --root DIR --asset-ref ID --file PATH [--json-out PATH]` | Ingest a local file for an existing `asset_ref` (SHA-256 verified) | 0; 1 error |
| `cca assets list --root DIR [--status STATUS] [--limit N] [--json-out PATH]` | List local asset metadata | 0 |

> **Recovery note**: Always stop `cca serve` before running `cca rebuild --apply`.

## HTTP API v1 (`127.0.0.1` only)

Every request must pass `Host: 127.0.0.1:<actual port>`. An `Origin` header, if present on `/v1/*`, must be `chrome-extension://<32-char id>`. All `/v1/*` routes except `/v1/health` and `/v1/pair` require `Authorization: Bearer <token>`.

| Route | Auth | Description |
|---|---|---|
| `GET /v1/health` | none | `{status:"ok", service_version, schema_version, archive_format_version, paired_clients, server_time}` |
| `POST /v1/pair` | code | Exchange `{pairing_code, client_name?, account_scope?}` for a Bearer token (5 failures in 60 s -> `429`) |
| `POST /v1/events` | bearer | Batch `{schema_version:1, extension_version?, events:[<=100]}` -> per-event `durable_accepted \| duplicate \| invalid \| retryable_error` |
| `POST /v1/assets?asset_ref_id=ID` | bearer | Single-shot asset upload (<= 64 MiB) with optional `X-CCA-Expected-SHA256` |
| `POST /v1/assets/sessions` | bearer | Start chunked upload session (<= 1 GiB total, 32 MiB chunks) |
| `POST /v1/assets/sessions/<id>/chunks?index=N` | bearer | Upload chunk `N` (`application/octet-stream`) |
| `POST /v1/assets/sessions/<id>/complete` | bearer | Finalize chunked upload and verify SHA-256 |
| `DELETE /v1/assets/sessions/<id>` | bearer | Abandon upload session and clean up temporary chunks |
| `GET /v1/status` | bearer | Scope-filtered archive counts |
| `POST /v1/catalog` | bearer | Publish provider conversation catalog metadata |
| `OPTIONS /v1/*` | — | CORS preflight for `chrome-extension://` origins |

### Local Read-Only Viewer (`/viewer`)

| Route | Description |
|---|---|
| `GET /viewer` | HTML shell |
| `GET /viewer/app.css`, `GET /viewer/app.js`, `GET /viewer/favicon.svg` | Static viewer assets |
| `GET /viewer/api/accounts` | Account list (`id`, `label`, `conversations`, `last_active_at`, `default`) |
| `GET /viewer/api/accounts/<acct>/conversations?q=&limit=&offset=` | Paginated conversation list and search |
| `GET /viewer/api/accounts/<acct>/conversations/<conv>` | Full conversation detail, provenance, messages, and assets |
| `GET /viewer/api/accounts/<acct>/assets/<asset_ref_id>` | Stream verified blob bytes (inline for safe images/text, `attachment` otherwise) |

## Archive Layout

```text
archive-root/
├── archive_format.json
├── incoming/
├── events/YYYY/MM/<event_id>.json
├── sources/snapshots/<source>/<scope_id>/<conversation_id>/<snapshot_id>.json
├── blobs/sha256/<ab>/<sha256>
├── index/archive.sqlite3
├── views/markdown/<scope_id>/<conversation_id>.md
├── views/markdown-history/<scope_id>/<conversation_id>.md
├── reports/verify-<run_id>.json
└── state/
    ├── pairing.json
    ├── client-token.json
    ├── server.json
    └── asset-bindings.json
```

## Tests

```powershell
python services/archive/run_tests.py
```
