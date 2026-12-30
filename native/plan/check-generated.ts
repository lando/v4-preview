import { join } from "node:path";
import { buildWireSchemaJson } from "./schema.ts";

const args = process.argv.slice(2);
if (args.length > 1 || (args[0] !== undefined && args[0] !== "--write")) {
  process.stderr.write("Usage: bun native/plan/check-generated.ts [--write]\n");
  process.exit(2);
}
const generated = Bun.spawnSync(
  [
    process.platform === "win32" ? "python" : "python3",
    "-B",
    join(import.meta.dir, "generate.py"),
    ...(args.length ? [] : ["--check"]),
  ],
  { stdin: new TextEncoder().encode(buildWireSchemaJson()), stdout: "inherit", stderr: "inherit" },
);
process.exit(generated.exitCode);
