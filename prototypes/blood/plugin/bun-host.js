// Benchmark only. Both hosts evaluate the same trusted script embedded at build time.
import { runInThisContext } from "node:vm";
import { manifest } from "./contract.ts";
import source from "./greeting.js" with { type: "text" };

const [command, name, ...extra] = Bun.argv.slice(2);
if (command !== manifest.command || !name || !/^[A-Za-z]{1,32}$/.test(name) || extra.length) {
  process.exit(2);
}

const register = runInThisContext(source);
const handler = register(Object.freeze({ api: manifest.api }), command);
console.log(JSON.stringify({ api: manifest.api, message: handler(name) }));
