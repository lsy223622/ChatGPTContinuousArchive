// Time helpers. All extension sources are TypeScript "namespace scripts": there
// are no import/export statements, tsc emits one classic script per file and
// scripts/build.mjs concatenates them into a single bundle per target.
namespace CCA {
  /** Convert epoch milliseconds to a canonical ISO-8601 UTC timestamp. */
  export function isoFromMs(nowMs: number): string {
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    return new Date(ms).toISOString();
  }

  /** Current time as a canonical ISO-8601 UTC timestamp (injectable for tests). */
  export function isoNow(nowMs?: number): string {
    return isoFromMs(typeof nowMs === "number" ? nowMs : Date.now());
  }

  /**
   * True when the value is a string parseable as a timestamp with a timezone.
   * Server-side validation is authoritative; this is a cheap client pre-check.
   */
  export function isValidIsoTimestamp(value: unknown): boolean {
    if (typeof value !== "string" || value.length < 20 || value.length > 40) return false;
    const ms = Date.parse(value);
    return Number.isFinite(ms);
  }

  /**
   * Page path for provenance. Unknown/empty locations degrade to "/" instead of
   * inventing a URL; the full page URL is deliberately never captured.
   */
  export function pagePathFromLocation(location: { pathname?: unknown } | null | undefined): string {
    if (!location || typeof location.pathname !== "string") return "/";
    return location.pathname.length > 0 ? location.pathname : "/";
  }

  /** Human-friendly byte size for the popup (rendered via textContent). */
  export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    if (bytes < 1024) return `${Math.floor(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
}
