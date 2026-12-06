import { createServer } from "node:http";

const server = createServer((_request, response) => response.end("ok")).listen(3000);
process.once("SIGTERM", () => server.close(() => process.exit(0)));
