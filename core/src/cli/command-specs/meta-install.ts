import { install } from "@lando/engine/install/operation";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { Effect, Layer, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import {
  defaultShellenvShell,
  shellenvActivation,
  shellenvCurrentExecutablePath,
} from "../commands/shellenv";
import type { LandoCommandSpec } from "../spec/command-spec";
import { specFlagsOf } from "../spec/input-coercion";

const InstallResult = Schema.Struct({
  status: Schema.Literals(["installed", "updated", "unchanged"]),
  path: Schema.String,
  version: Schema.String,
  nextCommands: Schema.Array(Schema.String),
});

export const installSpec: LandoCommandSpec<typeof InstallResult.Type> = {
  ...builtInMeta("meta:install"),
  resultSchema: InstallResult,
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
    return {
      path: outcome.path,
      version: outcome.version,
      status: outcome.status,
      nextCommands: [
        shellenvActivation(defaultShellenvShell(process.platform, invocation.env), outcome.path),
        "lando setup",
      ],
    };
  }),
  render: (result) =>
    `${result.status}: Lando ${result.version} at ${result.path}\n\n${result.nextCommands.join("\n")}`,
};
