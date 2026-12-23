/**
 * `meta:mcp` (`lando mcp`) command logic.
 *
 * Two modes share one option/validation core:
 *   - `--list` projects the effective tool catalog (id, summary, source of
 *     allowance) as a normal machine-output result (`McpListResult`).
 *   - serve mode runs the long-running stdio MCP server: it constructs
 *     the MCP service layer lazily, drives `McpService.serve` over Effect's
 *     stdio server, and emits no command-result envelope, preserving
 *     the MCP protocol stream.
 *
 * Built-in entries are injected so this module stays out of the command-graph
 * import cycle.
 */

import { AppPlanCacheDrainBudget } from "@lando/engine/cache/service";
import { withoutProviderSelectionScope } from "@lando/engine/providers/selection-cache";
import { RuntimeShutdownSignal } from "@lando/engine/runtime/interrupt";
import { MCP_DEFAULT_ALLOWLIST } from "@lando/mcp/generated-allowlist";
import { McpRuntimeConfig, type McpRuntimeConfigShape, McpService } from "@lando/mcp/service";
import { mcpServeStartupError } from "@lando/mcp/stdio-limits";
import type { RedactionService } from "@lando/redaction/service";
import * as RendererStdio from "@lando/renderer/stdio";
import type {
  ConfigError,
  LandoRuntimeBootstrapError,
  McpToolInputError,
  McpTransportError,
} from "@lando/sdk/errors";
import type { McpConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Exit, type Layer, type Result } from "effect";
import { serviceLayer } from "../../../mcp-command-executor";
import { resources } from "../../../mcp-resources";
import { CliInvocation, type CliInvocationContext } from "../../../runtime/invocation-context";
import type { LandoGenerationRuntime } from "../../../runtime/layer";
import { BuiltInCommandCatalog } from "../../built-in-command-catalog-service";
import type { CliInvocationSnapshot } from "../../command-lifecycle";
import type { CliOutputSelection } from "../../invocation-selections";
import { withDispatcherSelectionFlags } from "../../invocation-summary";
import { runWithRendererHandling } from "../../renderer-boundary";
import type { McpAppGenerations } from "./mcp-app-generations";
import { type McpListResult, McpListResultSchema, renderMcpListResult } from "./mcp-list";
import { listMcpCatalog } from "./mcp-list-catalog";
import {
  MCP_BUILT_IN_COMMAND_FACTS,
  type McpCommandRegistry,
  type ResolvedMcpOptions,
  knownIdsOf,
  mcpRegistryFromBuiltIns,
  validateMcpAllowlistIds,
} from "./mcp-registry";
import { openMcpSession, sessionAppRegistry } from "./mcp-session";
import { readMcpToolingCatalog } from "./mcp-tooling-catalog";

export {
  type McpCommandRegistry,
  type ResolvedMcpOptions,
  mcpRegistryFromBuiltIns,
  mcpRegistryWithToolingEntries,
  validateMcpAllowlistIds,
} from "./mcp-registry";

export interface McpCommandFlags {
  readonly allow?: ReadonlyArray<string> | undefined;
  readonly deny?: ReadonlyArray<string> | undefined;
  readonly tooling?: boolean | undefined;
  readonly list?: boolean | undefined;
}

export { classifyMcpServeStartup } from "@lando/mcp/stdio-limits";

const parsedStringArray = (value: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return strings.length === 0 ? undefined : strings;
};

export const mcpFlagsFromParsed = (flags: Record<string, unknown>): McpCommandFlags => {
  const allow = parsedStringArray(flags.allow);
  const deny = parsedStringArray(flags.deny);
  return {
    ...(allow === undefined ? {} : { allow }),
    ...(deny === undefined ? {} : { deny }),
    tooling: flags.tooling === true,
    list: flags.list === true,
  };
};

/**
 * Compose CLI flags with global `mcp.*` config. Deny is unioned here and wins
 * over allow downstream in `computeEffectiveAllowlist`; tooling is `true` when
 * either the flag or the config enables it.
 */
export const resolveMcpOptions = (
  flags: McpCommandFlags,
  config: McpConfig | undefined,
): ResolvedMcpOptions => ({
  allow: [...(config?.allow ?? []), ...(flags.allow ?? [])],
  deny: [...(config?.deny ?? []), ...(flags.deny ?? [])],
  tooling: (config?.tooling ?? false) || flags.tooling === true,
  ...(config?.maxConcurrent === undefined ? {} : { maxConcurrent: config.maxConcurrent }),
});

const toolingEnabled = Effect.fnUntraced(function* (flags: McpCommandFlags) {
  const config = yield* Effect.flatMap(ConfigService, (service) => service.get("mcp"));
  return resolveMcpOptions(flags, config).tooling;
});

const resolveOptions = Effect.fnUntraced(function* (
  registry: McpCommandRegistry,
  flags: McpCommandFlags,
): Effect.fn.Return<
  { readonly options: ResolvedMcpOptions; readonly pending: ReadonlyArray<string> },
  McpToolInputError,
  ConfigService
> {
  const config = yield* Effect.flatMap(ConfigService, (service) => service.get("mcp"));
  const options = resolveMcpOptions(flags, config);
  const pending = yield* validateMcpAllowlistIds(options, knownIdsOf(registry));
  return { options, pending };
});

export const buildMcpRuntimeConfig = (
  registry: McpCommandRegistry,
  apps: McpAppGenerations,
  invocation: Pick<CliInvocationContext, "env" | "cwd">,
): McpRuntimeConfigShape => ({
  env: { ...invocation.env },
  cwd: invocation.cwd,
  builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
  commandEntries: registry.commandEntries,
  ...(registry.toolingEntries === undefined ? {} : { toolingEntries: registry.toolingEntries }),
  ...(registry.toolingUnavailable === undefined ? {} : { toolingUnavailable: registry.toolingUnavailable }),
  ...(registry.toolingClaims === undefined ? {} : { toolingClaims: registry.toolingClaims }),
  toolingCatalog: readMcpToolingCatalog,
  // Per-app owners are authorized against the reviewed defaults by their own provenance.
  defaultAllowlist: MCP_DEFAULT_ALLOWLIST,
  resources,
  apps: Effect.succeed(apps),
});

export const mcpListResult = Effect.fn("Mcp.list")(function* (
  registry: McpCommandRegistry,
  flags: McpCommandFlags,
): Effect.fn.Return<McpListResult, McpToolInputError, ConfigService> {
  const { options, pending } = yield* resolveOptions(registry, flags);
  return yield* listMcpCatalog(registry, options, pending);
});

/**
 * Serve MCP over stdio until the transport closes (stdin EOF). Constructs
 * the MCP service layer lazily, computes the catalog for `tools/list`, and runs the
 * dispatch loop. Emits no command-result envelope on the protocol stream;
 * startup validation failures still surface as one failure envelope.
 */
export const serveMcp = Effect.fn("Mcp.serve")(function* (
  registry: McpCommandRegistry,
  flags: McpCommandFlags,
  apps: McpAppGenerations,
): Effect.fn.Return<void, McpToolInputError | McpTransportError, ConfigService | RedactionService> {
  const { options } = yield* resolveOptions(registry, flags);
  const runtimeConfig = buildMcpRuntimeConfig(
    {
      ...registry,
      // Session-wide owners only: plugin owners come from each call's app generation.
      commandEntries: registry.commandEntries.filter((entry) => entry.plugin === undefined),
    },
    apps,
    yield* CliInvocation,
  );
  const catalogOptions = {
    allow: options.allow,
    deny: options.deny,
    tooling: options.tooling,
  };
  yield* Effect.gen(function* () {
    const service = yield* McpService;
    yield* service
      .serve({
        transport: "stdio",
        cwd: (yield* CliInvocation).cwd,
        ...catalogOptions,
        ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
      })
      .pipe(Effect.provide(RendererStdio.layer));
  }).pipe(
    Effect.scoped,
    Effect.provide(serviceLayer),
    Effect.provideService(McpRuntimeConfig, runtimeConfig),
  );
});

export const dispatchMcpCommand = async (params: {
  readonly context: CliInvocationContext;
  readonly flags: McpCommandFlags;
  readonly signal?: AbortSignal;
  readonly commandRuntime: Layer.Layer<
    ConfigService | RedactionService | BuiltInCommandCatalog,
    ConfigError | LandoRuntimeBootstrapError
  >;
  /** The retained host runtime and the per-app generation factory every tool call builds from. */
  readonly sessionRuntime: Result.Result<LandoGenerationRuntime, LandoRuntimeBootstrapError>;
  readonly selections: CliOutputSelection;
  readonly invocation: CliInvocationSnapshot;
  readonly formatError: (
    failure: import("@lando/sdk/command-result").ProjectedFailure,
    redactor: import("@lando/sdk/secrets").Redactor,
  ) => string;
}): Promise<void> => {
  let exitCode: number | undefined;
  const setExitCode = (code: number): void => {
    exitCode = code;
    params.context.setExitCode(code);
  };
  const { rendererMode, resultFormat, projectResultKeys, jqExpression } = params.selections;
  if (params.flags.list === true) {
    const listEffect = Effect.gen(function* () {
      const catalog = yield* BuiltInCommandCatalog;
      const builtIns = mcpRegistryFromBuiltIns(yield* Effect.promise(() => catalog.loadAll()));
      const tooling = yield* toolingEnabled(params.flags);
      const session = yield* openMcpSession(params.sessionRuntime);
      const registry = yield* sessionAppRegistry(builtIns, session, tooling);
      return yield* mcpListResult(registry, params.flags);
    }).pipe(Effect.scoped, Effect.provideService(RuntimeShutdownSignal, params.signal));
    return runWithRendererHandling(listEffect, {
      setExitCode,
      context: params.context,
      runtime: params.commandRuntime,
      rendererMode,
      resultFormat,
      ...(projectResultKeys === undefined ? {} : { projectResultKeys }),
      ...(jqExpression === undefined ? {} : { jqExpression }),
      command: "meta:mcp",
      invocation: withDispatcherSelectionFlags(params.invocation, params.selections),
      resultSchema: McpListResultSchema,
      render: renderMcpListResult,
      formatError: params.formatError,
      formatErrorAlreadyRedacted: true,
    });
  }

  const startupError = mcpServeStartupError(resultFormat);
  const serveEffect =
    startupError === undefined
      ? Effect.gen(function* () {
          const catalog = yield* BuiltInCommandCatalog;
          const builtIns = mcpRegistryFromBuiltIns(yield* Effect.promise(() => catalog.loadAll()));
          const tooling = yield* toolingEnabled(params.flags);
          const session = yield* openMcpSession(params.sessionRuntime);
          // A session app that cannot build still serves built-ins; its calls report the failure.
          const sessionApp = yield* Effect.exit(sessionAppRegistry(builtIns, session, tooling));
          const registry = Exit.isSuccess(sessionApp) ? sessionApp.value : builtIns;
          yield* serveMcp(registry, params.flags, session.apps);
        }).pipe(
          Effect.scoped,
          Effect.provideService(RuntimeShutdownSignal, params.signal),
          // Leave clients time to reap the server after stdin EOF, even if a cache write stalls.
          Effect.provideService(AppPlanCacheDrainBudget, "2 seconds"),
          // Resource reads and catalog refreshes share this fiber's context for the whole session.
          withoutProviderSelectionScope,
        )
      : Effect.fail(startupError);
  const signal = params.signal;
  const interrupted =
    signal === undefined
      ? Effect.never
      : Effect.callback<never>((resume) => {
          const abort = () => resume(Effect.interrupt);
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
          return Effect.sync(() => signal.removeEventListener("abort", abort));
        });
  await runWithRendererHandling(Effect.raceFirst(interrupted, serveEffect), {
    setExitCode,
    context: params.context,
    runtime: params.commandRuntime,
    rendererMode,
    resultFormat: "text",
    command: "meta:mcp",
    invocation: withDispatcherSelectionFlags(params.invocation, params.selections),
    resultSchema: McpListResultSchema,
    suppressInterruptionDiagnostics: true,
    render: () => undefined,
    formatError: params.formatError,
    formatErrorAlreadyRedacted: true,
  });
  if (signal?.aborted && (exitCode === undefined || exitCode === 0)) {
    setExitCode(signal.reason === "SIGTERM" ? 143 : 130);
  }
};
