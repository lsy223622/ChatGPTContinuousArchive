# Third-Party Reference Notices

This directory contains license texts for open-source projects whose DOM selector heuristics or MIME/filename utilities informed the browser extension's ChatGPT DOM adapter. No third-party project is vendored as a runtime dependency, and no third-party storage or server code is used.

| Project | Commit | License | Used for |
|---|---|---|---|
| `dialoguesai/chatgpt-shadow-extension` | `4324653da0cc9aa1c82dc1bc6e46ca5274b74eec` | Apache-2.0 | `[data-message-author-role]` role nodes, stop-button streaming signal, placeholder-message filtering, skip-chrome rules, title/URL conversation identity heuristics |
| `thekester/chatgpt-export` | `dcee7e68538e43b5181f8a053d328df3802c4ec3` | MIT | Diagnostic/capability redaction patterns, attachment metadata hints, and `MIME_EXT`/`EXT_MIME`/`cleanFilename`/`extensionFor`/`mimeFor` utilities in `packages/extension/src/adapters/asset_meta.ts` |

The adapted code lives in `packages/extension/src/adapters/chatgpt_dom.ts` and `packages/extension/src/adapters/asset_meta.ts`, rewritten for this project's event/outbox protocol.
