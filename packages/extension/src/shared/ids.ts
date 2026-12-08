// Monotonic ULID generation, byte accounting and non-cryptographic fingerprints.
// All state is module-local inside the compiled namespace script; no imports.
namespace CCA {
  const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const ULID_RANDOM_CHARS = 16;

  let lastUlidTimeMs = 0;
  let lastUlidRandom = "";

  /** 10-char Crockford-base32 encoding of a 48-bit millisecond timestamp. */
  export function encodeUlidTime(nowMs: number): string {
    let time = Math.max(0, Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now()));
    const chars: string[] = new Array(10);
    for (let i = 9; i >= 0; i--) {
      chars[i] = CROCKFORD_BASE32.charAt(time % 32);
      time = Math.floor(time / 32);
    }
    return chars.join("");
  }

  function randomChars(random: () => number): string {
    const chars: string[] = new Array(ULID_RANDOM_CHARS);
    for (let i = 0; i < ULID_RANDOM_CHARS; i++) {
      let roll = Math.floor(random() * 32);
      if (!Number.isFinite(roll) || roll < 0) roll = 0;
      if (roll > 31) roll = 31;
      chars[i] = CROCKFORD_BASE32.charAt(roll);
    }
    return chars.join("");
  }

  /** Increment a fixed-width Crockford-base32 string; null on overflow. */
  function incrementBase32(value: string): string | null {
    const chars = value.split("");
    for (let i = chars.length - 1; i >= 0; i--) {
      const index = CROCKFORD_BASE32.indexOf(chars[i]);
      const next = index + 1;
      if (next < 32) {
        chars[i] = CROCKFORD_BASE32.charAt(next);
        return chars.join("");
      }
      chars[i] = CROCKFORD_BASE32.charAt(0);
    }
    return null;
  }

  /**
   * Generate a 26-character ULID. Monotonic within a VM/module instance: two
   * calls in the same millisecond still sort lexicographically (the random
   * suffix is incremented instead of regenerated).
   */
  export function ulid(nowMs?: number, random?: () => number): string {
    const randomFn = typeof random === "function" ? random : Math.random;
    const timeMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    let timestamp: number;
    let randomPart: string;
    if (timeMs > lastUlidTimeMs) {
      timestamp = timeMs;
      randomPart = randomChars(randomFn);
    } else if (lastUlidRandom.length === ULID_RANDOM_CHARS) {
      // Same millisecond (or a clock that moved backwards): stay monotonic by
      // incrementing the previous random part rather than emitting a lower ID.
      timestamp = lastUlidTimeMs;
      const incremented = incrementBase32(lastUlidRandom);
      if (incremented) {
        randomPart = incremented;
      } else {
        timestamp = lastUlidTimeMs + 1;
        randomPart = randomChars(randomFn);
      }
    } else {
      timestamp = timeMs > lastUlidTimeMs ? timeMs : lastUlidTimeMs;
      randomPart = randomChars(randomFn);
    }
    lastUlidTimeMs = timestamp;
    lastUlidRandom = randomPart;
    return `${encodeUlidTime(timestamp)}${randomPart}`;
  }

  /** Test hook: forget monotonic state so ULID sequences are reproducible. */
  export function resetUlid(nowMs?: number): void {
    lastUlidTimeMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? Math.floor(nowMs) : 0;
    lastUlidRandom = "";
  }

  /** Byte length of the UTF-8 encoding (lone surrogates count as U+FFFD). */
  export function utf8Length(text: string): number {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) {
        bytes += 1;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  /**
   * Deterministic, non-cryptographic fingerprint of ordered parts (two FNV-1a
   * lanes). Used only for change detection inside a tab — never for integrity.
   */
  export function fingerprint(parts: Array<string | number | boolean | null | undefined>): string {
    let text = "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      text += part === null || part === undefined ? "" : String(part);
      text += "\u0000";
    }
    let laneA = 0x811c9dc5;
    let laneB = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      laneA = Math.imul(laneA ^ code, 0x01000193);
      laneB = Math.imul(laneB ^ code, 0x5bd1e995);
    }
    return toHex8(laneA >>> 0) + toHex8(laneB >>> 0);
  }

  function toHex8(value: number): string {
    const hex = value.toString(16);
    return "00000000".slice(hex.length) + hex;
  }

  /** Provisional message key required by docs/11 §1.3 for DOM nodes without IDs. */
  export function provisionalKey(tabSessionId: string, domIndex: number): string {
    return `prov:${tabSessionId}:${domIndex}`;
  }

  /** Random tab session identifier; only used for provenance/temporary keys. */
  export function newTabSessionId(nowMs?: number, random?: () => number): string {
    const randomFn = typeof random === "function" ? random : Math.random;
    const time = Math.floor(typeof nowMs === "number" ? nowMs : Date.now());
    let suffix = "";
    for (let i = 0; i < 6; i++) {
      suffix += CROCKFORD_BASE32.charAt(Math.floor(randomFn() * 32) % 32);
    }
    return `tab-${time.toString(36)}-${suffix.toLowerCase()}`;
  }
}
