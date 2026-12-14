import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import type { RedactionService } from "@lando/redaction/service";
import type { ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type { ConfigService } from "@lando/sdk/services";
import { Effect, type Layer } from "effect";
import { BuiltInCommandCatalog } from "../built-in-command-catalog-service";
import { builtInMeta } from "../built-in-command-meta";
import {
  dispatchMcpCommand,
  mcpFlagsFromParsed,
  mcpListResult,
  mcpRegistryFromBuiltIns,
} from "../commands/meta/mcp";
import { type McpListResult, McpListResultSchema, renderMcpListResult } from "../commands/meta/mcp-list";
import { extractSpecFlags } from "../spec/command-boundary";
import type { LandoCommandSpec } from "../spec/command-spec";

export const metaMcpSpec: LandoCommandSpec<McpListResult, unknown, BuiltInCommandCatalog | ConfigService> = {
  ...builtInMeta("meta:mcp"),
  resultSchema: McpListResultSchema,
  run: Effect.fn("McpCommand.run")(function* (input: unknown) {
    const catalog = yield* BuiltInCommandCatalog;
    const loaded = yield* Effect.promise(() => catalog.loadAll());
    return yield* mcpListResult(mcpRegistryFromBuiltIns(loaded), mcpFlagsFromParsed(extractSpecFlags(input)));
  }),
  render: (result, _input, ctx) => renderMcpListResult(result, ctx),
  dispatch: async ({
    input,
    snapshot,
    selections,
    context,
    signal,
    makeRuntime,
    makeGenerationRuntime,
    resolveRuntime,
    formatCommandError,
  }) => {
    const flags = mcpFlagsFromParsed(input.flags);
    const commandRuntime = resolveRuntime(
      "meta:mcp",
      "plugins",
      makeRuntime(
        cliRuntimeOptions(
          {
            bootstrap: "plugins",
            plugins: { policy: "discovery" },
            logLevel: selections.logLevel,
            renderer: selections.rendererMode,
          },
          context.env,
          context.coldConfig,
        ),
      ),
      context,
      selections,
    ) as unknown as Layer.Layer<
      ConfigService | RedactionService | BuiltInCommandCatalog,
      ConfigError | LandoRuntimeBootstrapError
    >;
    const sessionRuntime = makeGenerationRuntime(
      cliRuntimeOptions(
        {
          bootstrap: "app",
          plugins: { policy: "discovery" },
          interaction: "non-interactive",
          logLevel: selections.logLevel,
          renderer: selections.rendererMode,
        },
        context.env,
      ),
      context,
    );
    return dispatchMcpCommand({
      context,
      flags,
      ...(signal === undefined ? {} : { signal }),
      commandRuntime,
      sessionRuntime,
      selections,
      invocation: snapshot,
      formatError: (failure, redactor) =>
        formatCommandError(failure, "meta:mcp", redactor, context, false, selections.rendererMode),
    });
  },
};
