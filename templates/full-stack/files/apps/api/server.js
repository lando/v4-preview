import { createServer } from "node:http";

createServer((request, response) => {
  if (request.url !== "/message") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ message: "Hello from the API" }));
}).listen(Number(process.env.PORT || 3000));
