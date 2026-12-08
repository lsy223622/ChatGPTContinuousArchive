<div align="center">

# ChatGPT Continuous Archive

**Continuously and locally archive your ChatGPT conversations to your own computer.**

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2011%20x64-0078D4.svg)](docs/usage.md)
[![Extension: Chrome / Edge MV3](https://img.shields.io/badge/Extension-Manifest%20V3-1f6f4a.svg)](packages/extension/README.md)
[![Local-First](https://img.shields.io/badge/Privacy-100%25%20Local--First-black.svg)](docs/architecture.md)

[简体中文](README.md) · [English](README.en.md)

</div>

---

![Local Archive Viewer](docs/screenshots/local-viewer.png)

<p align="center">
  <img src="docs/screenshots/windows-desktop.png" alt="Windows Desktop Archive Server" width="60%" />
  &nbsp;&nbsp;
  <img src="docs/screenshots/chrome-extension.png" alt="Chrome Extension Popup" width="32%" />
</p>

## Why CCA

ChatGPT makes it easy to have hundreds of technical discussions, debugging sessions, and design notes—until you need to search across old threads offline or worry about losing access to your history. Official ZIP exports are manual, one-off snapshots that quickly fall behind.

**ChatGPT Continuous Archive (CCA)** runs quietly alongside your browser and saves conversations to your local disk as you use ChatGPT—giving you both human-readable Markdown files and a searchable local web viewer backed by immutable raw JSON events and SQLite.

## How It Works

```mermaid
flowchart LR
    A["Chrome / Edge Extension<br/>(Live Capture + Optional History Sync)"] -->|"Persistent Outbox"| B["Local Archive Service<br/>(127.0.0.1 HTTP API)"]
    B -->|"fsync + atomic commit"| C["Raw JSON Events + SQLite Index + SHA-256 Blobs"]
    C --> D["Markdown Exports<br/>(views/markdown/)"]
    C --> E["Local Read-Only Viewer<br/>(/viewer)"]
```

- **Crash-Safe Delivery Queue**: The extension persists observed events in `chrome.storage.local` first and removes them only after the local service confirms both raw-file `fsync` and SQLite commit.
- **Immutable Raw + Rebuildable Index**: Raw events are stored as append-only JSON files. The SQLite index and Markdown exports can be verified or rebuilt offline anytime (`cca verify` / `cca rebuild`).
- **Built-In Local Viewer**: Open `http://127.0.0.1:8765/viewer` to switch accounts, search across titles and message bodies, and read rendered Markdown, code blocks, math, and attachments.
- **Optional History Sync**: Off by default. When enabled, uses your active browser session to pull older full conversation trees and attachments, with automatic rate-limit backoff (`429`) and auth pause (`401`/`403`).
- **Multi-Account Isolation**: Conversations from separate accounts are automatically routed into isolated archive subdirectories.

## Quick Start

### 1. Start the Local Service

- **Windows Desktop App (recommended)**: Run `dist/winui/CCA-Archive/CCA-Archive.exe` (keep the adjacent `service/` folder beside it). Closing the window minimizes it to the system tray.
- **Python CLI (3.11+)**:
  ```powershell
  $env:PYTHONPATH = "$PWD\services\archive\src"
  python -m cca init --root .\my-archive
  python -m cca serve --root .\my-archive
  ```

### 2. Build & Load the Extension

Requires Node.js 22+:

```powershell
npm ci
npm run build
```

Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select `packages/extension/dist/prod`.

### 3. Pair & Start Capturing

1. In the desktop app, click **生成配对码** (or run `python -m cca pair --root .\my-archive --rotate` in the CLI).
2. Open the extension popup → **Settings**, enter `http://127.0.0.1:8765` and the one-time pairing code, and click **Pair local archive**.
3. Toggle **Live capture** on. Visible ChatGPT conversations will now be archived automatically.

### 4. Browse Your Archive

Click **打开查看器** in the desktop app or visit `http://127.0.0.1:8765/viewer`. Exported Markdown files and the index catalog live in `<archive-root>/views/markdown/_catalog.md`.

## Privacy & Local-First Guarantees

- **Loopback Only**: The service binds strictly to `127.0.0.1` with `Host` and `Origin` checks. Zero telemetry, zero external servers.
- **No Stored Credentials**: CCA never persists ChatGPT cookies or passwords. Extension-to-service auth uses a local Bearer token exchanged via a one-time pairing code.
- **Read-Only Toward ChatGPT**: CCA never modifies, edits, or deletes anything in your ChatGPT account.

## Repository Structure

```text
├── packages/extension/   # Chrome / Edge MV3 extension (live capture & optional history sync)
├── services/archive/     # Python local archive service, SQLite index, Markdown & /viewer
├── gui/winui/            # Windows 11 native tray desktop app (WinUI 3 + host IPC)
├── scripts/              # Build and test scripts
├── tests/                # Integration, E2E, and synthetic test harness/fixtures
└── docs/                 # Architecture and usage documentation
```

## Documentation & License

- [Architecture & Storage Design](docs/architecture.md)
- [Usage, Troubleshooting & Build Guide](docs/usage.md)
- [Archive Service CLI & HTTP API Reference](services/archive/README.md)
- [Third-Party Attributions](THIRD_PARTY_NOTES.md) · [GPL-3.0 License](LICENSE)
