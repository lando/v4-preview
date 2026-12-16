import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 3000);
const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><title>Playwright demo</title><h1>hello lando</h1>\n");
});
server.listen(port, "0.0.0.0");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
