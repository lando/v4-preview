import {
  type EventCommandClaims,
  canonicalCommandIdPattern,
  closestEventCommands,
  eventCommandOwner,
} from "@lando/engine/commands/event-command-owner";
import { eventCommandRefusal } from "@lando/engine/commands/event-command-policy";
import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { runEventToolingCommand } from "@lando/engine/operations/event-tooling-command";
import { effectiveToolingForPlan } from "@lando/engine/planner/effective-tooling";
import {
  type GraphCommandCandidate,
  PluginContributionGraph,
} from "@lando/engine/plugins/contribution-graph";
import { planAppKind } from "@lando/engine/providers/app-placement";
import { inlineScratchInvocation } from "@lando/engine/services/event-command-executor";
import { takeNamedConsent } from "@lando/landofile/tooling-input";
import { type NormalizedToolingTask, normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import {
  NotImplementedError,
  PluginDescriptorMismatchError,
  PluginLoadError,
  ToolingCommandLookupError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import type {
  ExecutableCommandLoader,
  ExecutableCommandNamespace,
  ExecutableCommandSpec,
} from "@lando/sdk/plugins";
import {
  type AppPlan,
  BootstrapLevel,
  type CommandContribution,
  CommandStreamingMode,
  type ToolingTaskShape,
} from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Context, Effect, Option, Schema } from "effect";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { eventCommandsOf } from "./built-in-event-commands";
import type { DestructivePolicy } from "./destructive-policy";
import { resolveEventScriptTarget } from "./event-script-target";
import { recordLoadedCommandInputs } from "./plugin-command-inputs-store";
import { resolvePluginCommandPolicy } from "./plugin-command-policy";
import { type LandoCommandSpec, resolveTopLevelAliases } from "./spec/command-spec";

const loaderCache = new WeakMap<ExecutableCommandLoader, Promise<ExecutableCommandSpec>>();
const commandDeclaration = Schema.Struct({
  type: Schema.Literals(["boolean", "option", "string", "number"]),
  description: Schema.optionalKey(Schema.String),
  required: Schema.optionalKey(Schema.Boolean),
  multiple: Schema.optionalKey(Schema.Boolean),
  valueType: Schema.optionalKey(Schema.Literals(["string", "integer"])),
  default: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Undefined])),
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  sensitive: Schema.optionalKey(Schema.Boolean),
  stdio: Schema.optionalKey(Schema.Literals(["stdin", "stdout"])),
});
const commandMetadata = Schema.Struct({
  summary: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isPattern(/\S/u))),
  flags: Schema.optionalKey(Schema.Record(Schema.String, commandDeclaration)),
  args: Schema.optionalKey(Schema.Record(Schema.String, commandDeclaration)),
});
const executableSpecRemediation =
  'Return a spec with a nonempty summary, a run function, valid flags/args, and id, namespace, bootstrap, and resultSchema matching the manifest declaration. Set streamingMode only to "live". Declare any `yes` flag as a plain boolean; the CLI owns --yes/-y.';

/** A loaded command as every surface sees it: the manifest's summary and policy, and its effective flags. */
export type ResolvedPluginCommandSpec = ExecutableCommandSpec & {
  readonly summary: string;
  readonly destructive?: DestructivePolicy;
};
const coreNamespaces = new Set<ExecutableCommandNamespace>(["app", "apps", "meta"]);

const isToolingTarget = (command: string): boolean => command.startsWith("app:") && command.length > 4;

const lookupTargetKind = (command: string): ToolingCommandLookupError["targetKind"] => {
  if (isToolingTarget(command)) return "tooling";
  const head = command.split(":", 1)[0] ?? command;
  if (coreNamespaces.has(head) || !command.includes(":")) return "built-in";
  return "plugin";
};

export const loadPluginSpec = (
  id: string,
  pluginName: string,
  load: ExecutableCommandLoader,
  descriptor: CommandContribution,
): Effect.Effect<ResolvedPluginCommandSpec, PluginDescriptorMismatchError | PluginLoadError> =>
  Effect.tryPromise({
    try: async () => {
      const cached = loaderCache.get(load);
      const spec = await (cached ?? load());
      const issues: string[] = [];
      if (typeof spec !== "object" || spec === null) {
        throw new PluginLoadError({
          pluginName,
          message: `Plugin ${pluginName} command ${id} has invalid summary, run, flags, or args metadata.`,
          remediation: executableSpecRemediation,
        });
      }
      if (!Schema.is(commandMetadata)(spec) || typeof spec.run !== "function")
        issues.push("summary, run, flags, or args metadata is invalid");
      const streams = new Set<string>();
      const invalidStdio =
        "stdio" in spec ||
        Object.values(spec.flags ?? {}).some((flag) => "stdio" in flag) ||
        Object.values(spec.args ?? {}).some((arg) => {
          if (arg.stdio === undefined) return false;
          if (
            (arg.stdio !== "stdin" && arg.stdio !== "stdout") ||
            (arg.type !== "string" && arg.type !== "option") ||
            arg.valueType === "integer" ||
            arg.multiple === true ||
            // The dash must be the user's explicit choice; a defaulted dash would claim the stream unasked.
            arg.default === "-" ||
            streams.has(arg.stdio)
          )
            return true;
          streams.add(arg.stdio);
          return false;
        });
      if (invalidStdio)
        throw new PluginLoadError({
          pluginName,
          message: `Plugin ${pluginName} command ${id} has an invalid stdio declaration.`,
          remediation:
            "Declare stdio as stdin or stdout only on a non-multiple string/option positional arg with string values and no - default, at most once per stream. Remove command-level and flag stdio declarations.",
        });
      // --format, --json, and -j are always Lando's on plugin commands, so a
      // definition that cannot receive input is a load error rather than a
      // flag that silently never arrives.
      const jsonFlag = spec.flags?.json;
      const formatFlag = spec.flags?.format;
      let reservedIssue: string | undefined;
      if (jsonFlag !== undefined && jsonFlag.type !== "boolean")
        reservedIssue = "`json` must be a boolean flag";
      else if (formatFlag !== undefined && formatFlag.type === "boolean")
        reservedIssue = "`format` must not be a boolean flag";
      if (reservedIssue !== undefined)
        throw new PluginLoadError({
          pluginName,
          message: `Plugin ${pluginName} command ${id} declares a reserved flag that can never receive input: --format, --json, and -j are always Lando's. ${reservedIssue}.`,
          remediation:
            "Rename the flag, or declare `json` as a boolean flag and `format` as a value flag; `--format`, `--json`, and `-j` are always Lando's on plugin commands.",
        });
      if (spec.summary !== undefined && spec.summary !== descriptor.summary)
        issues.push("module summary differs from the manifest summary");
      if (Object.values(spec.args ?? {}).some((arg) => arg.type !== "option" && arg.type !== "string"))
        issues.push("args must use option or string declarations");
      if (Object.values(spec.flags ?? {}).some((flag) => "parse" in flag && typeof flag.parse !== "function"))
        issues.push("flag parse must be a function when present");
      const namespace = id.split(":", 1)[0] ?? id;
      if (!canonicalCommandIdPattern.test(spec.id)) issues.push("id must be a canonical command id");
      if (spec.id !== id) issues.push(`id ${String(spec.id)} does not match ${id}`);
      if (spec.namespace !== namespace)
        issues.push(`namespace ${String(spec.namespace)} does not match ${namespace}`);
      if (!Schema.is(BootstrapLevel)(spec.bootstrap))
        issues.push(`bootstrap ${String(spec.bootstrap)} is not valid`);
      if (!Schema.isSchema(spec.resultSchema)) issues.push("resultSchema is not a schema instance");
      const streamingMode: unknown = spec.streamingMode;
      if (streamingMode !== undefined && !Schema.is(CommandStreamingMode)(streamingMode))
        issues.push(`streamingMode ${String(streamingMode)} is not "live"`);
      const declared = resolvePluginCommandPolicy(spec, descriptor);
      issues.push(...declared.issues);
      const yes = spec.flags?.yes;
      const compatibleYes =
        yes === undefined ||
        (yes.type === "boolean" &&
          (yes.default === undefined || yes.default === false) &&
          Object.keys(yes).every((key) => key === "type" || key === "default" || key === "description"));
      if (!compatibleYes) issues.push("flag yes must be an optional boolean defaulting to false");
      if (issues.length > 0) {
        let yesDeclaration = "absent";
        if (yes !== undefined) {
          yesDeclaration = compatibleYes ? "optional-boolean-default-false" : "incompatible";
        }
        throw new PluginDescriptorMismatchError({
          pluginName,
          kind: "commands",
          declared: [
            `id=${id}`,
            `namespace=${namespace}`,
            "bootstrap=valid",
            "resultSchema=schema",
            "streamingMode=absent-or-live",
            "flags.yes=absent-or-optional-boolean-default-false",
            "module.destructive=absent",
          ],
          provided: [
            `id=${String(spec.id)}`,
            `namespace=${String(spec.namespace)}`,
            `bootstrap=${String(spec.bootstrap)}`,
            `resultSchema=${Schema.isSchema(spec.resultSchema) ? "schema" : "non-schema"}`,
            `streamingMode=${streamingMode === undefined ? "absent" : String(streamingMode)}`,
            `flags.yes=${yesDeclaration}`,
            `module.destructive=${"destructive" in spec ? "present" : "absent"}`,
          ],
          message: `Plugin ${pluginName} command loader ${id} returned an invalid executable command spec: ${issues.join("; ")}.`,
          remediation: declared.remediation ?? executableSpecRemediation,
        });
      }
      if (cached === undefined) loaderCache.set(load, Promise.resolve(spec));
      return {
        ...spec,
        summary: descriptor.summary,
        ...(declared.flags === undefined ? {} : { flags: declared.flags }),
        ...(declared.policy === undefined ? {} : { destructive: declared.policy }),
      };
    },
    catch: (cause) =>
      cause instanceof PluginDescriptorMismatchError || cause instanceof PluginLoadError
        ? cause
        : new PluginLoadError({
            pluginName,
            message: `Plugin ${pluginName} command loader ${id} failed.`,
            cause,
            remediation: `Repair plugin ${pluginName} so command loader ${id} succeeds.`,
          }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () =>
        Effect.fail(
          new PluginLoadError({
            pluginName,
            message: `Plugin ${pluginName} command loader ${id} timed out.`,
            remediation: `Repair plugin ${pluginName} so its asynchronous command loader completes.`,
          }),
        ),
    }),
  );

const toolingSpec = (
  declaration: NormalizedToolingTask,
  task: ToolingTaskShape,
  plan: AppPlan,
): ExecutableCommandSpec => ({
  id: `app:${declaration.name}`,
  summary: declaration.summary ?? `Run ${declaration.name} tooling.`,
  namespace: "app",
  bootstrap: "tooling",
  resultSchema: Schema.Unknown,
  run: (input) =>
    Effect.flatMap(Effect.fromResult(takeNamedConsent(declaration, input.flags)), ({ yes, flags }) =>
      runEventToolingCommand({
        plan,
        name: declaration.name,
        task,
        input: { _tag: "NamedMaps", flags, args: input.args, passthroughArgv: input.argv },
        expectedInputRevision: declaration.input.revision,
        yes,
      }),
    ),
  completion: (result) =>
    commandCompletionFromExitCode(
      Schema.decodeUnknownSync(Schema.Struct({ exitCode: Schema.Number }))(result).exitCode,
    ),
});

type BuiltInEventCommandTarget = {
  readonly kind: "built-in";
  readonly spec: LandoCommandSpec;
  readonly builtIn: BuiltInCommandEntry;
};

type PluginEventCommandTarget = {
  readonly kind: "plugin";
  readonly spec: ResolvedPluginCommandSpec;
  readonly pluginName: string;
};

type ToolingEventCommandTarget = {
  readonly kind: "tooling";
  readonly spec: ExecutableCommandSpec;
  readonly toolingName: string;
  readonly toolingTask?: ToolingTaskShape;
  readonly toolingInput: NormalizedToolingTask["input"];
};

export type EventCommandTarget =
  | BuiltInEventCommandTarget
  | PluginEventCommandTarget
  | ToolingEventCommandTarget;

/** The commands an event step can name, as claims the ownership resolver reads. */
export const eventCommandClaims = (input: {
  readonly builtIns: ReadonlyArray<BuiltInCommandEntry>;
  readonly plugins: ReadonlyArray<GraphCommandCandidate>;
  readonly taskNames: ReadonlyArray<string>;
}): EventCommandClaims => ({
  builtIns: {
    ids: input.builtIns.map((entry) => entry.id),
    aliases: input.builtIns.flatMap((entry) =>
      resolveTopLevelAliases(entry.meta).map((alias) => [alias, entry.id] as const),
    ),
    topics: [],
  },
  taskNames: input.taskNames,
  plugins: input.plugins.map((candidate) => ({
    id: candidate.id,
    pluginName: candidate.pluginName,
    provenance: candidate.source,
    aliases: commandDescriptorAliases(candidate.descriptor),
  })),
});

const lookupFailure = (command: string, claims: EventCommandClaims): ToolingCommandLookupError => {
  const close = closestEventCommands(command, claims);
  return new ToolingCommandLookupError({
    message: `Unknown canonical command ${command}.`,
    target: command,
    targetKind: lookupTargetKind(command),
    remediation:
      close.length === 0
        ? "Use a registered built-in, plugin, or tooling canonical id."
        : `Did you mean ${close.join(", ")}?`,
    ...(close[0] === undefined ? {} : { commandId: close[0] }),
  });
};

const lookupEventCommandTarget = (
  command: string,
  runtimeContext: Context.Context<never>,
  builtIns: ReadonlyArray<BuiltInCommandEntry>,
  plan: AppPlan | undefined,
  retained: boolean,
): Effect.Effect<
  EventCommandTarget,
  | NotImplementedError
  | PluginDescriptorMismatchError
  | PluginLoadError
  | ToolingCommandLookupError
  | ToolingCompileError
  | Effect.Error<ReturnType<typeof resolveEventScriptTarget>>
> => {
  const graph = Context.getOption(runtimeContext, PluginContributionGraph);
  const tooling = plan === undefined ? undefined : effectiveToolingForPlan(plan);
  const pluginCommands = Option.isSome(graph) ? graph.value.commands : [];
  const claims = eventCommandClaims({
    builtIns,
    plugins: pluginCommands,
    taskNames: Object.keys(tooling ?? {}),
  });
  if (!canonicalCommandIdPattern.test(command)) {
    return Effect.fail(lookupFailure(command, claims));
  }
  const refusal = eventCommandRefusal(command, eventCommandsOf(builtIns.map(({ meta }) => meta)));
  if (refusal !== undefined) {
    const { message, remediation } = refusal;
    return Effect.fail(
      builtIns.some(({ id }) => id === command)
        ? new NotImplementedError({ commandId: command, message, remediation })
        : new ToolingCompileError({ tool: command, message, remediation }),
    );
  }
  const owner = eventCommandOwner(command, claims);
  // Other command owners can discover a different app or a script in the copied workspace.
  if (retained && owner !== "tooling")
    return Effect.fail(
      new ToolingCompileError({
        tool: command,
        message: "A retained scratch event command must name a task from its supplied configuration.",
        remediation: "Declare the task in the supplied scratch configuration and use app:<task>.",
      }),
    );
  const builtIn = owner === "built-in" ? builtIns.find((candidate) => candidate.id === command) : undefined;
  if (builtIn !== undefined) {
    return Effect.promise(() => builtIn.load()).pipe(
      Effect.map((spec): EventCommandTarget => ({ kind: "built-in", spec, builtIn })),
    );
  }
  const plugin =
    owner === "plugin" ? pluginCommands.find((candidate) => candidate.id === command) : undefined;
  const loadPlugin = (candidate: NonNullable<typeof plugin>) =>
    loadPluginSpec(candidate.id, candidate.pluginName, candidate.load, candidate.descriptor).pipe(
      Effect.tap((spec) =>
        recordLoadedCommandInputs(
          candidate,
          spec,
          () => Context.getOrUndefined(runtimeContext, PathsService)?.roots.userCacheRoot,
        ),
      ),
      Effect.map((spec): EventCommandTarget => ({ kind: "plugin", spec, pluginName: candidate.pluginName })),
    );
  const toolingName = isToolingTarget(command) ? command.slice(4) : undefined;
  const task = toolingName === undefined || owner !== "tooling" ? undefined : tooling?.[toolingName];
  if (task !== undefined && plan !== undefined && toolingName !== undefined) {
    return Effect.map(
      Effect.fromResult(normalizeToolingTask(toolingName, task, { path: plan.metadata.source })),
      (declaration): EventCommandTarget => ({
        kind: "tooling",
        spec: toolingSpec(declaration, task, plan),
        toolingName,
        toolingTask: task,
        toolingInput: declaration.input,
      }),
    );
  }
  const unclaimed: Effect.Effect<
    EventCommandTarget,
    PluginDescriptorMismatchError | PluginLoadError | ToolingCommandLookupError
  > = plugin === undefined ? Effect.fail(lookupFailure(command, claims)) : loadPlugin(plugin);
  // A script is tooling too, so it outranks a plugin command with the same id.
  if (plan !== undefined && toolingName !== undefined)
    return resolveEventScriptTarget(toolingName, plan).pipe(
      Effect.flatMap((target): typeof unclaimed =>
        target === undefined ? unclaimed : Effect.succeed(target),
      ),
    );
  return unclaimed;
};

export const resolveEventCommandTarget = (
  command: string,
  runtimeContext: Context.Context<never>,
  builtIns: ReadonlyArray<BuiltInCommandEntry>,
  plan?: AppPlan,
) =>
  plan === undefined
    ? lookupEventCommandTarget(command, runtimeContext, builtIns, plan, false)
    : Effect.flatMap(inlineScratchInvocation(plan), (scratch) =>
        lookupEventCommandTarget(command, runtimeContext, builtIns, plan, scratch !== undefined).pipe(
          Effect.tap((target) => {
            // Built-ins and plugins can discover the source app even outside the app namespace.
            // Only a tooling target receives the scratch plan itself.
            if (planAppKind(plan) !== "scratch" || target.kind === "tooling") return Effect.void;
            return Effect.fail(
              new ToolingCompileError({
                tool: command,
                message: `A scratch event cannot target its containers through ${command}.`,
                remediation: "Use a cmd step with a service or a task declared in this Landofile.",
              }),
            );
          }),
        ),
      );
