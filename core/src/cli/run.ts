import { HOST_PROXY_WORKER_COMMAND } from "@lando/engine/subsystems/host-proxy/worker";
import { AGENT_RELAY_WORKER_COMMAND } from "@lando/engine/subsystems/ssh-agent/worker-protocol";
import { type DiscoveryOperation, runDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import { type ColdConfigSnapshot, acquireColdConfig } from "@lando/paths";
import { ToolingInputError } from "@lando/sdk/errors";
import { Effect, Layer } from "effect";
import { type CliInvocationContext, processInvocationContext } from "../runtime/invocation-context";
import { rejectBuiltInCliInput } from "./built-in-cli-validation";
import { notImplementedErrorForCommand, resolveBuiltInCommand } from "./built-in-command-registry";
import { hostProxyAliasPolicy } from "./built-in-help-names";
import { runMetaVersion } from "./cli-adapters/meta-plugin";
import { isHelpTopic } from "./cold-help-rows";
import { commandRequestsPayloadStdout } from "./command-stdout-request";
import type { CommandTokens } from "./command-tokens";
import { flagDefinitionsForCommand } from "./compiled-argv";
import { COMPILED_DECODER_ASTS } from "./compiled-decoder-targets";
import { printToolingHelp } from "./compiled-help";
import { compiledCommandInputFromArgv } from "./compiled-input";
import {
  activeRendererMode,
  activeResultFormat,
  commandErrorMessage,
  emitDiagnosticLine,
  emitJsonListModeIfRequested,
  resetActiveCommandInvocation,
  runCompiledCommand,
  setActiveCommandId,
} from "./compiled-runtime";
import { type AliasPolicyFailure, type ConfigCliGlobals, readConfigCliGlobals } from "./config-cli-globals";
import {
  type ToolingSelectionOwnership,
  renderAliasResolutionFailure,
  routeResolvedTooling,
} from "./dynamic-tooling";
import { applyFailureOutputMode } from "./failure-output";
import { isEnvelopeResultFormat } from "./format-flags";
import { install as installCompiledDecoders } from "./generated/compiled-decoders.mjs";
import { HOST_PROXY_RUNLANDO_ALLOWLIST } from "./generated/host-proxy-allowlist";
import { printAllHelp, printHelpCatalogPage, printRootHelpPage } from "./help-pages";
import {
  HOST_PROXY_CALL_COMMAND,
  type HostProxyLandoCall,
  assertHostProxyAppContext,
  hostProxyCallCwd,
  hostProxyDenied,
} from "./host-proxy/call-context";
import { runHostProxyCallProcess } from "./host-proxy/call-runtime";
import { runHostProxyWorkerProcess } from "./host-proxy/worker-runtime";
import {
  type InvocationHead,
  possiblePayloadStdout,
  resolveInvocationHead,
  splitInvocation,
} from "./invocation";
import { inferFailurePayloadStdout, renderInvocationFailure } from "./invocation-failure";
import { resolveInvocationOwner } from "./invocation-owner";
import { type InvocationOwner, ownerPolicy } from "./invocation-owner-policy";
import {
  type PayloadStdoutIntent,
  applyInvocationSelections,
  lastFormatFlag,
  rejectJsonControlConflicts,
} from "./invocation-selections";
import { currentInvocationSession, withInvocationSession } from "./invocation-session-state";
import { matchLandoFlag } from "./lando-flags";
import { runNativeOnlyBuiltIn } from "./native-only-built-in-adapters";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import { tryPluginCommandHelp } from "./plugin-command-help";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import { setActiveLogLevel } from "./renderer-mode-state";
import { rejectUnsupportedResultFormat } from "./result-format-guard";
import { runBuiltInCommand } from "./run-built-in-command";
import { dispatchHelpTarget, rejectUnknownHelpFlags } from "./run-help";
import { dispatchPluginUnavailable, tryPluginOwnedCommand } from "./run-plugin-owned-command";
import { renderPreCommandFailure } from "./spec/command-boundary";
import { refuseToolingInvocation } from "./tooling-refusal";
import type { BuiltInReach } from "./tooling-route";
import { toolingRouteFailure, toolingVersionRequested } from "./tooling-router";
import { unavailableToolingError } from "./tooling-unavailable";
import { setActiveTrace } from "./trace-selection";
import { aliasPolicyFailureError, unknownCommandError } from "./unknown-command-error";

export { normalizeCompiledCommandArgv } from "./compiled-normalize";
export { compiledCommandInputFromArgv };

const failUnknownCommand = async (
  argv: ReadonlyArray<string>,
  catalog: PluginCommandCatalog,
  suggest = true,
  context?: CliInvocationContext,
) => {
  setActiveCommandId("cli:unknown-command");
  return renderPreCommandFailure({
    ...(context === undefined ? {} : { context }),
    commandId: "cli:unknown-command",
    error: unknownCommandError(argv[0] ?? "", suggest ? await catalog.unknownCommandGuidance(argv) : {}),
    rendererMode: activeRendererMode(),
    resultFormat: activeResultFormat(),
    usage: true,
  });
};

// Help and listing paths stay free of bundled plugin modules; command dispatch registers them before building a runtime.
const registerBundledPlugins = () => import("../runtime/bundled-plugins");

/** The command id host-proxy denial names: the first token that is not one of Lando's selection flags. */
const hostProxyDenyToken = (argv: ReadonlyArray<string>): string => {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    const match = matchLandoFlag(token, argv[index + 1]);
    if (match !== undefined && match.flag.role === "selection") {
      index += match.consumed;
      continue;
    }
    return token;
  }
  return "cli:unknown";
};

/** Declared commands answer exactly; any other routed owner never borrows the command word's static declaration. */
const routedPayloadStdout = (
  owner: InvocationOwner,
  tokens: CommandTokens,
  argv: ReadonlyArray<string>,
  head: InvocationHead,
  inferStdout: () => Promise<boolean>,
): PayloadStdoutIntent => {
  switch (owner.kind) {
    case "built-in":
      return commandRequestsPayloadStdout(
        owner.entry.spec,
        tokens,
        flagDefinitionsForCommand(owner.entry.spec),
      );
    case "plugin":
      return commandRequestsPayloadStdout(owner.row.spec, tokens, pluginFlagDefinitions(owner.row.spec));
    case "plugin-unloaded":
      return inferStdout;
    case "none":
    case "help":
    case "tooling":
    case "cache-miss":
    case "alias-disabled":
    case "route-failure":
    case "unknown":
      return possiblePayloadStdout(argv, head);
    default:
      return owner satisfies never;
  }
};

interface CompiledInvocation {
  readonly signal: AbortSignal | undefined;
  readonly hostProxy: HostProxyLandoCall | undefined;
  readonly context: CliInvocationContext;
  /** Global settings the entry already read for this invocation; read here when absent. */
  readonly configGlobals?: ConfigCliGlobals | undefined;
}

const runCompiledCli = async (
  rawArgv: ReadonlyArray<string>,
  invocation: CompiledInvocation,
): Promise<void> => {
  const { signal, hostProxy, context } = invocation;
  if (signal?.aborted) return;
  installCompiledDecoders(COMPILED_DECODER_ASTS);
  if (hostProxy !== undefined && rawArgv.some((arg) => arg.startsWith("__internal:")))
    throw hostProxyDenied("cli:internal");
  if (hostProxy === undefined && rawArgv[0] === HOST_PROXY_CALL_COMMAND) {
    await runHostProxyCallProcess(async (call, callSignal) => {
      switch (call.operation) {
        case "runLando":
          await runCli({ argv: call.argv, rootUrl: "", signal: callSignal, hostProxy: call, context });
          return;
        case "openUrl":
        case "openPath": {
          const { runHostProxyOpenProcess } = await import("./host-proxy/call-open");
          await runHostProxyOpenProcess(call, callSignal, context);
          return;
        }
        default: {
          const exhaustive: never = call;
          return exhaustive;
        }
      }
    }, context);
    return;
  }
  if (rawArgv[0] === AGENT_RELAY_WORKER_COMMAND) {
    setActiveLogLevel("none");
    const { runAgentRelayWorkerProcess } = await import("./agent-relay/worker-runtime");
    await runAgentRelayWorkerProcess({ context });
    return;
  }
  if (rawArgv[0] === HOST_PROXY_WORKER_COMMAND) {
    setActiveLogLevel("none");
    await runHostProxyWorkerProcess(context);
    return;
  }

  setActiveTrace(undefined);
  const configGlobals =
    invocation.configGlobals ?? (await readConfigCliGlobals(context.env, context.coldConfig));
  // One global alias policy per invocation: routing, help, and plugin rows all read it from here.
  const catalog = createPluginCommandCatalog({
    signal,
    context,
    globalAliasPolicy: configGlobals.commandAliases,
    aliasPolicyFailure: configGlobals.aliasPolicyFailure,
  });
  const head = resolveInvocationHead(rawArgv);
  const inferStdout = () => inferFailurePayloadStdout(rawArgv, head);
  const owner = await resolveInvocationOwner({
    head,
    rawArgv,
    catalog,
    context,
    hostProxy: hostProxy !== undefined,
    configRenderer: configGlobals.renderer,
    ...(signal === undefined ? {} : { signal }),
    precheckLeadingFlags: (globals) =>
      applyInvocationSelections(globals, context, configGlobals, {
        protocolStdout: false,
        commandAbsent: false,
        payloadStdout: inferStdout,
        diagnosticOutputArgv: async () =>
          (await import("./failure-payload-stdout")).staticCommandTailGlobals(rawArgv, head),
      }),
  });
  if (owner === "handled") return;

  const policy = ownerPolicy(owner);
  const split = splitInvocation(rawArgv, head, policy);
  const tokens = split.command;
  const failureGlobals =
    owner.kind === "plugin-unloaded" ? [...split.globals, ...tokens.argv] : split.globals;
  const refusedTooling = owner.kind === "tooling" ? owner.refusal : undefined;
  const payloadStdoutIntent = routedPayloadStdout(owner, tokens, rawArgv, head, inferStdout);
  const failureOutput = {
    globals: refusedTooling === undefined ? split.globals : head.headGlobals,
    outputArgv: failureGlobals,
    configRenderer: configGlobals.renderer,
    ...(typeof payloadStdoutIntent === "boolean" ? { payloadStdout: payloadStdoutIntent } : {}),
  };
  currentInvocationSession().failureOutput = failureOutput;
  if (owner.kind === "tooling" && refusedTooling !== undefined) {
    await refuseToolingInvocation({
      route: owner.route,
      refusal: refusedTooling,
      head,
      rawArgv,
      context,
      configGlobals,
    });
    return;
  }
  const toolingTaskName = owner.kind === "tooling" ? owner.route.names.primary : undefined;
  let toolingOwnership: { readonly taskName: string } | undefined;
  if (owner.kind === "tooling" && toolingTaskName !== undefined) {
    switch (owner.route.availability._tag) {
      case "Ready":
        if (owner.route.availability.wrapper !== true) toolingOwnership = { taskName: toolingTaskName };
        break;
      case "Disabled":
      case "Unavailable":
        break;
      default:
        return owner.route.availability satisfies never;
    }
  }
  const commandAbsent = owner.kind === "none" && tokens.argv.length === 0 && split.controls.length === 0;
  if (
    await applyInvocationSelections(split.globals, context, configGlobals, {
      protocolStdout: owner.kind === "built-in" && owner.entry.spec.id === "meta:mcp",
      commandAbsent,
      payloadStdout: payloadStdoutIntent,
      ...(toolingOwnership === undefined ? {} : { ownership: toolingOwnership }),
    })
  )
    return;

  const answerLandoVersion = async (): Promise<void> => {
    if (hostProxy !== undefined) throw hostProxyDenied("meta:version");
    const versionSpec = resolveBuiltInCommand("meta:version")?.spec;
    if (await rejectUnsupportedResultFormat("meta:version", versionSpec, { context })) return;
    if (await emitJsonListModeIfRequested(versionSpec?.resultSchema, context)) return;
    if (signal?.aborted) return;
    await runMetaVersion(context);
  };

  if (owner.kind === "help") {
    // Help produces only text, json, and yaml; table and ndjson are refused with exit 2.
    if (await rejectUnsupportedResultFormat("cli:help", {}, { context })) return;
    if (hostProxy !== undefined) {
      const target = tokens.argv.find((arg) => !arg.startsWith("-"));
      if (target === undefined || tokens.argv.includes("--all")) throw hostProxyDenied("cli:help");
      const targetIndex = tokens.argv.indexOf(target);
      await runCompiledCli(
        [...split.globals, target, "--help", ...tokens.argv.slice(targetIndex + 1), ...split.controls],
        { ...invocation, configGlobals },
      );
      return;
    }
    if (await rejectUnknownHelpFlags([...tokens.argv, ...split.controls], context)) return;
    const target = tokens.argv.find((arg) => !arg.startsWith("-"));
    if (target !== undefined && !tokens.argv.includes("--all")) {
      await dispatchHelpTarget(target, catalog, signal);
      return;
    }
    if (isEnvelopeResultFormat(activeResultFormat())) {
      setActiveCommandId("cli:help");
      await printHelpCatalogPage(catalog);
      return;
    }
    if (tokens.argv.includes("--all")) {
      await printAllHelp(catalog);
      return;
    }
    await printRootHelpPage(catalog);
    return;
  }

  if (await rejectJsonControlConflicts(context, payloadStdoutIntent)) return;

  if (hostProxy === undefined && split.help && head.commandId !== undefined && isHelpTopic(head.commandId)) {
    await dispatchHelpTarget(head.commandId, catalog, signal);
    return;
  }

  if (owner.kind === "route-failure") {
    await renderAliasResolutionFailure(owner.failure, context);
    return;
  }

  // Host-proxy admission for everything else: only an allowlisted built-in may
  // proceed, decided before help, version, or unknown-command handling.
  if (hostProxy !== undefined) {
    const canonical = owner.kind === "built-in" ? owner.entry.spec.id : undefined;
    if (canonical === undefined || !HOST_PROXY_RUNLANDO_ALLOWLIST.includes(canonical)) {
      throw hostProxyDenied(canonical ?? hostProxyDenyToken(rawArgv));
    }
    await assertHostProxyAppContext(hostProxy, context.cwd);
  }

  if (signal?.aborted) return;

  const failUnknown = (argv: ReadonlyArray<string>, suggest = true) =>
    failUnknownCommand(argv, catalog, suggest, context);
  // A token nothing owns while the global alias policy is unknown: the alias the user meant never registered.
  const failAliasPolicy = async (failure: AliasPolicyFailure) => {
    setActiveCommandId("cli:unknown-command");
    await renderPreCommandFailure({
      context,
      commandId: "cli:unknown-command",
      error: aliasPolicyFailureError(failure),
      rendererMode: activeRendererMode(),
      resultFormat: activeResultFormat(),
    });
  };

  const runBuiltInOwner = async (owner: Extract<InvocationOwner, { kind: "built-in" }>): Promise<void> => {
    const { entry } = owner;
    // A host-proxy call never reads the Landofile, so help names the built-in by the index's policy.
    const helpReach = async (): Promise<BuiltInReach> =>
      hostProxy === undefined || owner.routedPolicy !== undefined
        ? owner
        : { ...owner, routedPolicy: await hostProxyAliasPolicy(context, catalog.globalAliasPolicy) };
    if (entry.spec.id === "meta:mcp") {
      const terminator = tokens.argv.indexOf("--");
      const beforeTerminator = terminator === -1 ? tokens.argv : tokens.argv.slice(0, terminator);
      if (!beforeTerminator.includes("--list")) setActiveLogLevel("none");
    }
    // `bun` and `x` own their tail, so a lone help spelling there is Lando's.
    if (policy.tail === "all") {
      const tail = tokens.argv.slice(tokens.tailStart);
      const separator = tail.indexOf("--");
      const beforeSeparator = separator === -1 ? tail : tail.slice(0, separator);
      if (beforeSeparator.length > 0 && beforeSeparator.every((arg) => arg === "-h" || arg === "--help")) {
        await dispatchHelpTarget(entry.spec.id, catalog, signal, await helpReach());
        return;
      }
    }
    if (split.help) {
      await dispatchHelpTarget(entry.spec.id, catalog, signal, await helpReach());
      return;
    }
    if (split.version) {
      await answerLandoVersion();
      return;
    }
    setActiveCommandId(entry.spec.id);
    resetActiveCommandInvocation(entry.spec.id, tokens.argv, { context });
    // Before flag validation and before --json key listing: an unsupported
    // format must not be laundered into a successful listing.
    if (await rejectUnsupportedResultFormat(entry.spec.id, entry.spec, { context })) return;
    if (
      await rejectBuiltInCliInput({
        spec: entry.spec,
        tokens,
        context,
        commandTail: policy.tail === "command",
      })
    )
      return;
    if (await emitJsonListModeIfRequested(entry.spec.resultSchema, context)) return;
    if (entry.status.kind === "deferred") {
      const error = notImplementedErrorForCommand(entry.spec.id);
      if (isEnvelopeResultFormat(activeResultFormat())) {
        await runCompiledCommand(Effect.fail(error), Layer.empty, () => undefined, { context });
        return;
      }
      await emitDiagnosticLine(
        commandErrorMessage({ error, additionalErrors: [] }, entry.spec.id, undefined, context),
        context,
      );
      context.setExitCode(1);
      return;
    }
    await registerBundledPlugins();
    if (entry.status.kind === "embedding-exempt") {
      await runNativeOnlyBuiltIn(entry, tokens, signal, context);
      return;
    }
    await runBuiltInCommand(entry, tokens, signal, hostProxy, context);
  };

  switch (owner.kind) {
    case "none": {
      const separator = tokens.argv.indexOf("--");
      const beforeSeparator = separator === -1 ? tokens.argv : tokens.argv.slice(0, separator);
      if (split.help) {
        const target = beforeSeparator.find((arg) => !arg.startsWith("-"));
        if (target === undefined) {
          if (beforeSeparator.includes("--all")) {
            if (await rejectUnknownHelpFlags([...tokens.argv, ...split.controls], context)) return;
            await printAllHelp(catalog);
            return;
          }
          await printRootHelpPage(catalog);
          return;
        }
        await dispatchHelpTarget(target, catalog, signal);
        return;
      }
      if (split.version) {
        await answerLandoVersion();
        return;
      }
      if (beforeSeparator.length === 0) {
        await printRootHelpPage(catalog);
        return;
      }
      await failUnknown(tokens.argv);
      return;
    }
    case "built-in":
      await runBuiltInOwner(owner);
      return;
    case "tooling": {
      const route = owner.route;
      if (split.help) {
        const unavailable = await Effect.runPromise(unavailableToolingError(route));
        if (unavailable !== undefined)
          await renderAliasResolutionFailure(unavailable, context, route.commandId);
        else
          await printToolingHelp(
            {
              ...route,
              id: route.commandId,
              ...(route._tag === "bun-script" ? { source: route._tag } : {}),
            },
            route,
            context,
          );
        return;
      }
      if (toolingVersionRequested(route, tokens.argv)) {
        const unavailable = await Effect.runPromise(unavailableToolingError(route));
        if (unavailable !== undefined) {
          await renderAliasResolutionFailure(unavailable, context, route.commandId);
          return;
        }
        const name = toolingTaskName ?? route.commandId;
        await renderPreCommandFailure({
          context,
          commandId: route.commandId,
          error: new ToolingInputError({
            tool: route.commandId,
            field: "version",
            message: `\`lando ${name}\` is a project task and has no version of its own.`,
            remediation: `Run \`lando version\` for Lando's version, or \`lando ${name} -- --version\` to pass --version to the task.`,
          }),
          rendererMode: activeRendererMode(),
          resultFormat: activeResultFormat(),
          usage: true,
        });
        return;
      }
      const format = lastFormatFlag(split.globalsAfterName);
      const formatAfterName = format === undefined ? {} : { format };
      const ownership: ToolingSelectionOwnership | undefined =
        toolingOwnership === undefined ? undefined : { ...toolingOwnership, ...formatAfterName };
      await routeResolvedTooling(route, tokens.argv, {
        ...(signal === undefined ? {} : { signal }),
        context,
        ...(ownership === undefined ? {} : { ownership }),
      });
      return;
    }
    case "plugin": {
      if (split.help) {
        await tryPluginCommandHelp(owner.token, catalog, owner.resolution);
        return;
      }
      if (split.version) {
        await answerLandoVersion();
        return;
      }
      await tryPluginOwnedCommand(owner.token, owner.row, tokens, signal, catalog);
      return;
    }
    case "plugin-unloaded": {
      const output = applyFailureOutputMode(rawArgv, context.env);
      const payloadStdout = output.rendererMode === "json" && (await inferStdout());
      currentInvocationSession().failureOutput = { ...failureOutput, payloadStdout };
      // Discovery failed on the config the alias policy comes from: config loading's error says more.
      if ("unavailable" in owner.row && catalog.aliasPolicyFailure?._tag === "unreadable") {
        await failAliasPolicy(catalog.aliasPolicyFailure);
        return;
      }
      const outcome = await dispatchPluginUnavailable({
        token: owner.token,
        row: owner.row,
        tokens,
        catalog,
        payloadStdout,
      });
      if (outcome === "unknown") await failUnknown([owner.token, ...tokens.argv]);
      return;
    }
    case "cache-miss": {
      const route = owner.route;
      if (!owner.token.startsWith("app:")) {
        if (split.help) {
          await dispatchHelpTarget(owner.token, catalog, signal);
          return;
        }
        const hint = await catalog.remediation(owner.token);
        if (hint !== undefined) {
          await renderPreCommandFailure({
            context,
            commandId: route.commandId,
            error: toolingRouteFailure(route, hint),
            rendererMode: activeRendererMode(),
            resultFormat: activeResultFormat(),
          });
          return;
        }
      }
      await routeResolvedTooling(route, tokens.argv, {
        ...(signal === undefined ? {} : { signal }),
        context,
      });
      return;
    }
    case "alias-disabled":
      await failUnknown([owner.token], false);
      return;
    case "unknown": {
      if (split.help) {
        await dispatchHelpTarget(owner.token, catalog, signal);
        return;
      }
      if (catalog.aliasPolicyFailure !== undefined) {
        await failAliasPolicy(catalog.aliasPolicyFailure);
        return;
      }
      await failUnknown([owner.token, ...tokens.argv]);
      return;
    }
    default:
      return owner satisfies never;
  }
};

export interface RunCliOptions {
  readonly argv: ReadonlyArray<string>;
  readonly rootUrl: string;
  readonly discovery?: DiscoveryOperation;
  readonly signal?: AbortSignal;
  readonly hostProxy?: HostProxyLandoCall;
  readonly context?: CliInvocationContext;
  /** Global settings the entry already read for this invocation, so dispatch shares that snapshot. */
  readonly configGlobals?: ConfigCliGlobals;
  readonly entryConfig?: ColdConfigSnapshot;
}

export const runCli = (options: RunCliOptions): Promise<void> =>
  withInvocationSession(() => runCliInvocation(options));

const runCliInvocation = async (options: RunCliOptions): Promise<void> => {
  if (options.signal?.aborted) return;
  // A caller that names only a discovery cwd still runs the invocation there.
  const supplied = options.context ?? {
    ...processInvocationContext(),
    ...(options.discovery === undefined ? {} : { cwd: options.discovery.cwd }),
  };
  let context = supplied;
  try {
    const entryConfig = options.hostProxy === undefined ? options.entryConfig : undefined;
    const env = { ...supplied.env };
    const { coldConfig } = acquireColdConfig({ env, coldConfig: entryConfig });
    context = { ...supplied, env, coldConfig };
    if (options.hostProxy !== undefined) {
      context = { ...context, cwd: await hostProxyCallCwd(options.hostProxy) };
    }
    await runDiscoveryOperation(
      options.discovery ?? {
        cwd: context.cwd,
        resolver: makeAppDiscoveryResolver(undefined, undefined, context),
      },
      () =>
        runCompiledCli(options.argv, {
          signal: options.signal,
          hostProxy: options.hostProxy,
          context,
          configGlobals: options.configGlobals,
        }),
    );
  } catch (error) {
    await renderInvocationFailure({ error, context, argv: options.argv, signal: options.signal });
  }
};
