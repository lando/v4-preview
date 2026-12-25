const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const port = Number(process.env.PORT ?? 3000);
const flag = path.join(__dirname, "listen-all");
const answer = (_request, response) => {
  response.writeHead(200, { "content-type": "text/plain" });
  response.end("ok\n");
};

// Listen on loopback only until `listen-all` appears beside this file, then rebind to every interface.
const loopback = http.createServer(answer).listen(port, "127.0.0.1");
const poll = setInterval(() => {
  if (!fs.existsSync(flag)) return;
  clearInterval(poll);
  loopback.close(() => http.createServer(answer).listen(port, "0.0.0.0"));
}, 100);
