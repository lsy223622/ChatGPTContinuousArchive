# ChatGPT Continuous Archive

[简体中文](README.md) · [Releases](https://github.com/lsy223622/ChatGPTContinuousArchive/releases) · [User guide](docs/usage.md) · [GPL-3.0](LICENSE)

Archive ChatGPT conversations and attachments on your computer. The Chromium extension captures open conversations and optionally syncs history. The desktop app runs a loopback service with a searchable offline viewer and Markdown exports.

![Local archive viewer](docs/screenshots/local-viewer.png)

## Quick start

1. Download and extract the Windows x64 and Chromium extension ZIP files from the same [release](https://github.com/lsy223622/ChatGPTContinuousArchive/releases). Windows 11 x64 requires Windows App Runtime 2.6.5 or a compatible later 2.x runtime and the Visual C++ x64 Redistributable.
2. Keep `service` beside `CCA-Archive.exe`. Run the app, check your archive folder, start the service and select **生成配对码** to generate a pairing code.
3. Open `chrome://extensions` or `edge://extensions`, enable developer mode and load the unpacked folder containing `manifest.json`.
4. In the extension, open **Settings**, enter the code and select **Pair local archive**. Enable **Live capture** and refresh a ChatGPT conversation.
5. Open the [viewer](http://127.0.0.1:8765/viewer). Enable **History sync** to import older conversations.

## Privacy and limitations

Keep the archive folder private. It contains original messages, attachments and service state. Other programs on this computer can read the loopback viewer. History sync uses the current ChatGPT session. Expired or inaccessible files may remain references. Some interactive components have limited offline support.

See the [user guide](docs/usage.md), [service reference](services/archive/README.md) and [third-party notices](THIRD_PARTY_NOTES.md).
