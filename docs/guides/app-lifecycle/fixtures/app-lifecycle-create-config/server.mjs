import { createServer } from "node:http";

const server = createServer((_request, response) => response.end(process.env.GREETING)).listen(3000);
process.once("SIGINT", () => server.close(() => process.exit(0)));
