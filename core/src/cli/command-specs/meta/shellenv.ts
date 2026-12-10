import { configRootFailure } from "@lando/engine/config/roots";
import type { ConfigError } from "@lando/sdk/errors";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import {
  ShellenvInstallRecordError,
  normalizeShellenvShell,
  renderShellenv,
  shellenvDataRoot,
} from "../../commands/shellenv";
import type { LandoCommandSpec } from "../../spec/command-base";
import { specFlagsOf, stringFlag } from "../../spec/input-coercion";
import { Flags } from "../../spec/metadata";

/**
 * `lando meta:shellenv` — print shell-profile snippets to add Lando to PATH.
 *
 * **CLI-only** — not exported from `@lando/core/cli`.
 */

export const shellenvShellFromInput = (input: unknown, env?: NodeJS.ProcessEnv) =>
  normalizeShellenvShell(stringFlag(specFlagsOf(input), "shell"), env);

export const shellenvSpec: LandoCommandSpec<string, ShellenvInstallRecordError | ConfigError, never> = {
  resultSchema: Schema.String,
  id: "meta:shellenv",
  summary: "Print shell-profile snippets to integrate Lando into your PATH.",
  description: "Print shell-profile snippets to integrate Lando into your PATH.",
  namespace: "meta",
  topLevelAlias: true,
  bootstrap: "none",
  flags: {
    shell: Flags.string({
      options: ["posix", "powershell", "pwsh", "fish", "csh", "tcsh"],
      description:
        "Snippet syntax; posix covers sh, bash, zsh, and ksh. Defaults to PowerShell on Windows and to the syntax of your $SHELL on other platforms.",
    }),
  },
  run: (input) =>
    Effect.flatMap(CliInvocation, (invocation) =>
      Effect.try({
        try: () =>
          renderShellenv(shellenvShellFromInput(input, invocation.env), shellenvDataRoot(invocation)),
        catch: (error) => {
          if (error instanceof ShellenvInstallRecordError) return error;
          return configRootFailure(error);
        },
      }),
    ),
  render: (result) => (typeof result === "string" ? result : undefined),
};
