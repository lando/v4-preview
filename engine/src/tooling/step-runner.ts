import {
  type InvocationProgram,
  bindToolingShellSite,
  compiledValueError,
  evaluateInvocationSite,
  instantiateInvocation,
  replaceSiteValue,
} from "@lando/landofile/compiled-sites";
import {
  type EventData,
  asText,
  firstRefusedRead,
  isEventVariable,
  withholdEvent,
} from "@lando/landofile/event-host-data";
import { type EventHostTargets, eventStepHostCode } from "@lando/landofile/host-code";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigExpressionError, ToolingCompileError, ToolingStepConditionError } from "@lando/sdk/errors";
import type { ExpressionContext } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { readsServiceUrl, shellDialectForService } from "@lando/sdk/landofile/execution-sites";
import type { EnvironmentValue, PublicRouteFact } from "@lando/sdk/schema";
import { Environment, EventForSelector, PortablePath } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { eventDataError, hostByExpressionError } from "./event-errors.ts";
import { eventExpressionContext } from "./event-expression-context.ts";
import { compileSelector } from "./step-compiler.ts";
import { runToolingStepProgramWith, selectorIterations } from "./step-executor.ts";
import type {
  ToolingStepForNode,
  ToolingStepLeaf,
  ToolingStepNode,
  ToolingStepProgram,
} from "./step-program.ts";
import type { ToolingStepRunners } from "./step-runner-types.ts";

const Base = {
  authoredIndex: Schema.Number,
  source: Schema.optionalKey(Schema.Literals(["host", "project"])),
  silent: Schema.Boolean,
  ignoreError: Schema.Boolean,
};
const ResolvedCmd = Schema.Struct({
  ...Base,
  kind: Schema.Literal("cmd"),
  command: Schema.String,
  service: Schema.optionalKey(Schema.String),
  dir: Schema.optionalKey(PortablePath),
  user: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Environment),
  ephemeral: Schema.optionalKey(Schema.Literal(true)),
});
const ResolvedService = Schema.Struct({ service: Schema.String });
const ResolvedTask = Schema.Struct({
  ...Base,
  kind: Schema.Literal("task"),
  task: Schema.String,
  vars: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  flags: Schema.optionalKey(Schema.Struct({ yes: Schema.optionalKey(Schema.Boolean) })),
});
const ResolvedCommand = Schema.Struct({
  ...Base,
  kind: Schema.Literal("command"),
  command: Schema.String,
  flags: Schema.Record(Schema.String, Schema.Unknown),
  args: Schema.Record(Schema.String, Schema.Unknown),
  raw: Schema.Array(Schema.String),
});

export { type DynamicToolingVarResolver, resolveToolingTaskShape } from "./task-shape.ts";

export const conditionAllows = (condition: ToolingStepLeaf["condition"], context: ExpressionContext) => {
  if (condition === undefined || typeof condition === "boolean") return Effect.succeed(condition ?? true);
  const expression = typeof condition === "string" ? condition : condition.expression;
  return Effect.try({
    try: () => {
      if (typeof condition === "string")
        throw new ToolingStepConditionError({
          message: "Unrecorded string predicates are not executable.",
          condition,
          remediation: "Use a recorded authored expression or a boolean literal.",
        });
      const value = evaluateInvocationSite(condition, context);
      if (typeof value !== "boolean")
        throw new ToolingStepConditionError({
          message: "Tooling step condition must evaluate to a boolean.",
          condition: expression,
          remediation: "Use a whole expression that evaluates to a boolean.",
        });
      return value;
    },
    catch: (cause) =>
      cause instanceof ToolingStepConditionError
        ? cause
        : new ToolingStepConditionError({
            message: "Tooling step condition evaluation failed.",
            condition: expression,
            cause,
            remediation: "Use a whole expression that evaluates to a boolean.",
          }),
  });
};

/**
 * Whether a project step, or the task it names, has host code: the question lint and planning ask. A name
 * that no task has may belong to a script or a plugin, so it counts.
 */
const hasHostCode = (leaf: ToolingStepLeaf, tasks: EventHostTargets["tasks"]): boolean => {
  if (leaf.source !== "project") return false;
  const step =
    leaf.kind === "cmd"
      ? { cmd: leaf.command, ...(leaf.service === undefined ? {} : { service: leaf.service }) }
      : leaf.kind === "command"
        ? { ...leaf, lando: leaf.command }
        : leaf;
  return eventStepHostCode(step, { tasks, isScript: () => true }).length > 0;
};

/** Fills in the `task` or `lando` name, which decides whether the rest of the step has host code. */
const nameLeaf = Effect.fnUntraced(function* (leaf: ToolingStepLeaf, context: ExpressionContext) {
  if (leaf.kind === "cmd") return leaf;
  const sites = (leaf.invocationSites ?? []).filter(({ path }) => path[0] === leaf.kind);
  const value = yield* instantiateInvocation({ value: leaf, sites, context });
  const name = String(isPlainRecord(value) ? value[leaf.kind] : undefined);
  return leaf.kind === "task" ? { ...leaf, task: name } : { ...leaf, command: name };
});

/**
 * Fills in the expressions of a step. This is the one place that decides what they can read, before any
 * of them has a value. A step with host code can't read `event.*`, so no field, known here or not, gives
 * the host a value that nobody approved. Only its `LANDO_EVENT_` variables get the event. A `task:` step
 * hands the same two contexts to the task's own fields, which only its run can fill in.
 */
export const resolveLeaf = Effect.fnUntraced(function* (
  leaf: ToolingStepLeaf,
  given: ExpressionContext,
  tasks: EventHostTargets["tasks"] = {},
) {
  const sites = leaf.invocationSites ?? [];
  // The steps before and after a task have no event, so nothing in them can change after the approval.
  const withheld: { readonly context: ExpressionContext; readonly eventData?: EventData } =
    given.event !== undefined && hasHostCode(yield* nameLeaf(leaf, given), tasks)
      ? withholdEvent(given, leaf.loopReadsEvent === true)
      : { context: given };
  const { context, eventData } = withheld;
  if (eventData !== undefined) {
    const refused = firstRefusedRead(sites, eventData);
    if (refused !== undefined) return yield* eventDataError(refused.source.path);
  }
  const fields = sites.filter((site) => leaf.kind !== "cmd" || site.path[0] !== "command");
  let value = yield* instantiateInvocation({
    value: leaf,
    sites: fields.filter(({ path }) => !isEventVariable(path)),
    context,
  });
  value = yield* instantiateInvocation({
    value,
    sites: fields.filter(({ path }) => isEventVariable(path)).map(asText),
    context: { ...context, ...eventData },
  });
  // Only text that was planned may say `:host`, since the approval covers nothing else.
  if (
    leaf.kind === "cmd" &&
    leaf.source === "project" &&
    leaf.service !== ":host" &&
    isPlainRecord(value) &&
    value.service === ":host"
  )
    return yield* hostByExpressionError(sites.find(isServiceSite)?.source.path ?? ["service"]);
  const locate = (cause: unknown): ConfigExpressionError =>
    compiledValueError(cause, { filePath: "<tooling-step>", value, pendingSites: sites });
  const bindings: Record<string, EnvironmentValue> = {};
  if (leaf.kind === "cmd") {
    const dialect = shellDialectForService(isPlainRecord(value) ? value.service : undefined);
    for (const site of sites.filter((site) => site.path[0] === "command")) {
      const bound = yield* Effect.try({
        try: () =>
          bindToolingShellSite(site, context, new Set(Object.keys(context.vars ?? {})), leaf.env, dialect),
        catch: (cause) =>
          cause instanceof ToolingCompileError || cause instanceof ConfigExpressionError
            ? cause
            : locate(cause),
      });
      Object.assign(bindings, bound.env);
      value = replaceSiteValue(value, site.path, bound.text);
    }
  }
  switch (leaf.kind) {
    case "cmd": {
      const resolved = yield* Schema.decodeUnknownEffect(ResolvedCmd)(value).pipe(mapFailures(locate));
      const serviceSite = sites.find(isServiceSite);
      return {
        leaf: {
          ...resolved,
          ...(serviceSite === undefined ? {} : { serviceSite }),
          ...(Object.keys(bindings).length === 0 ? {} : { env: { ...resolved.env, ...bindings } }),
        },
        context,
      };
    }
    case "command":
      return {
        leaf: yield* Schema.decodeUnknownEffect(ResolvedCommand)(value).pipe(mapFailures(locate)),
        context,
      };
    case "task": {
      const resolved = yield* Schema.decodeUnknownEffect(ResolvedTask)(value).pipe(mapFailures(locate));
      const vars = { ...context.vars, ...resolved.vars };
      return {
        leaf: { ...resolved, vars, ...(eventData === undefined ? {} : { eventData }) },
        context: { ...context, vars },
      };
    }
    default:
      return leaf satisfies never;
  }
});

/** Resolves the public route facts a step's sites read; undefined when they read none. */
export type ToolingStepServiceUrls = (
  sites: InvocationProgram,
) => Effect.Effect<
  Readonly<Record<string, Readonly<Record<PublicRouteFact, string>>>> | undefined,
  ToolingCompileError
>;

const withServiceUrls = (
  resolve: ToolingStepServiceUrls | undefined,
  sites: InvocationProgram,
  context: ExpressionContext,
): Effect.Effect<ExpressionContext, ToolingCompileError> =>
  resolve === undefined || sites.length === 0
    ? Effect.succeed(context)
    : Effect.map(resolve(sites), (urls) =>
        urls === undefined ? context : { ...context, services: { ...context.services, ...urls } },
      );

/** Public URLs resolve per leaf, where its predicate or body is evaluated, never for the whole program. */
export const runToolingStepProgram = <E, A>(
  program: ToolingStepProgram,
  context: ExpressionContext,
  runners: ToolingStepRunners<E, A>,
  serviceUrls?: ToolingStepServiceUrls,
  tasks: EventHostTargets["tasks"] = {},
) =>
  runToolingStepProgramWith(program, context, runners, {
    conditionAllows: (condition, leafContext) =>
      typeof condition === "object"
        ? withServiceUrls(serviceUrls, [condition], leafContext).pipe(
            Effect.flatMap((resolved) => conditionAllows(condition, resolved)),
          )
        : conditionAllows(condition, leafContext),
    resolveLeaf: (leaf, leafContext) =>
      withServiceUrls(serviceUrls, leaf.invocationSites ?? [], leafContext).pipe(
        Effect.flatMap((resolved) => resolveLeaf(leaf, resolved, tasks)),
      ),
    resolveSelector: (node, given) => {
      if (given.event === undefined || !hasHostCode(node.body.leaf, tasks))
        return resolveSelector(node, given);
      // `item` can carry a project setting to a variable, where no check would see it.
      const { plan: _plan, ...event } = given.event;
      return resolveSelector(node, { ...given, event });
    },
  });

const resolveSelector = Effect.fnUntraced(function* (node: ToolingStepForNode, context: ExpressionContext) {
  if (node.selectorInvocation === undefined) return node.selector;
  const { value, sites } = node.selectorInvocation;
  const instantiated = yield* instantiateInvocation({ value, sites, context });
  const locate = (cause: unknown) =>
    compiledValueError(cause, { filePath: "<tooling-selector>", value: instantiated, pendingSites: sites });
  const decoded = yield* Schema.decodeUnknownEffect(EventForSelector)(instantiated).pipe(mapFailures(locate));
  return yield* compileSelector(decoded).pipe(mapFailures(locate));
});

const isServiceSite = (site: InvocationProgram[number]) =>
  site.path.length === 1 && site.path[0] === "service";

/** One run of a `cmd` step: its `for` item, and the service it names or why Lando can't tell. */
interface StepServiceRun {
  readonly key?: string | number;
  readonly site?: InvocationProgram[number] | undefined;
  readonly service: Result.Result<
    string | undefined,
    { readonly field: "service" | "for"; readonly error: { readonly message: string } }
  >;
}

/**
 * The service each run of a `cmd` step names, without running anything: one entry per `for` item
 * whose condition lets it run. The step's own run reads the same values, so a service that can't be
 * resolved here can't be resolved then either. Only that run knows public route facts, which a
 * condition can read, so such a condition counts as met.
 */
export const resolveStepServices = Effect.fnUntraced(function* (
  node: ToolingStepNode,
  event: ExpressionContext["event"],
): Effect.fn.Return<readonly StepServiceRun[]> {
  const leaf = node.kind === "for" ? node.body.leaf : node.leaf;
  if (leaf.kind !== "cmd") return [];
  const site = leaf.invocationSites?.find(isServiceSite);
  const condition =
    typeof leaf.condition === "object" && readsServiceUrl(leaf.condition.template) ? true : leaf.condition;
  const context = eventExpressionContext(event);
  let iterations: ReadonlyArray<{ readonly context: ExpressionContext; readonly key?: string | number }> = [
    { context },
  ];
  if (node.kind === "for") {
    const selector = yield* Effect.result(resolveSelector(node, context));
    if (Result.isFailure(selector))
      return [
        {
          service:
            site === undefined
              ? Result.succeed(leaf.service)
              : Result.fail({ field: "for", error: selector.failure }),
        },
      ];
    iterations = yield* selectorIterations(selector.success, context);
  }
  const runs = yield* Effect.forEach(
    iterations,
    Effect.fnUntraced(function* ({ context: itemContext, key }): Effect.fn.Return<readonly StepServiceRun[]> {
      // A condition that fails to evaluate is the step's own failure to report, so the item still counts.
      if (!(yield* conditionAllows(condition, itemContext).pipe(Effect.orElseSucceed(() => true)))) return [];
      const item = key === undefined ? {} : { key };
      if (site === undefined) return [{ ...item, service: Result.succeed(leaf.service) }];
      const service = yield* instantiateInvocation({
        value: { service: leaf.service },
        sites: [site],
        context: itemContext,
      }).pipe(
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(ResolvedService)(value).pipe(
            mapFailures((cause) =>
              compiledValueError(cause, { filePath: "<tooling-step>", value, pendingSites: [site] }),
            ),
          ),
        ),
        Effect.result,
      );
      return [
        {
          ...item,
          site,
          service: Result.isSuccess(service)
            ? Result.succeed(service.success.service)
            : Result.fail({ field: "service", error: service.failure }),
        },
      ];
    }),
  );
  return runs.flat();
});

export type {
  ResolvedToolingCmdStepLeaf,
  ResolvedToolingCommandStepLeaf,
  ResolvedToolingStepLeaf,
  ResolvedToolingTaskStepLeaf,
  ToolingStepRunners,
} from "./step-runner-types.ts";
