import { nodeWelcomeHelpers } from "../node-welcome.ts";
import { starterFiles } from "../starter-files.ts";

// Direct init renders the app name, which can differ from the destination directory.
export const MEAN_PACKAGE_JSON_TEMPLATE = starterFiles("mean")("package.json.tmpl").replace(
  "{{ json(destination.name) }}",
  '"{{ app.name }}"',
);

export const MEAN_SERVER_JS = `"use strict";
const express = require("express");

const app = express();
const port = Number(process.env.PORT || 3000);

app.get("/", function (req, res) {
  res.vary("Accept");
  if (acceptsHtml(req.headers.accept)) return res.type("text/html").send(welcomePage());
  res.type("text/plain").send("Hello from Lando\\n");
});

const server = app.listen(port, function () {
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

${nodeWelcomeHelpers("mean")}`;
