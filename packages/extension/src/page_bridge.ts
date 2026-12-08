// MAIN-world bridge. Installed at document_start so it observes the page's own
// same-origin /backend-api requests. It forwards only the two headers needed by
// the history API to the isolated content script.
//
// Security boundary: this script runs in the page's MAIN world, so a
// window.postMessage payload is observable by any other same-origin page
// script. targetOrigin is NOT a secrecy mechanism. This bridge therefore:
//   - minimises the captured field set,
//   - publishes only when the minimal header signature changes,
//   - keeps no retrievable copy and never answers re-send requests,
//   - never logs, writes storage, or exposes the values through the DOM.
// The isolated content script remains the only path into extension storage.
(() => {
  const HEADER_NAMES = ["authorization", "chatgpt-account-id"] as const;
  let lastSignature = "";
  let publishSeq = 0;
  const xhrMeta = new WeakMap<XMLHttpRequest, { url: string; headers: Headers }>();

  function isSameOriginBackendApi(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      return parsed.origin === window.location.origin && parsed.pathname.startsWith("/backend-api/");
    } catch {
      return false;
    }
  }

  async function digest(value: string): Promise<string | null> {
    try {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || typeof TextEncoder === "undefined") return null;
      const bytes = new TextEncoder().encode(value);
      const hash = await subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(hash))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      return null;
    }
  }

  function readHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
    return new Headers(
      init && init.headers
        ? init.headers
        : input instanceof Request
          ? input.headers
          : undefined,
    );
  }

  function publish(headers: Headers): void {
    const out: Record<string, string> = {};
    for (const name of HEADER_NAMES) {
      const value = headers.get(name);
      if (value) out[name] = value;
    }
    if (!out.authorization) return;
    const raw = JSON.stringify(out);
    const sequence = ++publishSeq;
    void digest(raw).then((signature) => {
      // A newer request superseded this one while hashing; do not publish stale
      // credentials or overwrite the newer signature.
      if (sequence !== publishSeq) return;
      if (signature !== null && signature === lastSignature) return;
      if (signature !== null) lastSignature = signature;
      try {
        window.postMessage(
          { type: "cca.page_auth", headers: out },
          window.location.origin,
        );
      } catch {
        // Best effort; the content side receives the next page request.
      }
    }).catch(() => undefined);
  }

  const originalFetch = window.fetch.bind(window);
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    try {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (isSameOriginBackendApi(url)) publish(readHeaders(input, init));
    } catch {
      // Never interfere with the page request.
    }
    return originalFetch(input, init);
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSet = XMLHttpRequest.prototype.setRequestHeader;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ): void {
    try {
      xhrMeta.set(this, { url: String(url), headers: new Headers() });
    } catch {
      // ignore
    }
    return (originalOpen as unknown as (...args: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.setRequestHeader = function (
    this: XMLHttpRequest,
    name: string,
    value: string,
  ): void {
    try {
      xhrMeta.get(this)?.headers.set(name, value);
    } catch {
      // ignore
    }
    return originalSet.call(this, name, value);
  };
  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    try {
      const holder = xhrMeta.get(this);
      if (holder && isSameOriginBackendApi(holder.url)) {
        publish(holder.headers);
      }
    } catch {
      // ignore
    }
    return originalSend.call(this, body);
  };
})();
