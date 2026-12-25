const http = require("node:http");

const port = Number(process.env.PORT ?? 3000);

http
  .createServer((request, response) => {
    response.writeHead(502, { "content-type": "text/plain" });
    response.end("bad gateway\n");
  })
  .listen(port, "0.0.0.0");
