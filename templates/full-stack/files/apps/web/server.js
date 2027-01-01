import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const page = readFileSync(new URL("./index.html", import.meta.url));

createServer(async (request, response) => {
  if (request.url === "/") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(page);
    return;
  }
  if (request.url !== "/api/message") {
    response.writeHead(404).end();
    return;
  }
  try {
    const api = await fetch(new URL("/message", process.env.API_URL), {
      signal: AbortSignal.timeout(5000),
    });
    const body = await api.text();
    response.writeHead(api.status, { "Content-Type": "application/json" });
    response.end(body);
  } catch {
    response.writeHead(502).end();
  }
}).listen(Number(process.env.PORT || 3000));
