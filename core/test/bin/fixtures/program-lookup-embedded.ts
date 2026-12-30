import { openLandoRuntime } from "@lando/core";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";

const cwd = process.argv[2];
if (cwd === undefined) throw new Error("Expected a project directory.");

const output = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const lando = yield* openLandoRuntime({ bootstrap: "minimal" });
      return yield* lando.run(
        ProcessRunner.use((runner) =>
          Effect.all({
            git: runner.run({ cmd: "git", args: ["--version"], cwd }),
            powershell: runner.run({
              cmd: "powershell.exe",
              args: ["-NoProfile", "-NonInteractive", "-Command", "'installed'"],
              cwd,
            }),
          }),
        ),
      );
    }),
  ),
);
console.log(JSON.stringify({ git: output.git.stdout, powershell: output.powershell.stdout }));
