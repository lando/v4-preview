import { dirname } from "node:path";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import type { GlobalConfigSources } from "@lando/engine/services/config";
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
import { builtInMeta } from "../built-in-command-meta";
import { type SetupResult, SetupResultSchema } from "../commands/setup/setup-inputs";
import { runSetupOperation } from "../commands/setup/setup-operation";
import { renderSetupResult } from "../commands/setup/setup-render";
import type { LandoCommandSpec } from "../spec/command-spec";

export { SetupResultSchema } from "../commands/setup/setup-inputs";
export { maybeSelectSetupProvider } from "../commands/setup/setup-provider-selection";
export {
  RootOwnedLandoFilesError,
  SetupStepFailedError,
  ShellProfileIntegrationError,
} from "../commands/setup/setup-steps";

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
    const installDir = dirname(process.execPath);
    return Result.succeed({
      operation: runSetupOperation({ installDir, flags: input.flags }),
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
  formatError: (message, _failure, redactor, rendererMode) =>
    rendererMode === "json"
      ? message
      : `${message}\nLANDO_INSTALL_DIR="${redactor.redactString(dirname(process.execPath))}"`,
};
