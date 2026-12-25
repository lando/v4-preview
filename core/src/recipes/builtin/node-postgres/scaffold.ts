import { nodeWelcomeHelpers } from "../node-welcome.ts";

export const NODE_POSTGRES_PACKAGE_JSON_TEMPLATE = `${JSON.stringify(
  { name: "{{ app.name }}", scripts: { start: "node server.js" } },
  null,
  2,
)}\n`;

export const NODE_POSTGRES_SERVER_JS = `"use strict";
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
  res.end("Hello from Lando\\n");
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

${nodeWelcomeHelpers("node-postgres")}`;
