import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const body = readFileSync("dist.txt");
createServer((_request, response) => response.end(body)).listen(Number(process.env.PORT), "0.0.0.0");
