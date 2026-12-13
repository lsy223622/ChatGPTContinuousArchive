# Usage & Setup Guide

[中文安装指南](installation.md)

## Prerequisites

- **Windows 11 (x64)** for the desktop tray app (requires [Windows App Runtime 2.6.5+](https://learn.microsoft.com/windows/apps/windows-app-sdk/downloads) and [Visual C++ x64 Redistributable](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist)), **or** **Python 3.11+** to run the archive service CLI directly.
- **Node.js 22+** only when building the browser extension from source.
- **Chrome or Edge** (Manifest V3).

---

## Quick Start

### 1. Start the Local Archive Service

**Option A — Windows Desktop App (recommended)**  
Extract the Windows x64 release ZIP and run `CCA-Archive.exe` (keep the adjacent `service/` folder in the same directory).
- The service starts on `http://127.0.0.1:8765` by default.
- Closing or minimizing the window keeps the service running in the system tray.

**Option B — Python CLI**
```powershell
$env:PYTHONPATH = "$PWD\services\archive\src"
python -m cca init --root .\my-archive
python -m cca serve --root .\my-archive
```

### 2. Load the Browser Extension

Extract the matching Chromium extension ZIP. For a source build, run the following commands instead.

```powershell
npm ci
npm run build
```

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the extracted directory containing `manifest.json`, or `packages/extension/dist/prod` for a source build.

### 3. Pair the Extension with Your Local Archive

1. In the Windows desktop app, click **生成配对码** (Generate pairing code) — or run `python -m cca pair --root .\my-archive --rotate` in the CLI.
2. Open the extension popup, click **Settings**, enter:
   - **Archive URL**: `http://127.0.0.1:8765` (or your configured port)
   - **Pairing code**: the one-time code from step 1
3. Click **Pair local archive**.
4. Return to the main popup view and toggle **Live capture** on.

### 4. Browse Your Archive

- Click **打开查看器** (Open Viewer) in the desktop app, or visit `http://127.0.0.1:8765/viewer` in your browser.
- Switch accounts in the sidebar, search by title or message content, and inspect Markdown, math formulas, code blocks, and archived attachments.
- Plain Markdown files and the conversation catalog are also written to `<archive-root>/views/markdown/_catalog.md`.

---

## Optional: History Sync

Live capture records conversations you open and view in the browser. To also pull older conversations from your signed-in ChatGPT session:

1. Open the extension popup and click **Enable history sync** under **History sync** (disabled by default).
2. The extension queues discovered conversations and downloads full message trees and attachments into your local archive.
3. You can switch between **Auto** and **Manual** modes or pause sync at any time. If ChatGPT returns `401`/`403` (session expired) or `429` (rate limit), sync pauses or backs off automatically.

When a conversation needs inline images from the live page, the extension opens a dedicated scan window. Keep part of it visible so ChatGPT can load older messages. Minimizing or fully covering it pauses scrolling. The extension reuses the window for subsequent conversations and closes its tab at the end of the batch. Navigating that tab elsewhere releases it from automatic cleanup.

---

## Archive Verification & Recovery

Verify integrity of an archive directory offline:

```powershell
$env:PYTHONPATH = "$PWD\services\archive\src"
python -m cca verify --root <archive-root>
```

Rebuild the SQLite index from immutable raw event files (stop the service first):

```powershell
python -m cca rebuild --root <archive-root>
# Inspect the report and rebuilt database, then apply if needed:
python -m cca rebuild --root <archive-root> --apply
```

See [services/archive/README.md](../services/archive/README.md) for the full CLI and HTTP API reference.

---

## Troubleshooting

- **Messages are not appearing in the viewer**:
  - Open the extension popup and check that it is **Paired**, **Live capture** is on, and the pending queue is draining (`0 Events to save`).
  - Confirm the correct account is selected in the viewer sidebar.
- **Port 8765 is already in use**:
  - Exit any previous instance from the Windows system tray before starting a new one, or specify a custom port with the CLI `--port` option.
- **Upgrading the desktop app**:
  - Quit the running instance via the tray icon menu before launching the updated build.

---

## Building & Testing from Source

```powershell
# Run core offline unit & integration tests
npm test

# Run desktop host & icon tests (requires Python Pillow)
npm run test:gui

# Run synthetic browser end-to-end tests (requires Playwright Chromium)
npm run test:e2e

# Build the Windows desktop app (requires VS C++ x64 tools, Windows SDK, PyInstaller)
./scripts/build-gui.ps1
```

## Release builds

Pushing a stable version tag such as `v1.2.3` runs the Release workflow. It tests and publishes the Windows x64 desktop bundle, the production Chromium extension and SHA-256 checksums to GitHub Releases. The extension version comes from the tag. Unzip the extension before choosing **Load unpacked**.
