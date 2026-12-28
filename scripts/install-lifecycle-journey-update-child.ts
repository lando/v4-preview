import { mock } from "bun:test";
import * as native from "node:fs/promises";
import { makeLandoPaths } from "@lando/paths";
import { withLandoInUse } from "@lando/state-store/in-use-lock";
import { Effect } from "effect";
import { LifecycleJourneyError } from "./install-lifecycle-journey-runner.ts";

const [candidate, version, boundary] = process.argv.slice(2);
if (!candidate || !version || (boundary !== "replace" && boundary !== "interrupt")) {
  throw new LifecycleJourneyError("Expected a compiled candidate, its version, and replace or interrupt.");
}
const { installRecordFile, pluginsDir, roots } = makeLandoPaths({});
if (boundary === "interrupt") {
  // Capture the real operation before Bun rewires the module's live exports.
  const fs = { ...native };
  mock.module("node:fs/promises", () => ({
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      await fs.rename(...args);
      if (args[1] === installRecordFile) process.kill(process.pid, "SIGKILL");
    },
  }));
}

const { replaceExecutable } = await import("../engine/src/install/replace-executable.ts");
const { layer } = await import("@lando/engine/services/process-runner");
const outcome = await Effect.runPromise(
  withLandoInUse(
    roots.userDataRoot,
    replaceExecutable(
      {
        recordFile: installRecordFile,
        pluginsRoot: pluginsDir,
        platform: process.platform,
        arch: process.arch,
      },
      { kind: "update", version, bytes: await Bun.file(candidate).bytes() },
    ).pipe(Effect.provide(layer)),
  ),
);
if (boundary !== "replace" || outcome.status !== "updated") {
  throw new LifecycleJourneyError(`Expected ${boundary}, but replacement returned ${outcome.status}.`);
}
