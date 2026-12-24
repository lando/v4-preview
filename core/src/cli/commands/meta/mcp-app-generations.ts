import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { makeAppGenerations } from "@lando/engine/runtime/app-generations";
import type { OperationDiscovery } from "@lando/landofile/operation-discovery";
import type { McpAppGeneration, McpAppGenerationFailure, McpAppGenerationsShape } from "@lando/mcp/apps";
import type { McpAllowPolicy } from "@lando/mcp/catalog";
import { RedactionService } from "@lando/redaction/service";
import { Context, Effect, type Scope } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import type {
  AppGenerationServices,
  GenerationHostServices,
  HostPluginsServices,
  LandoGenerationRuntime,
} from "../../../runtime/layer";
import type { PluginCommandDiagnostic } from "../../plugin-command-diagnostic";
import { projectMcpPluginCommands, retryFailedMcpPluginCommands } from "./mcp-plugins";

export interface McpAppGenerationRecord extends McpAppGeneration {
  readonly diagnostics: ReadonlyArray<PluginCommandDiagnostic>;
}

export interface McpAppGenerations extends McpAppGenerationsShape {
  readonly acquire: (
    cwd: string,
  ) => Effect.Effect<McpAppGenerationRecord, McpAppGenerationFailure, Scope.Scope | OperationDiscovery>;
  readonly appNeutral: McpAppGenerations["acquire"];
}

export const makeMcpAppGenerations = Effect.fnUntraced(function* (input: {
  readonly runtime: LandoGenerationRuntime;
  readonly host: Context.Context<GenerationHostServices>;
  /** The session's authorization; every app's plugin owners are judged by it before they load. */
  readonly policy: McpAllowPolicy;
}) {
  const redaction = Context.get(input.host, RedactionService);
  const sourceEnv = { ...(yield* CliInvocation).env };
  const policy = input.runtime.pluginPolicy;
  const generations = yield* makeAppGenerations<
    GenerationHostServices,
    AppGenerationServices,
    McpAppGenerationRecord,
    McpAppGenerationFailure
  >({
    policy,
    host: input.host,
    build: input.runtime.generation,
    project: Effect.fnUntraced(function* ({ key, context }) {
      const graph = Context.get(context, PluginContributionGraph);
      const redactor = yield* redaction.forProfile("secrets", { sourceEnv });
      const projection = yield* projectMcpPluginCommands(graph, redactor, input.policy);
      return {
        key,
        context: Context.makeUnsafe<unknown>(context.mapUnsafe),
        commands: projection.commands,
        diagnostics: projection.diagnostics,
      } satisfies McpAppGenerationRecord;
    }),
    refresh: Effect.fnUntraced(function* (record: McpAppGenerationRecord) {
      const redactor = yield* redaction.forProfile("secrets", { sourceEnv });
      const commands = yield* retryFailedMcpPluginCommands(
        Context.get(record.context, PluginContributionGraph),
        record.commands,
        redactor,
        input.policy,
      );
      return commands === undefined
        ? record
        : {
            ...record,
            commands,
            diagnostics: [...commands.values()].flatMap((command) =>
              command._tag === "Failed"
                ? command.diagnostic === undefined
                  ? []
                  : [command.diagnostic]
                : (command.diagnostics ?? []),
            ),
          };
    }),
  });
  // Host-keyed calls still receive their own RuntimeCwd at dispatch.
  const appNeutral = yield* makeAppGenerations<
    GenerationHostServices,
    HostPluginsServices,
    McpAppGenerationRecord,
    McpAppGenerationFailure
  >({
    policy: { ...policy, discovery: { ...policy.discovery, app: false } },
    keying: "host",
    host: input.host,
    build: ({ host }) => input.runtime.hostPlugins({ host }),
    project: ({ key, context }) =>
      Effect.succeed({
        key,
        context: Context.makeUnsafe<unknown>(context.mapUnsafe),
        commands: new Map(),
        diagnostics: [],
      }),
    refresh: Effect.succeed,
  });
  return { acquire: generations.acquire, appNeutral: appNeutral.acquire } satisfies McpAppGenerations;
});
