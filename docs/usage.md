# Installation and user guide

[简体中文](usage.zh-CN.md) · [Project home](../README.md)

## Requirements

Use Windows 11 x64 and Chromium, Chrome or Edge 116 or newer. Browser policy must allow unpacked extensions. Release builds include the service and require neither Python nor Node.js.

- [Windows App Runtime](https://learn.microsoft.com/windows/apps/windows-app-sdk/downloads) x64, version 2.6.5 or a compatible newer 2.x release
- [Microsoft Visual C++ x64 Redistributable](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist)

Download both ZIP files and `SHA256SUMS.txt` from the same [release](https://github.com/lsy223622/ChatGPTContinuousArchive/releases). The `-chromium.zip` file contains the extension. Install the browser separately. Compare the following PowerShell output with the checksum file.

```powershell
Get-FileHash .\CCA-*.zip -Algorithm SHA256
```

## Setup and pairing

1. Extract the desktop app and extension to separate permanent folders. Keep the entire `service` folder next to `CCA-Archive.exe`. Keep the extension folder in place after installation.
2. Run `CCA-Archive.exe`. The default archive is `CCA Archive` in Documents. To change it, stop the service, select a writable local folder and start the service again. Switching folders does not move existing data.
3. Select **Generate code**. Enter this one-time code only in your local extension. Generating a new code replaces the previous one.
4. In `chrome://extensions` or `edge://extensions`, enable **Developer mode**. Choose **Load unpacked** and select the folder directly containing `manifest.json`.
5. Open **Settings** in the extension. Confirm the archive URL is `http://127.0.0.1:8765`, enter the code and click **Pair local archive**.
6. Enable **Live capture** and refresh a signed-in ChatGPT conversation. Once the pending queue drains, click **Open viewer** and check the account, title and last reply.

Pair each browser profile separately. After switching accounts, check the account selected in the viewer. Closing the main window keeps the desktop service in the tray. Use the tray menu to quit.

## Language

The desktop app and tray follow the Windows display language. The viewer and extension default to the browser language. Chinese locales use Simplified Chinese, other locales use English. Switch languages in the viewer header or the extension settings. Each remembers its own choice. Conversation content stays in its original language.

## History sync

Select **Enable history sync** under **History sync**. Leave the browser and service running. You can pause and resume.

| Action | When to use it |
| --- | --- |
| **Manual → Full scan** | Re-read all listed conversations, revisit media pages and retry unavailable files. Verified local blobs are reused. |
| **Manual → Capture full thread** | Collect the current page, inline images and attachments |
| **Sync** | Retry an individual failed conversation |

An image icon indicates that the original page explicitly marked the image unavailable. Hover for details. Other missing images appear as “Image not archived”. Scheduled scans skip files confirmed unavailable.

Some images require a live ChatGPT page. The extension opens a dedicated scan window as needed and reuses it for the batch. Leave part of it visible and avoid manual scrolling or navigation. Minimizing or fully covering it can pause scrolling. Restore visibility to continue. The extension closes its managed scan tab after the batch.

## Reading offline

Search titles or messages in the [local viewer](http://127.0.0.1:8765/viewer). Select a result to jump to the message. Math, images, Mermaid and supported interactive components render locally. Form previews do not send messages to ChatGPT. Expand a Mermaid chart to read its source. Invalid diagrams and diagrams with custom configuration remain available as code.

Messages, page captures and attachments have separate counts. Saved messages can still have missing files. The Markdown catalog is at `views/markdown/_catalog.md` under the archive root or the corresponding account subfolder.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| App will not start | Check x64 runtimes and the extracted `service` folder |
| Service unavailable | Check for a running tray instance and port 8765 conflicts |
| Empty viewer | Check pairing, account, archive folder and pending queue. Refresh the ChatGPT tab |
| First, last or intermediate image message missing | Restore the scan window and retry once the page loads |
| Sync paused | Sign in again if the session expired. Wait for the indicated time if rate limited |
| File returns 403, 404 or 410 | Check access in the original conversation. Retry after access returns. Deleted or expired files may be unrecoverable |

## Backup, migration and upgrades

1. Pause sync, wait for delivery to finish and exit the app from the tray.
2. Back up the entire archive directory, including accounts, events, indexes, files and state. Protect the backup. Markdown or SQLite alone cannot restore everything.
3. Extract the new app to a fresh folder. Test with an archive copy first. Update the extension in its existing folder, reload it in the browser and refresh ChatGPT tabs.
4. Check accounts, representative conversations and attachments. Pair again if necessary. To roll back, quit the app and restore both the previous app and its pre-upgrade backup.

## Running from source

Use Python 3.11+ for the service and Node.js 22+ for the extension. From the repository root, run the following commands in PowerShell. Load `packages/extension/dist/prod` in the browser. The CLI uses the same default port as the desktop app, so stop the desktop service first.

```powershell
npm ci
npm run build
$env:PYTHONPATH = "$PWD\services\archive\src"
python -m cca init --root .\my-archive
python -m cca serve --root .\my-archive
```

To replace a pairing code, use `python -m cca pair --root .\my-archive --rotate`. See the [service reference](../services/archive/README.md) for CLI and HTTP API details.

## Verification and recovery

Stop the service, back up the archive and set `PYTHONPATH` as above. Replace the example path with the target archive or account directory. Inspect the report and rebuilt index before running the last command, which applies the rebuild.

```powershell
python -m cca verify --root .\my-archive
python -m cca rebuild --root .\my-archive
python -m cca rebuild --root .\my-archive --apply
```

## Testing and release builds

Run the core, desktop and browser tests in order. Desktop tests need Pillow. Browser tests use Playwright Chromium. Building the Windows app also requires Visual Studio C++ x64 tools, Windows SDK, WinUI projections and PyInstaller.

```powershell
npm test
npm run test:gui
npm run test:e2e
./scripts/build-gui.ps1
```

Pushing a stable version tag such as `v1.2.3` triggers the [release workflow](../.github/workflows/release.yml). It runs tests and publishes the Windows x64 package, the Chromium extension and SHA-256 checksums. The tag sets the extension version.
