const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const express = require("express");

const welcomePage = readFileSync(join(__dirname, "welcome.html"), "utf8");

const app = express();
const port = Number(process.env.PORT || 3000);

app.get("/", (req, res) => {
  res.vary("Accept");
  if (acceptsHtml(req.headers.accept)) return res.type("text/html").send(welcomePage);
  res.type("text/plain").send("Hello from Lando\n");
});

const server = app.listen(port, () => {
  console.log(`Listening on port ${port}`);
});

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => {
    process.exit(0);
  }, 5000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

function acceptsHtml(accept = "") {
  // Commas and semicolons inside quoted parameters aren't separators.
  const ranges = accept.replace(/"(?:[^"\\]|\\.)*"/g, "_");
  if (ranges.includes('"')) return false;
  return ranges.split(",").some((range) => {
    const [type, ...params] = range.toLowerCase().split(";");
    if (type.trim() !== "text/html") return false;
    return params.every((param) => {
      const [name, value] = param.split("=");
      if (name.trim() !== "q") return true;
      const weight = Number(value);
      return weight > 0 && weight <= 1;
    });
  });
}
