import { HOST_PROXY_WORKER_COMMAND } from "@lando/engine/subsystems/host-proxy/worker";
import { AGENT_RELAY_WORKER_COMMAND } from "@lando/engine/subsystems/ssh-agent/worker-protocol";
import { type DiscoveryOperation, runDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import { ToolingInputError } from "@lando/sdk/errors";
import { Cause, Effect, Layer } from "effect";
import { type CliInvocationContext, processInvocationContext } from "../runtime/invocation-context";
import { rejectCommandCliArgValues } from "./arg-value-validation";
import { notImplementedErrorForCommand, resolveBuiltInCommand } from "./built-in-command-registry";
import { runMetaVersion } from "./cli-adapters/meta-plugin";
import { isHelpTopic } from "./cold-path-output";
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
  setActiveRendererMode,
  setActiveResultFormat,
} from "./compiled-runtime";
import {
  type ToolingSelectionOwnership,
  renderAliasResolutionFailure,
  routeResolvedTooling,
} from "./dynamic-tooling";
import { validateCommandCliFlags } from "./flag-value-validation";
import { isEnvelopeResultFormat } from "./format-flags";
import { install as installCompiledDecoders } from "./generated/compiled-decoders.mjs";
import { HOST_PROXY_RUNLANDO_ALLOWLIST } from "./generated/host-proxy-allowlist";
import { typeableName } from "./help-names";
import {
  HOST_PROXY_CALL_COMMAND,
  type HostProxyLandoCall,
  assertHostProxyAppContext,
  hostProxyCallCwd,
  hostProxyDenied,
} from "./host-proxy/call-context";
import { runHostProxyCallProcess } from "./host-proxy/call-runtime";
import { runHostProxyWorkerProcess } from "./host-proxy/worker-runtime";
import { resolveInvocationHead, splitInvocation } from "./invocation";
import { type InvocationOwner, ownerPolicy, resolveInvocationOwner } from "./invocation-owner";
import {
  applyInvocationSelections,
  lastFormatFlag,
  rejectJsonControlConflicts,
} from "./invocation-selections";
import { withInvocationSession } from "./invocation-session-state";
import { matchLandoFlag } from "./lando-flags";
import { resolveLogLevel } from "./log-level-selection";
import { runNativeOnlyBuiltIn } from "./native-only-built-in-adapters";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import { tryPluginCommandHelp } from "./plugin-command-help";
import { readConfigCliGlobals } from "./renderer-mode-resolution";
import { setActiveLogLevel } from "./renderer-mode-state";
import { rejectUnsupportedResultFormat } from "./result-format-guard";
import { runBuiltInCommand } from "./run-built-in-command";
import {
  dispatchHelpTarget,
  printAllHelp,
  printHelpCatalogPage,
  printRootHelpPage,
  rejectUnknownHelpFlags,
} from "./run-help";
import {
  dispatchPluginUnavailable,
  pluginRequestsPayloadStdout,
  tryPluginOwnedCommand,
} from "./run-plugin-owned-command";
import { preCommandOutputMode, renderPreCommandFailure } from "./spec/command-boundary";
import { resolveTopLevelAliases } from "./spec/command-spec";
import { refuseToolingInvocation } from "./tooling-refusal";
import { toolingTypeableName } from "./tooling-route";
import { toolingRouteFailure, toolingVersionRequested } from "./tooling-router";
import { unavailableToolingError } from "./tooling-unavailable";
import { setActiveTrace } from "./trace-selection";
import { unknownCommandError } from "./unknown-command-error";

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

const runCompiledCli = async (
  rawArgv: ReadonlyArray<string>,
  signal?: AbortSignal,
  hostProxy?: HostProxyLandoCall,
  context: CliInvocationContext = processInvocationContext(),
  /** Receives the tokens Lando owns once argv is split, for the caller's failure rendering. */
  onLandoGlobals: (globals: ReadonlyArray<string>) => void = () => undefined,
): Promise<void> => {
  if (signal?.aborted) return;
  const catalog = createPluginCommandCatalog(signal, undefined, context);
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
  const configGlobals = await readConfigCliGlobals(context.env);
  const head = resolveInvocationHead(rawArgv);
  const owner = await resolveInvocationOwner({
    head,
    rawArgv,
    catalog,
    context,
    hostProxy: hostProxy !== undefined,
    ...(signal === undefined ? {} : { signal }),
    precheckLeadingFlags: (globals) =>
      applyInvocationSelections(globals, context, configGlobals, {
        protocolStdout: false,
        commandAbsent: false,
      }),
  });
  if (owner === "handled") return;

  const policy = ownerPolicy(owner);
  const split = splitInvocation(rawArgv, head, policy);
  onLandoGlobals(split.globals);
  const tokens = split.command;
  if (owner.kind === "tooling" && owner.refusal !== undefined) {
    await refuseToolingInvocation({
      route: owner.route,
      refusal: owner.refusal,
      split,
      head,
      rawArgv,
      context,
      configGlobals,
    });
    return;
  }
  const toolingTaskName =
    owner.kind === "tooling"
      ? toolingTypeableName(owner.route.commandId, owner.route.aliasPolicy).primary
      : undefined;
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
  const payloadStdout = owner.kind === "plugin" && pluginRequestsPayloadStdout(owner.row.spec, tokens);
  if (
    await applyInvocationSelections(split.globals, context, configGlobals, {
      protocolStdout: owner.kind === "built-in" && owner.entry.spec.id === "meta:mcp",
      commandAbsent,
      payloadStdout,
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
        signal,
        hostProxy,
        context,
        onLandoGlobals,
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

  if (await rejectJsonControlConflicts(context, payloadStdout)) return;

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

  const runBuiltInOwner = async (
    entry: Extract<InvocationOwner, { kind: "built-in" }>["entry"],
  ): Promise<void> => {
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
        await dispatchHelpTarget(entry.spec.id, catalog, signal);
        return;
      }
    }
    if (split.help) {
      await dispatchHelpTarget(entry.spec.id, catalog, signal);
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
    const flagError = validateCommandCliFlags({
      argv: tokens.argv.slice(0, tokens.tailStart),
      definitions: flagDefinitionsForCommand(entry.spec),
      allowUnknownFlags: entry.spec.strict === false,
      ...(policy.tail === "command"
        ? {
            commandTail: {
              commandName: typeableName({
                canonicalId: entry.spec.id,
                builtInAliases: resolveTopLevelAliases(entry.spec),
              }).primary,
            },
          }
        : {}),
    });
    if (flagError !== undefined) {
      await runCompiledCommand(Effect.fail(flagError), Layer.empty, () => undefined, {
        context,
        preCommand: true,
        usage: true,
      });
      return;
    }
    if (await rejectCommandCliArgValues(entry.spec.id, tokens, context)) return;
    if (await emitJsonListModeIfRequested(entry.spec.resultSchema, context)) return;
    if (entry.status.kind === "deferred") {
      const error = notImplementedErrorForCommand(entry.spec.id);
      if (isEnvelopeResultFormat(activeResultFormat())) {
        await runCompiledCommand(Effect.fail(error), Layer.empty, () => undefined, { context });
        return;
      }
      await emitDiagnosticLine(
        commandErrorMessage({ error, additionalErrors: [] }, entry.spec.id, undefined, context.env),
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
      await runBuiltInOwner(owner.entry);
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
            route.aliasPolicy,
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
        await tryPluginCommandHelp(owner.token, catalog);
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
      // The command's tokens stay its own, but an envelope request after the
      // name still chooses how the load failure is reported.
      if (!isEnvelopeResultFormat(activeResultFormat())) {
        const output = preCommandOutputMode({ argv: tokens.argv, env: context.env });
        if (output.rendererMode === "json") {
          setActiveRendererMode(output.rendererMode);
          setActiveResultFormat(output.resultFormat);
        }
      }
      const outcome = await dispatchPluginUnavailable(owner.token, owner.row, tokens, catalog);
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
}

export const runCli = (options: RunCliOptions): Promise<void> =>
  withInvocationSession(() => runCliInvocation(options));

const runCliInvocation = async (options: RunCliOptions): Promise<void> => {
  if (options.signal?.aborted) return;
  let landoGlobals: ReadonlyArray<string> | undefined;
  // A caller that names only a discovery cwd still runs the invocation there.
  const supplied = options.context ?? {
    ...processInvocationContext(),
    ...(options.discovery === undefined ? {} : { cwd: options.discovery.cwd }),
  };
  let context = supplied;
  try {
    if (options.hostProxy !== undefined) {
      context = { ...supplied, cwd: await hostProxyCallCwd(options.hostProxy) };
    }
    await runDiscoveryOperation(
      options.discovery ?? { cwd: context.cwd, resolver: makeAppDiscoveryResolver() },
      () =>
        runCompiledCli(options.argv, options.signal, options.hostProxy, context, (globals) => {
          landoGlobals = globals;
        }),
    );
  } catch (error) {
    const cause = Cause.isCause(error) ? error : Cause.die(error);
    if (options.signal?.aborted && Cause.hasInterruptsOnly(cause)) return;
    // Before argv is split, the raw tokens are the only evidence of the requested output mode.
    const landoArgv = landoGlobals ?? options.argv;
    const logLevel = Effect.runSync(
      Effect.result(
        Effect.try({
          try: () => resolveLogLevel({ argv: landoArgv, env: context.env }),
          catch: (selectionError) => selectionError,
        }),
      ),
    );
    if (logLevel._tag === "Success" && logLevel.success.source !== "default") {
      setActiveLogLevel(logLevel.success.level);
    }
    const output = preCommandOutputMode({ argv: landoArgv, env: context.env });
    setActiveRendererMode(output.rendererMode);
    if (output.resultFormat !== undefined) setActiveResultFormat(output.resultFormat);
    await runCompiledCommand(Effect.failCause(cause), Layer.empty, () => undefined, {
      context,
      preCommand: true,
    });
  }
};
