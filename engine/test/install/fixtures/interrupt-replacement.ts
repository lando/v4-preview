import { mock } from "bun:test";
import * as native from "node:fs/promises";
import { dirname, join } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";

const [root, boundary] = process.argv.slice(2);
if (root === undefined || boundary === undefined)
  throw new Error("Expected install root and interruption boundary.");
const live = join(root, "bin", "lando");
const recordFile = join(root, "install", "record.json");
const workspace = join(dirname(live), ".lando-install");
const fs = { ...native };
const kill = () => process.kill(process.pid, "SIGKILL");

mock.module("node:fs/promises", () => ({
  ...fs,
  rename: async (...args: Parameters<typeof fs.rename>) => {
    await fs.rename(...args);
    const [, to] = args;
    if ((boundary === "record" && to === recordFile) || (boundary === "rename" && to === live)) kill();
  },
  link: async (...args: Parameters<typeof fs.link>) => {
    await fs.link(...args);
    if (boundary === "backup" && args[0] === live) kill();
  },
  unlink: async (...args: Parameters<typeof fs.unlink>) => {
    const [path] = args;
    if (boundary === "prune" && typeof path === "string" && dirname(path) === workspace) kill();
    await fs.unlink(...args);
  },
}));

const { replaceExecutable } = await import("../../../src/install/replace-executable");
const runner = await import("../../../src/services/process-runner");
await Effect.runPromise(
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner;
    return yield* replaceExecutable(
      {
        recordFile,
        pluginsRoot: join(root, "plugins"),
        platform: process.platform,
        arch: process.arch,
      },
      {
        kind: "update",
        version: "4.0.2",
        bytes: new TextEncoder().encode("#!/bin/sh\nprintf '4.0.2\\n'\n"),
      },
    ).pipe(
      Effect.provideService(ProcessRunner, {
        ...processRunner,
        run: (input) => {
          if (boundary === "stage" && input.cmd !== live) kill();
          return processRunner.run(input);
        },
      }),
    );
  }).pipe(Effect.provide(runner.layer)),
);
throw new Error(`Replacement returned without reaching ${boundary}.`);
