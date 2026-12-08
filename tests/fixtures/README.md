# `tests/fixtures/` — synthetic fixtures (no real data)

**Evidence label: `fixture_passed` only.** Everything in this directory is
fictional, generated locally, and offline. These fixtures exercise the CCA
harness/extension/archive pipeline. They do **not** prove real ChatGPT DOM or
network compatibility, and they contain no real conversations, names, file
names, URLs, tokens, cookies, or account data.

Rules for this directory:

- All identifiers are clearly synthetic (`synthetic-*`, `conv-synthetic-*`, `local-profile-synthetic`).
- No external links, no telemetry, no real `http(s)` URLs, no scripts that are
  meant to execute.
- All hashes and sizes are computed from the actual bytes at generation time —
  never hand-written.
- `tests/fixtures/generate.py` is deterministic: rerunning it produces
  byte-identical files and a byte-identical `manifest.json` (no timestamps).

## 1. Attachments (`attachments/`)

Generated and committed by:

```powershell
python tests/fixtures/generate.py            # writes tests/fixtures/attachments/
python tests/fixtures/generate.py --check    # verifies committed files + manifest hashes
```

| key | file | bytes | purpose |
| --- | --- | ---: | --- |
| `empty-bin` | `empty.bin` | 0 | empty payload handling |
| `hello-text` | `hello.txt` | 122 | small text attachment |
| `identical-a` | `identical-a.txt` | 70 | same SHA-256 as `identical-b`, different name |
| `identical-b` | `identical-b.txt` | 70 | same SHA-256 as `identical-a`, different name |
| `same-name-a` | `same-name-a/synthetic-shared-name.txt` | 63 | same basename as `same-name-b`, different bytes/hash |
| `same-name-b` | `same-name-b/synthetic-shared-name.txt` | 63 | same basename as `same-name-a`, different bytes/hash |
| `tiny-png` | `tiny-synthetic.png` | 100 | tiny valid PNG (4×4 RGBA, CRCs validated) |
| `html-as-binary` | `login-page.html` | 542 | simulates HTTP 200 + HTML login page for a binary request; must never be accepted as a verified blob |

Expected SHA-256 values (the authoritative copy is `attachments/manifest.json`,
which is generated, not typed):

```text
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  empty.bin
31c9afe5377e8fde34f6aa7f21e4277bd04eaa4223721a7911899e6fbca399a8  hello.txt
5fd631c5691585975b628502ae7b569171ce55406e1011cbb37d308407152804  identical-a.txt
5fd631c5691585975b628502ae7b569171ce55406e1011cbb37d308407152804  identical-b.txt
8cf5c12bf00bc2f3c65f7708e6c88374a39438130af58289d1e73fd264cae374  same-name-a/synthetic-shared-name.txt
879e5322f36d2929d0c222492bc5caa152b7f0c0bab5fc6494a80cd31e7aa74d  same-name-b/synthetic-shared-name.txt
ec015cd8298f35cc0d9f33f9c44a2e869a3696673af4019a3f6d54162fab08db  tiny-synthetic.png
f19abe7a84d3d1f048fdb33b274826e4662b1e6a25a1f13550416527dca1beb3  login-page.html
```

`manifest.json` entry fields: `key`, `path` (POSIX), `filename`, `size`,
`sha256`, `mime`, `category`, `synthetic`, `note`.

The harness serves these bytes at `http://127.0.0.1:<port>/assets/<path>` **for
manual inspection only**. The extension must never fetch `/assets/*`; a DOM
reference is registered as `referenced_only` and is never proof that bytes were
archived.

## 2. Event / JSON fixtures (`events/`)

All files are request-shaped batches for the event API. They are valid JSON files. Event IDs are
deliberately not real ULIDs; they are synthetic but match the contract's
`^[A-Za-z0-9_-]{8,128}$` character rule (unless the fixture's purpose is to
violate it).

| file | purpose | expected behavior |
| --- | --- | --- |
| `unknown-fields.json` | conversation + message set carrying unknown fields at envelope, payload, and provenance level | preserve raw JSON, surface compatibility warnings, do not drop |
| `unknown-event-type.json` | one unknown `event_type` next to a known event | persist unknown event raw, return `warnings: ["unknown_event_type"]`, no normalization/projection of it; batch not lost |
| `malicious-rich-text.json` | visible-DOM text with `<script>`, event-handler attributes, markdown/`javascript:` injection, encoded entities, unicode/emoji, one ~6.4k-char line | preserve text byte-for-byte as raw text; never execute, fetch, or interpret as markup |
| `malformed-envelope.json` | valid JSON that is deliberately invalid as an event batch: bad `event_id` characters, `schema_version: "one"`, unparsable `observed_at`, string payload, missing required fields | per-item `invalid` results (or a clean top-level 400 for batch-level problems); no crash, no silent loss |
| `asset-referenced-only.json` | conversation/message plus an `asset_referenced` event with no bytes | AssetRef stays `referenced_only`; verified blob count stays 0 |

Reading these fixtures in tests does not require importing
`tests/fixtures/generate.py`; only the attachment tree is generated.

## 3. What is explicitly *not* here

- No real ChatGPT export, conversation, title, message, attachment, cookie,
  token, or account identifier.
- No real download URLs, redirect targets, or third-party endpoints.
- No huge binaries (all fixtures are tiny; the longest is ~6.9k characters of
  synthetic text).
- No executable payloads; `login-page.html` is inert content used to prove that
  HTML must be rejected as a blob, not rendered as trusted output.

## Showcase data

`showcase.json` contains four scripted conversations for the README screenshots. The
dataset is synthetic and can be turned into archive events using the builders in
`tests/integration/helpers/events.mjs`.
