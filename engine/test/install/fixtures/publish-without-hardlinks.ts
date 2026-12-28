import { mock } from "bun:test";
import * as native from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";

const [root, scenario] = process.argv.slice(2);
if (root === undefined) throw new Error("Expected the installation root.");
const directory = join(root, "bin");
const live = join(directory, "lando");
const fs = { ...native };

mock.module("node:fs/promises", () => ({
  ...fs,
  link: async (...args: Parameters<typeof fs.link>) => {
    if (args[1] !== live) return fs.link(...args);
    if (scenario === "foreign") await fs.writeFile(live, "foreign");
    throw Object.assign(new Error("Cannot create hard link."), {
      code: scenario === "denied" ? "EACCES" : "EOPNOTSUPP",
    });
  },
}));

const { replaceExecutable } = await import("../../../src/install/replace-executable");
const runner = await import("../../../src/services/process-runner");
await Effect.runPromise(
  replaceExecutable(
    {
      recordFile: join(root, "install", "record.json"),
      pluginsRoot: join(root, "plugins"),
      platform: process.platform,
      arch: process.arch,
    },
    {
      kind: "install",
      defaultDirectory: directory,
      source: join(root, "candidate"),
      version: "4.0.1",
      allowDowngrade: false,
    },
  ).pipe(
    Effect.provide(runner.layer),
    Effect.catchTag("UpdatePermissionError", () =>
      Effect.sync(() => {
        process.exitCode = 2;
      }),
    ),
  ),
);
