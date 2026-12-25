import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = resolve(import.meta.dirname, "../..");
const script = `
  import { Effect, Stream } from ${JSON.stringify(fileURLToPath(import.meta.resolve("effect")))};
  import { discoverAuthorClosure } from ${JSON.stringify(join(cwd, "landofile/src/author-dependency-closure.ts"))};
  const appRoot = process.cwd();
  const runner = {
    run: () => Effect.die("Unsupported options must be refused before starting discovery"),
    stream: () => Stream.empty,
    streamWithExit: () => Stream.empty,
  };
  const error = await Effect.runPromise(Effect.flip(discoverAuthorClosure({
    appRoot, tsLayers: [appRoot + "/.lando.ts"], explicitExcludes: [], omittedLayers: [],
  }, runner)));
  await Bun.write(Bun.stdout, JSON.stringify({ reason: error.reason, rule: error.rule }));
`;

let directory: string;
let entry: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "lando-author-policy-"));
  const source = join(directory, "start.ts");
  await Bun.write(source, script);
  const result = await Bun.build({ entrypoints: [source], target: "bun", format: "esm", minify: true });
  const bundle = result.outputs[0];
  if (!result.success || bundle === undefined)
    throw new AggregateError(result.logs, "Could not bundle test driver.");
  entry = join(directory, "start.mjs");
  await Bun.write(entry, bundle);
});
afterAll(() => rm(directory, { recursive: true, force: true }));

test.each([
  { argv: ["--install=force"], options: "", rule: "Bun --install=force" },
  { argv: ["--install", "fallback"], options: "", rule: "Bun --install=fallback" },
  { argv: ["-i"], options: "", rule: "Bun --install=fallback" },
  { argv: [], options: "--install=force", rule: "Bun --install=force" },
  { argv: ["--conditions=custom"], options: "", rule: "Bun --conditions" },
  { argv: ["--tsconfig-override=tsconfig.json"], options: "", rule: "Bun --tsconfig-override" },
])("refuses incompatible Bun startup options from $argv $options", async ({ argv, options, rule }) => {
  const child = Bun.spawn([process.execPath, ...argv, entry], {
    cwd,
    env: { ...process.env, BUN_OPTIONS: options },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  expect({ exitCode, stderr }).toMatchObject({ exitCode: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual({ reason: "unsupported", rule });
});
