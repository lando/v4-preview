import { mock } from "bun:test";
import * as native from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";

const [root, boundary] = process.argv.slice(2);
if (root === undefined || boundary === undefined)
  throw new Error("Expected install root and interruption boundary.");
const live = join(root, "bin", "lando");
const recordFile = join(root, "install", "record.json");
const workspace = join(dirname(live), ".lando-install");
const liveDigest = sha256Hex(new TextEncoder().encode("#!/bin/sh\nprintf '4.0.1\\n'\n"));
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
    if ((boundary === "backup-copy" || boundary === "backup-copy-complete") && args[0] === live) {
      throw Object.assign(new Error("Cannot create hard link."), { code: "EOPNOTSUPP" });
    }
    await fs.link(...args);
    if (boundary === "backup" && args[0] === live) kill();
  },
  open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    const [path, flags] = args;
    if (
      boundary === "backup-copy" &&
      flags === "wx" &&
      typeof path === "string" &&
      path.startsWith(join(workspace, liveDigest))
    ) {
      await handle.writeFile("incomplete backup");
      kill();
    }
    return handle;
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
if (boundary !== "backup-copy-complete") {
  throw new Error(`Replacement returned without reaching ${boundary}.`);
}
