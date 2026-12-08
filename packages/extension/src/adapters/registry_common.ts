// Adapter selection shared by the dev (synthetic + live) and production (live)
// content bundles. Guards keep the synthetic fixture code out of the production
// artifact; see docs/15-M2-LIVE-DOM.md.
namespace CCA {
  export interface PageAdapterReadOptions {
    tabSessionId?: string;
    pagePath?: string;
    selectorConfidence?: number;
  }

  export interface PageAdapter {
    id: string;
    version: string;
    source: EventSource;
    read(document: DocumentLike, location: LocationLike, options?: PageAdapterReadOptions): PageSnapshot | null;
  }

  const SYNTHETIC_PAGE_ADAPTER: PageAdapter = {
    id: "synthetic_dom_v1",
    version: "m1.1",
    source: SOURCE_SYNTHETIC_DOM,
    read: (document, location, options) => {
      if (typeof CCA.selectSyntheticAdapter !== "function") return null;
      const adapter = CCA.selectSyntheticAdapter(document, location, {
        tabSessionId: options && options.tabSessionId,
        pagePath: options && options.pagePath,
        selectorConfidence: options && options.selectorConfidence,
      });
      return adapter === null ? null : adapter.read();
    },
  };

  const CHATGPT_PAGE_ADAPTER: PageAdapter = {
    id: CHATGPT_ADAPTER_ID,
    version: CHATGPT_ADAPTER_VERSION,
    source: SOURCE_DOM_LIVE,
    read: (document, location, options) =>
      typeof CCA.readChatGptPage === "function"
        ? CCA.readChatGptPage(document, location, options)
        : null,
  };

  /** True when this page is a supported live or synthetic page. */
  export function hasContentPage(
    document: DocumentLike | null | undefined,
    location: LocationLike | null | undefined,
  ): boolean {
    if (typeof CCA.isChatGptLocation === "function" && CCA.isChatGptLocation(location)) return true;
    if (typeof CCA.hasChatGptFixture === "function" && CCA.hasChatGptFixture(document)) return true;
    return typeof CCA.hasSyntheticPage === "function" && CCA.hasSyntheticPage(document);
  }

  /** Choose the first adapter that recognizes the page; null means unsupported. */
  export function selectContentPageAdapter(
    document: DocumentLike,
    location: LocationLike,
    options?: PageAdapterReadOptions,
  ): PageAdapter | null {
    if (typeof CCA.isChatGptPage === "function" && CCA.isChatGptPage(document, location)) {
      return CHATGPT_PAGE_ADAPTER;
    }
    if (typeof CCA.hasSyntheticPage === "function" && CCA.hasSyntheticPage(document)) {
      return SYNTHETIC_PAGE_ADAPTER;
    }
    void options;
    return null;
  }
}
