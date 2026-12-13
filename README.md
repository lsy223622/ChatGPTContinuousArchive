# ChatGPT Continuous Archive

[简体中文](README.zh-CN.md) · [Releases](https://github.com/lsy223622/ChatGPTContinuousArchive/releases) · [User guide](docs/usage.md) · [GPL-3.0](LICENSE)

Keep a searchable copy of your ChatGPT conversations and attachments on your own computer. Read offline in a browser or open the exported Markdown files.

![A sample itinerary with photos, selectable activities and a live budget](docs/screenshots/local-viewer.png)

## Features

- **Live capture** saves open conversations and queues events while the local service is offline.
- **History sync** imports older conversations on demand and lets you retry individual items.
- **Offline viewer** supports account switching, full-text search, math, code, Mermaid, images and selected interactive components.
- **Archive tools** verify stored data and rebuild the SQLite index from original events.

## Quick start

1. Download the Windows x64 and Chromium extension ZIPs from the same [release](https://github.com/lsy223622/ChatGPTContinuousArchive/releases). Extract each to its own folder. Check the [Windows runtime requirements](docs/usage.md) first.
2. Keep `service` beside `CCA-Archive.exe`. Launch the app, check the archive folder, start the service and select **Generate code**.
3. Open `chrome://extensions` or `edge://extensions`. Enable developer mode and load the unpacked folder containing `manifest.json`.
4. In the extension, open **Settings**, enter the code and click **Pair local archive**. Enable **Live capture** and refresh a ChatGPT conversation.
5. Open the [local viewer](http://127.0.0.1:8765/viewer). Enable **History sync** to import older conversations.

## Privacy and limitations

Keep your archive folder private. It contains messages, attachments and service state. Other programs on the same computer can read the loopback viewer. History sync uses your signed-in ChatGPT session. Expired or inaccessible files may remain references.

[Installation, usage and recovery](docs/usage.md) · [Service API](services/archive/README.md) · [Third-party notices](THIRD_PARTY_NOTES.md)
