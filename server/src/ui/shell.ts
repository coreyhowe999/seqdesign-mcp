/**
 * Shared chrome for the widget resources: palette, type, and the host bridge.
 *
 * The bridge is hand-rolled rather than SDK-loaded, because these pages are
 * served as inline HTML from a Worker and the CSP for an MCP App iframe is set
 * by the host, not by us. Keeping it dependency-free means the only external
 * request a widget makes is its viewer library.
 *
 * Protocol, per the MCP Apps spec: the host and the view speak JSON-RPC over
 * postMessage. Handlers must be registered BEFORE announcing readiness, or the
 * first notification is lost and the host keeps the frame hidden.
 */

export const PALETTE = `
  :root {
    --bg: #f7f8f9; --panel: #ffffff; --ink: #12161a; --muted: #5d666e;
    --line: #dfe3e7; --accent: #0b7285; --hot: #c2410c; --good: #2f7a4f;
    --stage: #eef1f3; --grid: #e8ebee;
    --sans: "IBM Plex Sans", ui-sans-serif, -apple-system, "Segoe UI", system-ui, sans-serif;
    --mono: "IBM Plex Mono", ui-monospace, "SF Mono", Menlo, monospace;
  }
  :root:not([data-theme="light"]) {
    @media (prefers-color-scheme: dark) {
      color-scheme: dark;
      --bg: #0f1316; --panel: #161b1f; --ink: #e8ecef; --muted: #8e979f;
      --line: #262d33; --accent: #3fb6c8; --hot: #f08c4b; --good: #5bbd87;
      --stage: #0b0e11; --grid: #212830;
    }
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --bg: #0f1316; --panel: #161b1f; --ink: #e8ecef; --muted: #8e979f;
    --line: #262d33; --accent: #3fb6c8; --hot: #f08c4b; --good: #5bbd87;
    --stage: #0b0e11; --grid: #212830;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; }
  body {
    background: var(--bg); color: var(--ink); font-family: var(--sans);
    font-size: 14px; line-height: 1.5; -webkit-font-smoothing: antialiased;
  }
  .wrap { padding: 14px 16px 18px; }
  .head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; margin-bottom: 12px; }
  .head h1 { font-size: 15px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
  .head .sub { color: var(--muted); font-size: 12px; font-family: var(--mono); }
  .chips { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 12px; }
  .chip { border: 1px solid var(--line); border-radius: 7px; background: var(--panel); padding: 5px 10px; }
  .chip span {
    display: block; font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.06em;
    color: var(--muted); font-weight: 600;
  }
  .chip b {
    display: block; font-family: var(--mono); font-size: 13px; font-weight: 500;
    font-variant-numeric: tabular-nums; margin-top: 1px;
  }
  .msg { padding: 16px; color: var(--muted); font-size: 13px; }
  .msg b { display: block; margin-bottom: 3px; font-weight: 600; color: var(--ink); }
  .msg[data-tone="warn"] b { color: var(--hot); }
  button.act {
    font: inherit; font-size: 12px; padding: 4px 10px; cursor: pointer; border-radius: 6px;
    border: 1px solid var(--line); background: var(--panel); color: var(--ink);
  }
  button.act:hover { border-color: var(--accent); color: var(--accent); }
  button.act[aria-pressed="true"] {
    border-color: var(--accent); color: var(--accent);
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;

export const FONTS = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap">`;

/**
 * Host bridge. Calls `window.__render(payload, summary)` once data arrives,
 * and `window.__noData(reason)` if nothing does.
 *
 * Deliberately tolerant about where the payload sits: hosts differ on whether
 * they hand over the whole CallToolResult or just its parts, and a widget that
 * only understands one shape renders blank everywhere else.
 */
export const BRIDGE = `
(function () {
  var delivered = false;

  function extract(result) {
    if (!result) return null;
    var meta = result._meta || result.meta || {};
    var payload = meta["seqdesign/payload"] || meta.seqdesignPayload || null;
    var summary = result.structuredContent || null;
    if (!payload && summary && summary.kind) payload = summary;
    return { payload: payload, summary: summary };
  }

  function deliver(result) {
    var got = extract(result);
    if (!got || !got.payload) return false;
    delivered = true;
    try { window.__render(got.payload, got.summary || {}); } catch (e) {
      window.__noData("The view failed to render: " + (e && e.message ? e.message : e));
    }
    return true;
  }

  function post(msg) {
    try { window.parent.postMessage(msg, "*"); } catch (e) {}
  }

  // Register the listener before announcing readiness: a notification that
  // arrives first is simply lost, and the symptom is an empty frame.
  window.addEventListener("message", function (ev) {
    var m = ev.data;
    if (!m || typeof m !== "object") return;

    if (m.method === "ui/initialize") {
      post({ jsonrpc: "2.0", id: m.id, result: { capabilities: {} } });
      post({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      return;
    }
    if (m.method === "ui/notifications/tool-result" || m.method === "tool-result") {
      deliver(m.params && m.params.result ? m.params.result : m.params);
      return;
    }
    // Some hosts hand the result over without a method wrapper.
    if (m.result || m._meta || m.structuredContent) deliver(m.result || m);
  });

  post({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  post({ jsonrpc: "2.0", method: "ui/initialize" });

  setTimeout(function () {
    if (!delivered) {
      window.__noData("No data reached this view. It renders inside a chat that supports interactive tool views; elsewhere the tool's text summary carries the same findings.");
    }
  }, 4000);
})();
`;

export function page(title: string, head: string, body: string, script: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${FONTS}
${head}
<style>${PALETTE}</style>
</head>
<body>
${body}
<script>
${script}
${BRIDGE}
</script>
</body>
</html>`;
}
