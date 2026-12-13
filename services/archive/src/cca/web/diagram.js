"use strict";

// The sandbox has an opaque origin. Return only dimensions to the viewer.
window.addEventListener("message", async function (event) {
  if (event.source !== parent || !event.ports[0]) return;
  var port = event.ports[0];
  try {
    var source = event.data;
    if (typeof source !== "string" || source.length > 50000 || /^\s*(?:---|%%\{)/m.test(source)) {
      throw new Error("Unsupported diagram configuration");
    }
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true,
      theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "default",
      flowchart: { htmlLabels: false },
    });
    var result = await mermaid.render("chart", source);
    document.body.innerHTML = result.svg;
    var svg = document.querySelector("svg");
    function reportHeight() {
      port.postMessage(Math.ceil(svg.getBoundingClientRect().height));
    }
    // Chromium can defer resize notifications for frames below the viewport.
    reportHeight();
    new ResizeObserver(reportHeight).observe(svg);
  } catch {
    port.postMessage(-1);
  }
}, { once: true });
