import { install } from "@lando/engine/install/operation";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { Effect, Layer } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { InstallResultSchema, installResult, renderInstallResult } from "../commands/install-result";
import { shellenvCurrentExecutablePath } from "../commands/shellenv";
import type { LandoCommandSpec } from "../spec/command-spec";
import { specFlagsOf } from "../spec/input-coercion";

export const installSpec: LandoCommandSpec<typeof InstallResultSchema.Type> = {
  ...builtInMeta("meta:install"),
  resultSchema: InstallResultSchema,
  buildRuntime: () => Layer.empty,
  run: Effect.fn("InstallCommand.run")(function* (input: unknown) {
    const invocation = yield* CliInvocation;
    const flags = specFlagsOf(input);
    const executable = shellenvCurrentExecutablePath();
    const outcome = yield* install({
      ...invocation,
      ...(executable === undefined ? {} : { executable }),
      ...(typeof flags.dir === "string" ? { directory: flags.dir } : {}),
      allowDowngrade: flags["allow-downgrade"] === true,
    }).pipe(Effect.provide(BunProcessRunner.layer));
    const { path, status, version } = outcome;
    if (status === "updated") {
      const { fromVersion } = outcome;
      if (fromVersion === undefined) return yield* Effect.die("Updated Lando without a previous version.");
      return installResult({ path, version, status, fromVersion }, invocation);
    }
    return installResult({ path, version, status }, invocation);
  }),
  render: (result, _input, ctx) => renderInstallResult(result, ctx),
};
