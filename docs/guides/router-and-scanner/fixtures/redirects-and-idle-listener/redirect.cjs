const { createServer } = require("node:http");

createServer((request, response) => {
  const httpsUrl = process.env.HTTPS_URL;
  if (httpsUrl) {
    if (request.headers["x-forwarded-proto"] === "http") {
      response.writeHead(302, { Location: `${httpsUrl}/admin/` }).end();
    } else {
      response.writeHead(200).end();
    }
    return;
  }
  const location = request.url?.startsWith("/external") ? "https://production.example/admin/" : "/admin/";
  response.writeHead(302, { Location: location }).end();
}).listen(Number(process.env.PORT), "0.0.0.0");
