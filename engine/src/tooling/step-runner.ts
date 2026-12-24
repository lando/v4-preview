import {
  type InvocationProgram,
  bindToolingShellSite,
  compiledValueError,
  evaluateInvocationSite,
  instantiateInvocation,
  replaceSiteValue,
} from "@lando/landofile/compiled-sites";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigExpressionError, ToolingCompileError, ToolingStepConditionError } from "@lando/sdk/errors";
import type { ExpressionContext } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { shellDialectForService } from "@lando/sdk/landofile/execution-sites";
import type { EnvironmentValue, PublicRouteFact } from "@lando/sdk/schema";
import { Environment, EventForSelector, PortablePath } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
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

export const resolveLeaf = Effect.fnUntraced(function* (leaf: ToolingStepLeaf, context: ExpressionContext) {
  const sites = leaf.invocationSites ?? [];
  let value = yield* instantiateInvocation({
    value: leaf,
    sites: sites.filter((site) => leaf.kind !== "cmd" || site.path[0] !== "command"),
    context,
  });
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
      return { leaf: { ...resolved, vars }, context: { ...context, vars } };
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
        Effect.flatMap((resolved) => resolveLeaf(leaf, resolved)),
      ),
    resolveSelector,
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

/**
 * The service each run of a `cmd` step names, without running anything: one entry per `for` item.
 * Fails when a selector or the service reads a value that is not in `event`.
 */
export const resolveStepServices = Effect.fnUntraced(function* (
  node: ToolingStepNode,
  event: ExpressionContext["event"],
) {
  const leaf = node.kind === "for" ? node.body.leaf : node.leaf;
  if (leaf.kind !== "cmd") return [];
  const site = leaf.invocationSites?.find(isServiceSite);
  if (site === undefined) return [{ service: leaf.service, site }];
  const context: ExpressionContext = event === undefined ? {} : { event };
  const contexts =
    node.kind === "for"
      ? (yield* selectorIterations(yield* resolveSelector(node, context), context)).map(
          (item) => item.context,
        )
      : [context];
  return yield* Effect.forEach(contexts, (itemContext) =>
    Effect.try({
      try: () => Schema.decodeUnknownSync(Schema.String)(evaluateInvocationSite(site, itemContext)),
      catch: (cause) => compiledValueError(cause, { filePath: "<tooling-step>", pendingSites: [site] }),
    }).pipe(Effect.map((service) => ({ service, site }))),
  );
});

export type {
  ResolvedToolingCmdStepLeaf,
  ResolvedToolingCommandStepLeaf,
  ResolvedToolingStepLeaf,
  ResolvedToolingTaskStepLeaf,
  ToolingStepRunners,
} from "./step-runner-types.ts";
