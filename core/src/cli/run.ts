import type { PendingApprovals } from "@lando/engine/project-approval/store";
import { withCliOutputSelections } from "@lando/engine/runtime/cli-options";
import { HOST_PROXY_WORKER_COMMAND } from "@lando/engine/subsystems/host-proxy/worker";
import { AGENT_RELAY_WORKER_COMMAND } from "@lando/engine/subsystems/ssh-agent/worker-protocol";
import { type DiscoveryOperation, runDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import { type ColdConfigSnapshot, acquireColdConfig } from "@lando/paths";
import { CommandInputValidationError, ToolingInputError } from "@lando/sdk/errors";
import { collectSensitiveInputTokens } from "@lando/sdk/secrets";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Exit, Layer, Result, Scope } from "effect";
import { type CliInvocationContext, processInvocationContext } from "../runtime/invocation-context";
import { HOST_PROXY_RUNLANDO_ALLOWLIST } from "./built-in-command-meta";
import { notImplementedErrorForCommand, resolveBuiltInCommand } from "./built-in-command-registry";
import { isHelpTopic } from "./cold-help";
import {
  argDefinitionsForCommand,
  bindCommandPositionals,
  commandRequestsPayloadStdout,
  compiledCommandInputFromArgv,
  flagDefinitionsForCommand,
  parseBuiltInCommandInput,
  parseCommandTokens,
} from "./command-input";
import { startConfigStdinCapture, valueFileDebug } from "./commands/config-value-file";
import { installCurrentCompiledDecoders } from "./compiled-decoder-gate";
import { COMPILED_DECODER_ASTS } from "./compiled-decoder-targets";
import {
  commandErrorMessage,
  emitDiagnosticLine,
  emitJsonListModeIfRequested,
  runCompiledCommand,
} from "./compiled-runtime";
import { type AliasPolicyFailure, type ConfigCliGlobals, readConfigCliGlobals } from "./config-cli-globals";
import {
  type ToolingSelectionOwnership,
  renderAliasResolutionFailure,
  routeResolvedTooling,
} from "./dynamic-tooling";
import {
  type InvocationFailureOutput,
  failingCommandGlobals,
  inferFailurePayloadStdout,
  renderInvocationFailure,
  resolveFailureOutputMode,
  staticCommandTailGlobals,
} from "./failure-output";
import { isEnvelopeResultFormat } from "./format-flags";
import * as generatedCompiledDecoders from "./generated/compiled-decoders.mjs";
import {
  dispatchHelpTarget,
  hostProxyAliasPolicy,
  printAllHelp,
  printHelpCatalogPage,
  printRootHelpPage,
  printToolingHelp,
  rejectUnknownHelpFlags,
  tryPluginCommandHelp,
} from "./help-dispatch";
import {
  HOST_PROXY_CALL_COMMAND,
  type HostProxyLandoCall,
  assertHostProxyAppContext,
  hostProxyCallCwd,
  hostProxyDenied,
} from "./host-proxy/call-context";
import { runHostProxyCallProcess } from "./host-proxy/call-runtime";
import { runHostProxyWorkerProcess } from "./host-proxy/worker-runtime";
import { type InvocationOwner, ownerPolicy, resolveInvocationOwner } from "./invocation-owner";
import {
  type CommandTokens,
  type InvocationHead,
  normalizeCompiledCommandArgv,
  possiblePayloadStdout,
  resolveInvocationHead,
  splitInvocation,
} from "./invocation-parse";
import {
  type CliOutputSelection,
  type PayloadStdoutIntent,
  lastFormatFlag,
  rejectJsonControlConflicts,
  rejectUnsupportedResultFormat,
  resolveInvocationSelections,
} from "./invocation-selections";
import { matchLandoFlag } from "./lando-flags";
import { hasLifecyclePreview, isLifecyclePreview } from "./lifecycle-preview";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import { projectApprovalPromptEligible } from "./project-approval-interaction";
import { runBuiltInCommand } from "./run-built-in-command";
import { dispatchPluginUnavailable, tryPluginOwnedCommand } from "./run-plugin-owned-command";
import { renderPreCommandFailure } from "./spec/command-boundary";
import { refuseToolingInvocation } from "./tooling-refusal";
import { type BuiltInReach, toolingCanBeWrapper } from "./tooling-route";
import { fixedBuiltInRoute, toolingRouteFailure, toolingVersionRequested } from "./tooling-router";
import { unavailableToolingError } from "./tooling-unavailable";
import { aliasPolicyFailureError, unknownCommandError } from "./unknown-command-error";

export { compiledCommandInputFromArgv, normalizeCompiledCommandArgv };

const failUnknownCommand = async (
  argv: ReadonlyArray<string>,
  catalog: PluginCommandCatalog,
  selections: CliOutputSelection,
  suggest = true,
  context?: CliInvocationContext,
) =>
  renderPreCommandFailure({
    ...(context === undefined ? {} : { context }),
    commandId: "cli:unknown-command",
    error: unknownCommandError(argv[0] ?? "", suggest ? await catalog.unknownCommandGuidance(argv) : {}),
    rendererMode: selections.rendererMode,
    resultFormat: selections.resultFormat,
    usage: true,
  });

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
        owner.entry.meta,
        tokens,
        flagDefinitionsForCommand(owner.entry.meta),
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

interface InvocationState {
  failureOutput?: InvocationFailureOutput;
  selections?: CliOutputSelection;
}

interface CompiledInvocation {
  readonly signal: AbortSignal | undefined;
  readonly hostProxy: HostProxyLandoCall | undefined;
  readonly context: CliInvocationContext;
  /** Global settings the entry already read for this invocation; read here when absent. */
  readonly configGlobals?: ConfigCliGlobals | undefined;
  readonly state: InvocationState;
}

/** `--trust-project` on such a command is about the global app, not about the app in cwd. */
const targetsGlobalApp = ({ id }: { readonly id: string }): boolean => id.startsWith("meta:global:");

const runCompiledCli = async (
  rawArgv: ReadonlyArray<string>,
  invocation: CompiledInvocation,
): Promise<void> => {
  const { signal, hostProxy, state } = invocation;
  // TEMPORARY value-file diagnostic (see valueFileDebug in
  // commands/config-value-file.ts): proves the env reached the child and
  // dispatch started, even if nothing later is reached.
  valueFileDebug("dispatcher-entry");
  let prompt = invocation.context.projectApprovalPrompt ?? { allowed: true };
  let context: CliInvocationContext = { ...invocation.context, projectApprovalPrompt: prompt };
  if (signal?.aborted) return;
  installCurrentCompiledDecoders({
    generated: generatedCompiledDecoders,
    asts: COMPILED_DECODER_ASTS,
    compiledEntry: Bun.isStandaloneExecutable,
  });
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
    await withCliOutputSelections(
      async () => {
        const { runAgentRelayWorkerProcess } = await import("./agent-relay/worker-runtime");
        await runAgentRelayWorkerProcess({ context });
      },
      { logLevel: "none" },
    );
    return;
  }
  if (rawArgv[0] === HOST_PROXY_WORKER_COMMAND) {
    await withCliOutputSelections(() => runHostProxyWorkerProcess(context), { logLevel: "none" });
    return;
  }

  const configGlobals =
    invocation.configGlobals ?? (await readConfigCliGlobals(context.env, context.coldConfig));
  const head = resolveInvocationHead(rawArgv);
  const reviewProject = async (dispatcherGlobals?: readonly string[], targetGlobalLandofile?: true) => {
    if (hostProxy !== undefined) return;
    const { requireNativeProjectTypeScriptApproval } = await import("./project-typescript-approval.ts");
    const reviewed = await Effect.runPromiseExit(
      requireNativeProjectTypeScriptApproval({
        argv: rawArgv,
        head,
        context,
        configRenderer: configGlobals.renderer,
        ...(dispatcherGlobals === undefined ? {} : { dispatcherGlobals }),
        ...(targetGlobalLandofile === undefined ? {} : { targetGlobalLandofile }),
      }),
      signal === undefined ? undefined : { signal },
    );
    if (reviewed._tag === "Failure") {
      const command = head.commandId;
      if (command !== undefined && resolveBuiltInCommand(command)?.id === command) {
        state.failureOutput = {
          commandId: command,
          globals: staticCommandTailGlobals(rawArgv, head),
          configRenderer: configGlobals.renderer,
        };
      }
      throw reviewed.cause;
    }
    if (reviewed.value !== undefined) {
      const { pin, root, explicit, trustedScripts } = reviewed.value;
      if (trustedScripts !== undefined) prompt.trustedScripts = trustedScripts;
      const { explicitlyTrustedProjectRoot: previousRoot, ...previousContext } = context;
      context = {
        ...previousContext,
        projectApprovalRootPin: pin,
        ...(!targetGlobalLandofile && (explicit || previousRoot === root)
          ? { explicitlyTrustedProjectRoot: root }
          : {}),
      };
    }
  };

  // One global alias policy per invocation: routing, help, and plugin rows all read it from here.
  const catalog = createPluginCommandCatalog({
    signal,
    get context() {
      return context;
    },
    globalAliasPolicy: configGlobals.commandAliases,
    aliasPolicyFailure: configGlobals.aliasPolicyFailure,
  });
  const inferStdout = () => inferFailurePayloadStdout(rawArgv, head, context);
  const heldProjectApprovals: PendingApprovals = { entries: [], checks: [] };
  const owner = await resolveInvocationOwner({
    head,
    rawArgv,
    catalog,
    get context() {
      return context;
    },
    hostProxy: hostProxy !== undefined,
    configRenderer: configGlobals.renderer,
    ...(signal === undefined ? {} : { signal }),
    beforeToolingRoute: () => {
      const separator = rawArgv.indexOf("--");
      const previews = rawArgv
        .slice(0, separator === -1 ? undefined : separator)
        .some((token) => token === "--dry-run" || token.startsWith("--dry-run="));
      context = {
        ...context,
        heldProjectApprovals,
        ...(previews ? { projectApprovalPrompt: { allowed: false, dryRun: "routing" } } : {}),
      };
      return reviewProject();
    },
    precheckLeadingFlags: async (globals) =>
      (await resolveInvocationSelections(globals, context, configGlobals, {
        protocolStdout: false,
        commandAbsent: false,
        payloadStdout: inferStdout,
        diagnosticOutputArgv: () => failingCommandGlobals(rawArgv, head, context),
      })) === "handled",
  });
  const { heldProjectApprovals: _held, ...routedContext } = context;
  context = { ...routedContext, projectApprovalPrompt: prompt };
  // TEMPORARY value-file diagnostic (see valueFileDebug).
  valueFileDebug("dispatcher-owner-resolved", `kind=${owner === "handled" ? "handled" : owner.kind}`);
  if (owner === "handled") return;

  const policy = ownerPolicy(owner);
  const split = splitInvocation(rawArgv, head, policy);
  const trustsProject = split.globals.includes("--trust-project");
  const startsScratch =
    owner.kind === "built-in" &&
    (owner.entry.id === "apps:scratch:start" || owner.entry.id === "apps:scratch:run");
  const forGlobalApp = owner.kind === "built-in" && targetsGlobalApp(owner.entry);
  if ((!trustsProject || forGlobalApp) && routedContext.explicitlyTrustedProjectRoot !== undefined) {
    const { explicitlyTrustedProjectRoot: _provisional, ...untrustedContext } = context;
    const { trustedScripts: _provisionalScripts, ...untrustedPrompt } = prompt;
    prompt = untrustedPrompt;
    context = { ...untrustedContext, projectApprovalPrompt: prompt };
    heldProjectApprovals.entries.length = 0;
    heldProjectApprovals.checks.length = 0;
  }
  const tokens = split.command;
  const failureGlobals =
    owner.kind === "plugin-unloaded" ? [...split.globals, ...tokens.argv] : split.globals;
  const refusedTooling = owner.kind === "tooling" ? owner.refusal : undefined;
  const payloadStdoutIntent = routedPayloadStdout(owner, tokens, rawArgv, head, inferStdout);
  const failureOutput: InvocationFailureOutput = {
    globals: refusedTooling === undefined ? split.globals : head.headGlobals,
    outputArgv: failureGlobals,
    configRenderer: configGlobals.renderer,
    ...(typeof payloadStdoutIntent === "boolean" ? { payloadStdout: payloadStdoutIntent } : {}),
  };
  state.failureOutput = failureOutput;
  const saveHeldApprovals = async () => {
    if (heldProjectApprovals.entries.length === 0) return;
    const { saveRoutedProjectApprovals } = await import("./project-typescript-approval.ts");
    const { withUserDataInUse } = await import("./command-in-use");
    const saved = await Effect.runPromiseExit(
      withUserDataInUse(saveRoutedProjectApprovals(heldProjectApprovals, context), context),
      signal === undefined ? undefined : { signal },
    );
    if (saved._tag === "Failure") throw saved.cause;
  };
  if (
    owner.kind === "tooling" ||
    owner.kind === "plugin" ||
    (owner.kind === "built-in" && !startsScratch && !forGlobalApp && !hasLifecyclePreview(owner.entry.id))
  )
    await saveHeldApprovals();

  if (owner.kind === "tooling" && refusedTooling !== undefined) {
    await refuseToolingInvocation({
      route: owner.route,
      refusal: refusedTooling,
      head,
      rawArgv,
      context,
      configGlobals,
      failureOutput,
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

  const protocolStdout = owner.kind === "built-in" && owner.entry.meta.protocolStdout === true;
  const commandAbsent = owner.kind === "none" && tokens.argv.length === 0 && split.controls.length === 0;
  const resolvedSelections = await resolveInvocationSelections(split.globals, context, configGlobals, {
    protocolStdout,
    commandAbsent,
    payloadStdout: payloadStdoutIntent,
    ...(toolingOwnership === undefined ? {} : { ownership: toolingOwnership }),
  });
  if (resolvedSelections === "handled") return;

  // Protocol-stdout commands (such as `meta:mcp` in serve mode) suppress diagnostics unless listing.
  const suppressProtocolLogs =
    protocolStdout &&
    (() => {
      const terminator = tokens.argv.indexOf("--");
      const beforeTerminator = terminator === -1 ? tokens.argv : tokens.argv.slice(0, terminator);
      return !beforeTerminator.includes("--list");
    })();
  const selections: CliOutputSelection = suppressProtocolLogs
    ? { ...resolvedSelections, logLevel: "none" }
    : resolvedSelections;
  if (!projectApprovalPromptEligible(selections, tokens.argv)) prompt.allowed = false;
  state.selections = selections;
  // TEMPORARY value-file diagnostic (see valueFileDebug).
  valueFileDebug("dispatcher-selections-resolved", `kind=${owner.kind}`);

  await withCliOutputSelections(
    async () => {
      const answerLandoVersion = async (): Promise<void> => {
        if (hostProxy !== undefined) throw hostProxyDenied("meta:version");
        const versionEntry = resolveBuiltInCommand("meta:version");
        if (versionEntry === undefined) return;
        if (await rejectUnsupportedResultFormat("meta:version", versionEntry.meta, selections, { context }))
          return;
        const versionSpec = await versionEntry.load();
        if (await emitJsonListModeIfRequested(selections, versionSpec.resultSchema, context)) return;
        if (signal?.aborted) return;
        await runBuiltInCommand(
          versionEntry,
          { argv: [], tailStart: 0 },
          { selections, context, ...(signal === undefined ? {} : { signal }) },
        );
      };

      if (owner.kind === "help") {
        // Help produces only text, json, and yaml; table and ndjson are refused with exit 2.
        if (await rejectUnsupportedResultFormat("cli:help", {}, selections, { context })) return;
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
        if (await rejectUnknownHelpFlags([...tokens.argv, ...split.controls], selections, context)) return;
        const target = tokens.argv.find((arg) => !arg.startsWith("-"));
        if (target !== undefined && !tokens.argv.includes("--all")) {
          if (
            resolveBuiltInCommand(target)?.id !== target &&
            !isHelpTopic(target) &&
            fixedBuiltInRoute(target) === undefined
          )
            await reviewProject(split.globals);
          await dispatchHelpTarget(target, catalog, signal, undefined, selections);
          return;
        }
        if (isEnvelopeResultFormat(selections.resultFormat)) {
          await printHelpCatalogPage(catalog, selections);
          return;
        }
        if (tokens.argv.includes("--all")) {
          await printAllHelp(catalog, selections);
          return;
        }
        await printRootHelpPage(catalog, selections);
        return;
      }

      if (await rejectJsonControlConflicts(selections, context, payloadStdoutIntent)) return;

      if (
        hostProxy === undefined &&
        split.help &&
        head.commandId !== undefined &&
        isHelpTopic(head.commandId)
      ) {
        await dispatchHelpTarget(head.commandId, catalog, signal, undefined, selections);
        return;
      }

      if (owner.kind === "route-failure") {
        await renderAliasResolutionFailure(owner.failure, context, "cli:alias-resolution", selections);
        return;
      }

      // Host-proxy admission for everything else: only an allowlisted built-in may
      // proceed, decided before help, version, or unknown-command handling.
      if (hostProxy !== undefined) {
        const canonical = owner.kind === "built-in" ? owner.entry.id : undefined;
        if (canonical === undefined || !HOST_PROXY_RUNLANDO_ALLOWLIST.includes(canonical)) {
          throw hostProxyDenied(canonical ?? hostProxyDenyToken(rawArgv));
        }
        await assertHostProxyAppContext(hostProxy, context.cwd);
      }

      if (signal?.aborted) return;

      const failUnknown = (argv: ReadonlyArray<string>, suggest = true) =>
        failUnknownCommand(argv, catalog, selections, suggest, context);
      const failAliasPolicy = async (failure: AliasPolicyFailure) => {
        await renderPreCommandFailure({
          context,
          commandId: "cli:unknown-command",
          error: aliasPolicyFailureError(failure),
          rendererMode: selections.rendererMode,
          resultFormat: selections.resultFormat,
        });
      };

      const runBuiltInOwner = async (
        builtInOwner: Extract<InvocationOwner, { kind: "built-in" }>,
      ): Promise<void> => {
        const { entry } = builtInOwner;
        // A host-proxy call never reads the Landofile, so help names the built-in by the index's policy.
        const helpReach = async (): Promise<BuiltInReach> =>
          hostProxy === undefined || builtInOwner.routedPolicy !== undefined
            ? builtInOwner
            : {
                ...builtInOwner,
                routedPolicy: await hostProxyAliasPolicy(context, catalog.globalAliasPolicy),
              };
        // `bun` and `x` own their tail, so a lone help spelling there is Lando's.
        if (policy.tail === "all") {
          const tail = tokens.argv.slice(tokens.tailStart);
          const separator = tail.indexOf("--");
          const beforeSeparator = separator === -1 ? tail : tail.slice(0, separator);
          if (
            beforeSeparator.length > 0 &&
            beforeSeparator.every((arg) => arg === "-h" || arg === "--help")
          ) {
            await dispatchHelpTarget(entry.id, catalog, signal, await helpReach(), selections);
            return;
          }
        }
        if (split.help) {
          await dispatchHelpTarget(entry.id, catalog, signal, await helpReach(), selections);
          return;
        }
        if (split.version) {
          await answerLandoVersion();
          return;
        }
        // Before flag validation and before --json key listing: an unsupported
        // format must not be laundered into a successful listing.
        if (await rejectUnsupportedResultFormat(entry.id, entry.meta, selections, { context })) return;

        const parsed = parseBuiltInCommandInput({
          meta: entry.meta,
          tokens,
          rendererMode: selections.rendererMode,
          resultFormat: selections.resultFormat,
          commandTail: policy.tail === "command",
          context,
          ...(signal === undefined ? {} : { signal }),
        });
        if (Result.isFailure(parsed)) {
          const flagDefinitions = flagDefinitionsForCommand(entry.meta);
          const argDefinitions = argDefinitionsForCommand(entry.meta);
          const rawParsed = parseCommandTokens(tokens, flagDefinitions, {
            strict: entry.meta.strict !== false,
          });
          const rawArgs = bindCommandPositionals(rawParsed.positionals, argDefinitions, {
            includeEmptyMultiple: true,
          }).args;
          const sensitiveTokens = [
            ...collectSensitiveInputTokens(rawParsed.flags, flagDefinitions),
            ...collectSensitiveInputTokens(rawArgs, argDefinitions),
          ];
          await runCompiledCommand(Effect.fail(parsed.failure), Layer.empty, () => undefined, {
            commandId: entry.id,
            selections,
            context,
            ...(sensitiveTokens.length === 0 ? {} : { extraRedactionTokens: sensitiveTokens }),
            preCommand: true,
            usage: true,
          });
          return;
        }

        const previewsLifecycle = isLifecyclePreview(entry.id, parsed.success.input.flags);
        if (previewsLifecycle && trustsProject) {
          await runCompiledCommand(
            Effect.fail(
              new CommandInputValidationError({
                target: entry.id,
                field: "trust-project",
                kind: "flag",
                reason: "conflict",
                message: `lando ${entry.id.slice("app:".length)}: --trust-project cannot be combined with --dry-run, which saves no approval.`,
                remediation:
                  "Remove --trust-project. If the project is not approved yet, review it with `lando app:trust` first.",
              }),
            ),
            Layer.empty,
            () => undefined,
            {
              commandId: entry.id,
              selections,
              invocation: parsed.success.snapshot,
              context,
              preCommand: true,
              usage: true,
            },
          );
          return;
        }
        // A preview never asks for approval, in routing or in any later phase.
        if (previewsLifecycle)
          context = { ...context, projectApprovalPrompt: { allowed: false, dryRun: "preview" } };
        else if (hasLifecyclePreview(entry.id)) await saveHeldApprovals();

        if (selections.jsonControl.mode === "list") {
          const spec = await entry.load();
          if (await emitJsonListModeIfRequested(selections, spec.resultSchema, context)) return;
        }

        if (entry.meta.unavailable !== undefined) {
          const error = notImplementedErrorForCommand(entry.id);
          if (isEnvelopeResultFormat(selections.resultFormat)) {
            await runCompiledCommand(Effect.fail(error), Layer.empty, () => undefined, {
              commandId: entry.id,
              selections,
              invocation: parsed.success.snapshot,
              context,
            });
            return;
          }
          await emitDiagnosticLine(
            commandErrorMessage(
              { error, additionalErrors: [] },
              entry.id,
              undefined,
              context,
              false,
              selections.rendererMode,
            ),
            context,
            selections.rendererMode,
          );
          context.setExitCode(1);
          return;
        }

        // A config `set --value-file -` producer may write and close before
        // plugin bootstrap finishes; start consuming its pipe now, from the
        // parsed input, so no bootstrap step (project approval, plugin
        // discovery, runtime layers, renderer) sits between the producer
        // and the reader. Selection refuses nothing itself: invocations the
        // command would reject before reading capture nothing, and the
        // command spec awaits the captured read with its usual taxonomy.
        // A host-proxy call's stdin is its protocol, never a value.
        const stdinCapture =
          hostProxy === undefined
            ? startConfigStdinCapture(entry.id, parsed.success.input, context.io, signal)
            : undefined;
        if (stdinCapture !== undefined) context = { ...context, configStdinValue: stdinCapture.value };
        try {
          // TEMPORARY value-file diagnostic (see valueFileDebug): the
          // approval/registration/run milestones below bracket each
          // bootstrap phase the capture read runs alongside.
          valueFileDebug("bootstrap-approval-start", `command=${entry.id}`);
          if (
            entry.meta.bootstrap === "app" ||
            entry.id === "app:config" ||
            entry.id === "app:config:lint" ||
            entry.id === "app:includes:update" ||
            entry.id === "app:includes:verify"
          ) {
            // What routing reviewed under --trust-project is not reviewed, and so approved, a second time.
            if (
              context.explicitlyTrustedProjectRoot === undefined &&
              entry.id !== "app:trust" &&
              entry.id !== "app:config:explain"
            )
              await reviewProject(split.globals);
          }
          if (
            trustsProject &&
            (entry.id === "meta:global:config" ||
              (entry.id.startsWith("meta:global:config:") && entry.id !== "meta:global:config:describe"))
          )
            await reviewProject(split.globals, true);
          if (startsScratch) {
            const { explicitlyTrustedProjectRoot: _sourceTrust, ...scratchContext } = context;
            context = trustsProject ? { ...scratchContext, trustScratch: true } : scratchContext;
          }
          if (entry.id === "apps:scratch:start" && parsed.success.input.flags.fork === true)
            context = { ...context, heldProjectApprovals };
          // TEMPORARY value-file diagnostic (see valueFileDebug).
          valueFileDebug("bootstrap-approval-end", `command=${entry.id}`);
          valueFileDebug("bootstrap-plugin-registration-start", `command=${entry.id}`);
          await registerBundledPlugins();
          valueFileDebug("bootstrap-plugin-registration-end", `command=${entry.id}`);
          valueFileDebug("bootstrap-run-built-in-command-start", `command=${entry.id}`);
          await runBuiltInCommand(entry, tokens, {
            selections,
            context,
            input: parsed.success.input,
            snapshot: parsed.success.snapshot,
            ...(signal === undefined ? {} : { signal }),
            ...(hostProxy === undefined ? {} : { hostProxy }),
          });
          valueFileDebug("bootstrap-run-built-in-command-end", `command=${entry.id}`);
        } finally {
          // TEMPORARY value-file diagnostic (see valueFileDebug).
          valueFileDebug(
            "dispatcher-finally-entry",
            `command=${entry.id} capture=${stdinCapture === undefined ? "no" : "yes"}`,
          );
          // Settle a capture nobody awaited so a slow producer cannot hold
          // the process open past a bootstrap refusal or other early exit.
          stdinCapture?.abort();
          valueFileDebug("dispatcher-finally-exit", `command=${entry.id}`);
        }
      };

      switch (owner.kind) {
        case "none": {
          const separator = tokens.argv.indexOf("--");
          const beforeSeparator = separator === -1 ? tokens.argv : tokens.argv.slice(0, separator);
          if (split.help) {
            const target = beforeSeparator.find((arg) => !arg.startsWith("-"));
            if (target === undefined) {
              if (beforeSeparator.includes("--all")) {
                if (await rejectUnknownHelpFlags([...tokens.argv, ...split.controls], selections, context))
                  return;
                await printAllHelp(catalog, selections);
                return;
              }
              await printRootHelpPage(catalog, selections);
              return;
            }
            await dispatchHelpTarget(target, catalog, signal, undefined, selections);
            return;
          }
          if (split.version) {
            await answerLandoVersion();
            return;
          }
          if (beforeSeparator.length === 0) {
            await printRootHelpPage(catalog, selections);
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
              await renderAliasResolutionFailure(unavailable, context, route.commandId, selections);
            else
              await printToolingHelp(
                {
                  ...route,
                  id: route.commandId,
                  ...(route._tag === "bun-script" ? { source: route._tag } : {}),
                },
                route,
                context,
                selections,
              );
            return;
          }
          if (toolingVersionRequested(route, tokens.argv)) {
            const unavailable = await Effect.runPromise(unavailableToolingError(route));
            if (unavailable !== undefined) {
              await renderAliasResolutionFailure(unavailable, context, route.commandId, selections);
              return;
            }
            const name = toolingTaskName ?? route.commandId;
            const wrapperHint = toolingCanBeWrapper(route)
              ? " If the task wraps one CLI tool, set `wrapper: true` to forward `--version`, `--help`, and other flags to it."
              : "";
            await renderPreCommandFailure({
              context,
              commandId: route.commandId,
              error: new ToolingInputError({
                tool: route.commandId,
                field: "version",
                message: `\`lando ${name}\` is a project task and has no version of its own.`,
                remediation: `Run \`lando version\` for Lando's version, or \`lando ${name} -- --version\` to pass --version to the task.${wrapperHint}`,
              }),
              rendererMode: selections.rendererMode,
              resultFormat: selections.resultFormat,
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
            selections,
            ...(split.consent === undefined ? {} : { consent: split.consent }),
            ...(ownership === undefined ? {} : { ownership }),
          });
          return;
        }
        case "plugin": {
          if (split.help) {
            await tryPluginCommandHelp(owner.token, catalog, owner.resolution, selections);
            return;
          }
          if (split.version) {
            await answerLandoVersion();
            return;
          }
          await tryPluginOwnedCommand(owner.token, owner.row, tokens, signal, catalog, selections);
          return;
        }
        case "plugin-unloaded": {
          const output = resolveFailureOutputMode(rawArgv, context.env, failureOutput);
          const payloadStdout = output.rendererMode === "json" && (await inferStdout());
          state.failureOutput = { ...failureOutput, payloadStdout };
          const unloadedSelections: CliOutputSelection = {
            ...selections,
            rendererMode: output.rendererMode,
            resultFormat: output.resultFormat,
          };
          // Discovery failed on the config the alias policy comes from: config loading's error says more.
          if ("unavailable" in owner.row && catalog.aliasPolicyFailure?._tag === "unreadable") {
            await renderPreCommandFailure({
              context,
              commandId: "cli:unknown-command",
              error: aliasPolicyFailureError(catalog.aliasPolicyFailure),
              rendererMode: unloadedSelections.rendererMode,
              resultFormat: unloadedSelections.resultFormat,
            });
            return;
          }
          const outcome = await dispatchPluginUnavailable({
            token: owner.token,
            row: owner.row,
            tokens,
            catalog,
            selections: unloadedSelections,
            payloadStdout,
          });
          if (outcome === "unknown")
            await failUnknownCommand(
              [owner.token, ...tokens.argv],
              catalog,
              unloadedSelections,
              true,
              context,
            );
          return;
        }
        case "cache-miss": {
          const route = owner.route;
          if (!owner.token.startsWith("app:")) {
            if (split.help) {
              await dispatchHelpTarget(owner.token, catalog, signal, undefined, selections);
              return;
            }
            const hint = await catalog.remediation(owner.token);
            if (hint !== undefined) {
              await renderPreCommandFailure({
                context,
                commandId: route.commandId,
                error: toolingRouteFailure(route, hint),
                rendererMode: selections.rendererMode,
                resultFormat: selections.resultFormat,
              });
              return;
            }
          }
          await routeResolvedTooling(route, tokens.argv, {
            ...(signal === undefined ? {} : { signal }),
            context,
            selections,
          });
          return;
        }
        case "alias-disabled":
          await failUnknown([owner.token], false);
          return;
        case "unknown": {
          if (split.help) {
            await dispatchHelpTarget(owner.token, catalog, signal, undefined, selections);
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
    },
    {
      logLevel: selections.logLevel,
      rendererMode: selections.rendererMode,
      colorMode: selections.colorMode,
    },
  );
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
  withCliOutputSelections(() => runCliInvocation(options));

const runCliInvocation = async (options: RunCliOptions): Promise<void> => {
  if (options.signal?.aborted) return;
  // A caller that names only a discovery cwd still runs the invocation there.
  const supplied = options.context ?? {
    ...processInvocationContext(),
    ...(options.discovery === undefined ? {} : { cwd: options.discovery.cwd }),
  };
  let context = supplied;
  const state: InvocationState = {};
  const accessScope = supplied.privateFileAccess === undefined ? Effect.runSync(Scope.make()) : undefined;
  try {
    const privateFileAccess =
      supplied.privateFileAccess ??
      (accessScope === undefined
        ? undefined
        : Context.get(
            await Effect.runPromise(Layer.buildWithScope(PrivateFileAccessService.layer, accessScope)),
            PrivateFileAccessService,
          ));
    const entryConfig = options.hostProxy === undefined ? options.entryConfig : undefined;
    const env = { ...supplied.env };
    const { coldConfig } = acquireColdConfig({ env, coldConfig: entryConfig });
    context = {
      ...supplied,
      env,
      coldConfig,
      ...(privateFileAccess === undefined ? {} : { privateFileAccess }),
    };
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
          state,
        }),
    );
  } catch (error) {
    await renderInvocationFailure({
      error,
      context,
      argv: options.argv,
      signal: options.signal,
      failureOutput: state.failureOutput,
      selections: state.selections,
    });
  } finally {
    if (accessScope !== undefined) {
      await Effect.runPromise(Scope.close(accessScope, Exit.void));
    }
  }
};
