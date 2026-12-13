# Third-party notices

## Browser extension references

License texts are available in [third_party](third_party/README.md).

| Project | Revision | License | Scope |
| --- | --- | --- | --- |
| [dialoguesai/chatgpt-shadow-extension](https://github.com/dialoguesai/chatgpt-shadow-extension) | `4324653da0cc9aa1c82dc1bc6e46ca5274b74eec` | Apache-2.0 | Message roles, streaming indicators, conversation URLs and titles |
| [thekester/chatgpt-export](https://github.com/thekester/chatgpt-export) | `dcee7e68538e43b5181f8a053d328df3802c4ec3` | MIT | Diagnostic redaction, attachment metadata, MIME types and filenames |

## Offline viewer

| Component | Version or revision | Bundled file |
| --- | --- | --- |
| markdown-it | [15.0.3](https://github.com/markdown-it/markdown-it/tree/a8c00d474ec9b304fad9b71c16d6fa8b4909279e) | `services/archive/src/cca/web/vendor/markdown-it.min.js` |
| Mermaid | [11.12.3](https://www.npmjs.com/package/mermaid/v/11.12.3) | `services/archive/src/cca/web/vendor/mermaid.min.js` |
| Temml | [0.14.0](https://github.com/ronkok/Temml/tree/4ffdf0e56577c426375d0b2818f8895edb5e5030) | `services/archive/src/cca/web/vendor/temml.min.js` |
| Lucide | [lucide-static 1.91.0](https://www.npmjs.com/package/lucide-static/v/1.91.0) and [0.468.0](https://www.npmjs.com/package/lucide-static/v/0.468.0) (GitHub icon only) | `services/archive/src/cca/web/vendor/lucide-icons.js` |

The viewer bundles browser builds of markdown-it, Mermaid and Temml, and selected Lucide SVG icons. See the [bundled license texts](services/archive/src/cca/web/vendor/LICENSES.txt) for copyright and license notices.
