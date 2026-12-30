import { join } from "node:path";

const extracted = Bun.spawnSync([process.execPath, join(import.meta.dir, "schema.ts")], {
  stderr: "inherit",
});
if (!extracted.success) process.exit(extracted.exitCode);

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
  { stdin: extracted.stdout, stdout: "inherit", stderr: "inherit" },
);
process.exit(generated.exitCode);
