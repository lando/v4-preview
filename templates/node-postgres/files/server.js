"use strict";
const http = require("http");

const server = http.createServer(function (req, res) {
  const home = req.url === "/" || req.url.startsWith("/?");
  if (home && (req.method === "GET" || req.method === "HEAD")) {
    res.setHeader("Vary", "Accept");
    if (acceptsHtml(req.headers.accept)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(welcomePage());
    }
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Hello from Lando\n");
});

const port = Number(process.env.PORT || 3000);
server.listen(port, function () {
  console.log("Listening on port " + port);
});

let closing = false;
const shutdown = function () {
  if (closing) return;
  closing = true;
  server.close(function () { process.exit(0); });
  setTimeout(function () { process.exit(0); }, 5000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

function acceptsHtml(accept = "") {
  // Commas and semicolons inside quoted parameters aren't separators.
  const ranges = accept.replace(/"(?:[^"\\]|\\.)*"/g, "_");
  if (ranges.includes('"')) return false;
  return ranges.split(",").some(function (range) {
    const [type, ...params] = range.toLowerCase().split(";");
    if (type.trim() !== "text/html") return false;
    return params.every(function (param) {
      const [name, value] = param.split("=");
      if (name.trim() !== "q") return true;
      const weight = Number(value);
      return weight > 0 && weight <= 1;
    });
  });
}

function welcomePage() {
  return "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>Hello from Lando</title>\n  <style>\n    :root {\n      color-scheme: light dark;\n      --paper: hsl(224 19% 97%);\n      --ink: hsl(224 14% 16%);\n      --text: hsl(224 7% 36%);\n      --pink: #df4090;\n      --accent: color-mix(in srgb, var(--pink) 70%, var(--ink));\n      --rule: 1px solid color-mix(in srgb, var(--ink) 18%, transparent);\n      scrollbar-color: var(--text) var(--paper);\n    }\n    @media (prefers-color-scheme: dark) {\n      :root { --paper: #0f172a; --ink: hsl(224 20% 94%); --text: hsl(224 6% 77%); }\n    }\n    ::selection { color: var(--ink); background: color-mix(in srgb, var(--pink) 25%, var(--paper)); }\n    body {\n      box-sizing: border-box; min-height: 100dvh; margin: 0; padding: 2rem 1.5rem;\n      display: grid; place-items: center; background: var(--paper); color: var(--text);\n      font: 1.125rem/1.6 ui-sans-serif, system-ui, sans-serif; overflow-wrap: anywhere;\n    }\n    main { width: min(100%, 38rem); min-width: 0; }\n    header { max-width: 38rem; margin-inline: auto; text-align: center; text-wrap: balance; }\n    .scene { display: block; width: 100%; fill: var(--ink); margin-inline: auto; }\n    @media (prefers-reduced-motion: no-preference) {\n      .arrive { animation: arrive .6s ease-out; }\n      @keyframes arrive { from { transform: translate(-18px, 8px); } }\n    }\n    p { margin: 0; text-wrap: pretty; }\n    .status { margin-top: .5rem; font-weight: 600; font-variant-numeric: tabular-nums; }\n    h1, h2, strong { color: var(--ink); }\n    h1, h2 { line-height: 1.2; text-wrap: balance; }\n    h1 { margin: .5rem 0 1rem; font-size: clamp(2rem, 8vw, 3rem); letter-spacing: -.04em; }\n    h2 { margin: 0 0 1rem; font-size: 1.5rem; letter-spacing: -.02em; }\n    section { margin-top: 1.5rem; padding-top: 1.5rem; border-top: var(--rule); }\n    code { display: inline-block; max-width: 100%; font: 700 1.125rem/1.6 ui-monospace, monospace; color: var(--accent); }\n    a { color: var(--accent); text-underline-offset: .2em; }\n    a:hover { color: var(--ink); }\n    a:active { text-decoration-thickness: .16em; }\n    a:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }\n    section a { display: block; width: fit-content; min-width: 44px; min-height: 44px; box-sizing: border-box; padding-block: .5rem; }\n    section a + a, section li + li { margin-top: .5rem; }\n    @media (max-width: 38rem) { body { padding-inline: 1rem; font-size: 1.0625rem; } }\n    \n    @media (max-height: 32rem) {\n      body { padding-block: 1rem; }\n      .scene { max-width: 16rem; }\n      .status { margin-top: 0; }\n      h1 { font-size: 2rem; margin-block: .5rem; }\n      h2 { margin-bottom: .5rem; }\n      section { margin-top: 1rem; padding-top: 1rem; }\n    }\n  </style>\n</head>\n<body>\n  <main>\n    <header>\n      <svg class=\"scene\" viewBox=\"0 0 640 256\" aria-hidden=\"true\">\n      <g transform=\"rotate(-12 320 128)\">\n        <g stroke=\"currentColor\" fill=\"none\" stroke-opacity=\".55\" stroke-width=\"2\">\n          <path d=\"M24 128a296 88 0 0 1 592 0\" stroke-dasharray=\"6 8\"/>\n          <path d=\"M24 128a296 88 0 0 0 592 0\"/>\n        </g>\n        <circle cx=\"50\" cy=\"164\" r=\"13\" stroke=\"var(--pink)\" stroke-width=\"2\" fill=\"var(--paper)\"/>\n        <circle cx=\"50\" cy=\"164\" r=\"7\" fill=\"var(--pink)\"/>\n        <circle cx=\"370\" cy=\"215\" r=\"5\" fill=\"var(--pink)\"/>\n      </g>\n      <path transform=\"translate(83 79)\" d=\"M0-15Q2-2 13 0Q2 2 0 15Q-2 2-13 0Q-2-2 0-15\"/>\n      <path fill=\"var(--pink)\" transform=\"translate(112 57) scale(.6)\" d=\"M0-15Q2-2 13 0Q2 2 0 15Q-2 2-13 0Q-2-2 0-15\"/>\n      <path transform=\"translate(541 194) scale(.8)\" d=\"M0-15Q2-2 13 0Q2 2 0 15Q-2 2-13 0Q-2-2 0-15\"/>\n      <g transform=\"rotate(-12 320 128)\">\n        <path stroke=\"currentColor\" stroke-width=\"2\" d=\"M44 128H596\"/>\n        <circle cx=\"113\" cy=\"128\" r=\"15\"/>\n        <circle cx=\"187\" cy=\"128\" r=\"32\"/>\n        <path fill=\"var(--paper)\" d=\"M174 105a26 26 0 0 0 26 46q-31 0-26-46\"/>\n        <circle cx=\"465\" cy=\"128\" r=\"42\" fill=\"var(--paper)\" stroke=\"var(--ink)\" stroke-width=\"5\"/>\n        <path d=\"M465 86a42 42 0 0 1 0 84q28-42 0-84\"/>\n        <path d=\"M425 140Q472 123 508 123\" fill=\"none\" stroke=\"var(--pink)\" stroke-width=\"6\"/>\n        <circle cx=\"554\" cy=\"128\" r=\"12\" fill=\"var(--pink)\"/>\n      </g>\n      <g transform=\"translate(249.75 57.75)\">\n        <g class=\"planet arrive\">\n          <circle cx=\"70.25\" cy=\"70.25\" r=\"70.25\" fill=\"var(--paper)\"/>\n          <path fill=\"var(--pink)\" d=\"M70.25,0A70.25,70.25,0,1,0,140.5,70.25,70.34,70.34,0,0,0,70.25,0Zm0,8.92a61.36,61.36,0,0,1,57.46,39.85c-4.53-2.69-13.49-3.54-25-2.58-1.26.1-2.72,1,.06,1.21,3.3.24,8.22,1.31,9.6,4.12,2.68,5.47-7.53,9-11,10.78v0c-.11-.44-.23-.88-.36-1.33A32.11,32.11,0,1,0,39.44,79.12c.13.44.27.87.42,1.31l0,0c-3.83.36-14.33,2.9-15-3.15-.36-3.11,3.19-6.67,5.84-8.66,2.23-1.67.52-1.64-.6-1C19.75,73,12.62,78.62,10.34,83.36A61.32,61.32,0,0,1,70.25,8.92Zm0,122.66A61.34,61.34,0,0,1,12.61,91.25c5.64,3.52,18.62,4,34.94,1.54A32.12,32.12,0,0,0,101.63,76.9c14.91-6.69,25.5-14,28.48-20a61.34,61.34,0,0,1-59.86,74.69Z\"/>\n        </g>\n      </g>\n    </svg>\n      <p class=\"status\">Node.js + Postgres starter</p>\n      <h1>Hello from Lando</h1>\n      <p>Your Node.js server is serving this page.</p>\n    </header>\n    <section>\n      <h2>Make it yours</h2>\n      <p>Edit <code>server.js</code> to change this page. Run <code>lando restart</code> in your project directory, then reload the page.</p>\n    </section>\n  </main>\n</body>\n</html>\n";
}
