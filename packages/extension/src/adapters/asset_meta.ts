// Asset filename/MIME helpers, directly ported and minimally adapted from:
// thekester/chatgpt-export, src/content.js, commit
// dcee7e68538e43b5181f8a053d328df3802c4ec3 (MIT). See
// third_party/chatgpt-export-LICENSE and third_party/README.md.
//
// Original functions: MIME_EXT, EXT_MIME, cleanFilename, extensionFor, mimeFor.
// Adaptation: namespace scoping, TypeScript types, extension-less fallback, and
// a suggested filename builder that never returns a path.
namespace CCA {
  const ASSET_MIME_EXT: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
    "image/avif": "avif",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/csv": "csv",
    "application/json": "json",
    "application/zip": "zip",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  };

  const ASSET_EXT_MIME: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    svg: "image/svg+xml",
    avif: "image/avif",
    pdf: "application/pdf",
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    json: "application/json",
    zip: "application/zip",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    html: "text/html",
    htm: "text/html",
    xml: "application/xml",
    js: "text/javascript",
    css: "text/css",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    mp4: "video/mp4",
    webm: "video/webm",
  };

  /** Port of thekester cleanFilename: remove path separators/control chars. */
  export function cleanAssetFilename(name: string | null | undefined, fallback = "asset"): string {
    const value = String(name || fallback)
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
      .trim();
    return (value || fallback).slice(0, 180);
  }

  /** Port of thekester extensionFor. */
  export function assetExtensionFor(type: string, url = "", name = ""): string {
    const mime = String(type || "").split(";")[0].trim().toLowerCase();
    if (ASSET_MIME_EXT[mime]) return ASSET_MIME_EXT[mime];
    const match = String(name || url).match(/\.([a-z0-9]{1,8})(?:[?#]|$)/i);
    return match ? match[1].toLowerCase() : "bin";
  }

  /** Port of thekester mimeFor; unknown values fall back to octet-stream. */
  export function assetMimeFor(type: string, url = "", name = ""): string {
    const mime = String(type || "").split(";")[0].trim().toLowerCase();
    if (
      mime &&
      mime !== "application/octet-stream" &&
      /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime)
    ) {
      return mime;
    }
    const ext = assetExtensionFor("", url, name);
    return ASSET_EXT_MIME[ext] || mime || "application/octet-stream";
  }

  /**
   * Build a safe, path-free download name. This is adapted from thekester's
   * `name += '.' + extensionFor(...)` behavior; no OS path is ever included.
   */
  export function assetSuggestedFilename(
    name: string | null | undefined,
    mimeType: string | null | undefined,
    fallbackIndex = 0,
  ): string {
    const fallback = `attachment_${fallbackIndex + 1}`;
    let safe = cleanAssetFilename(name, fallback);
    if (!/\.[A-Za-z0-9]{1,8}$/.test(safe)) {
      safe += `.${assetExtensionFor(mimeType || "", "", safe)}`;
    }
    return safe.slice(0, 180);
  }
}
