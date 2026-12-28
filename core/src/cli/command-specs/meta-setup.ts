import { configRootFailure } from "@lando/engine/config/roots";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import type { GlobalConfigSources } from "@lando/engine/services/config";
import { PathEnvironmentError } from "@lando/paths/executable";
import type {
  ConfigService,
  Downloader,
  FileSystem,
  InteractionService,
  PathsService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Result } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { CliInvocationContext } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { type SetupResult, SetupResultSchema } from "../commands/setup/setup-inputs";
import { runSetupOperation } from "../commands/setup/setup-operation";
import { renderSetupResult } from "../commands/setup/setup-render";
import { shellenvBinDir, shellenvDataRoot } from "../commands/shellenv";
import type { LandoCommandSpec } from "../spec/command-spec";

export { SetupResultSchema } from "../commands/setup/setup-inputs";
export { maybeSelectSetupProvider } from "../commands/setup/setup-provider-selection";
export {
  RootOwnedLandoFilesError,
  SetupStepFailedError,
  ShellProfileIntegrationError,
} from "../commands/setup/setup-steps";

const setupInstallDir = (context: CliInvocationContext | undefined) =>
  Result.try({
    try: () => shellenvBinDir(shellenvDataRoot(context)),
    catch: (error) => (error instanceof PathEnvironmentError ? error : configRootFailure(error)),
  });

export const setupSpec: LandoCommandSpec<
  SetupResult,
  unknown,
  | ConfigService
  | GlobalConfigSources
  | PathsService
  | RuntimeProviderRegistry
  | HttpClient.HttpClient
  | Downloader
  | InteractionService
  | FileSystem
> = {
  ...builtInMeta("meta:setup"),
  resultSchema: SetupResultSchema,
  run: runSetupOperation,
  render: renderSetupResult,
  prepareExecution: ({ input, context, selections, makeRuntime }) => {
    const installDir = setupInstallDir(context);
    if (Result.isFailure(installDir)) return Result.fail(installDir.failure);
    return Result.succeed({
      operation: runSetupOperation({ installDir: installDir.success, flags: input.flags }),
      runtime: makeRuntime(
        cliRuntimeOptions(
          {
            bootstrap: "provider",
            plugins: { policy: "discovery" },
            logLevel: selections.logLevel,
            renderer: selections.rendererMode,
            // `--no-interactive` makes the whole invocation non-interactive, including elevation.
            ...(input.flags["no-interactive"] === true ? { interaction: "non-interactive" as const } : {}),
          },
          context.env,
          context.coldConfig,
        ),
      ),
    });
  },
  formatError: (message, _failure, redactor, rendererMode, context) => {
    if (rendererMode === "json") return message;
    const installDir = setupInstallDir(context);
    return Result.isSuccess(installDir)
      ? `${message}\nLANDO_INSTALL_DIR="${redactor.redactString(installDir.success)}"`
      : message;
  },
};
