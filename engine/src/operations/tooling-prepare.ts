import { type InvocationProgram, dynamicToolingNames, sitesUnder } from "@lando/landofile/compiled-sites";
import type { EventData } from "@lando/landofile/event-host-data";
import { toolingHostSites } from "@lando/landofile/host-code";
import { RedactionService } from "@lando/redaction/service";
import { mapFailureCause, projectToolingDiagnostic } from "@lando/sdk/command-result";
import { ToolingCompileError, ToolingExecError } from "@lando/sdk/errors";
import type { ExpressionContext } from "@lando/sdk/expressions";
import type { AppPlan, ToolingInputRevision, ToolingInvocationInput } from "@lando/sdk/schema";
import { createRedactor, isSecretInputName } from "@lando/sdk/secrets";
import { numberText } from "@lando/sdk/yaml";
import { Effect, Option } from "effect";
import { preflightToolingHost } from "../execution/tooling-preflight.ts";
import { toolingSourceResolverForPlan } from "../planner/effective-tooling.ts";
import { shownSitesForPlan } from "../planner/invocation-authority.ts";
import { holdsUserValues } from "../project-approval/container-use.ts";
import { isHostOnlyTask } from "../project-approval/environment-exposure.ts";
import { planEnvironmentGrants } from "../project-approval/exposure.ts";
import { toolingGrant } from "../project-approval/host-code.ts";
import {
  firedEventNeeds,
  requireFiredEvents,
  requirePlanEnvironment,
  requirePlanGrants,
} from "../project-approval/plan-exposure.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import { preserveInvocationRefusal } from "../tooling/event-errors.ts";
import { resolveToolingTaskShape } from "../tooling/step-runner.ts";
import { resolveInvocationServiceUrls } from "./invocation-service-urls.ts";
import { type CompileToolingInput, compileToolingInvocations } from "./tooling-compile.ts";
import type { ToolingConsent } from "./tooling-consent.ts";
import { makeDynamicToolingVarResolver } from "./tooling-dynamic-vars.ts";
import { type AskMissingToolingInput, admitToolingTask } from "./tooling-input-admission.ts";
import { validateToolingTargets } from "./tooling-targets.ts";

export const prepareToolingInvocation = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlan;
  readonly options: Omit<CompileToolingInput, "admitted"> &
    ToolingConsent & {
      readonly input?: ToolingInvocationInput;
      readonly expectedInputRevision?: ToolingInputRevision;
      readonly askMissingInput?: AskMissingToolingInput;
    };
  readonly sites: InvocationProgram;
  /** Where the task holds a value from the user's environment, unless the plan's own copy says so. */
  readonly environmentSites?: InvocationProgram;
  readonly context?: ExpressionContext;
  readonly eventData?: EventData | undefined;
  /** Set when the steps before and after the task run too, so one question covers them all. */
  readonly bracketed?: true;
}) {
  yield* preflightToolingHost(
    input.plan,
    input.options.lookupKey,
    input.options.task,
    input.bracketed === true,
  );
  const planValues = yield* registerPlanRedaction(input.plan);
  const normalizationSource = {
    ...(input.options.source.locate === undefined
      ? toolingSourceResolverForPlan(input.plan)(input.options.lookupKey)
      : input.options.source),
    task: input.options.lookupKey,
  };
  const approval = {
    name: input.options.lookupKey,
    task: input.options.task,
    sites: input.sites,
    shownSites: [
      ...(input.environmentSites ??
        sitesUnder(shownSitesForPlan(input.plan), ["tooling", input.options.lookupKey])),
      ...input.sites,
    ],
    locate: (path: import("@lando/sdk/schema").ValidationIssuePath) => {
      const origin = normalizationSource.locate?.(path);
      return {
        file:
          origin && "file" in origin ? (origin.file ?? normalizationSource.path) : normalizationSource.path,
        path: origin?.path ?? path,
      };
    },
  };
  const redactionTokens: string[] = [];
  const redaction = yield* Effect.serviceOption(RedactionService);
  const register = Effect.fnUntraced(function* (name: string, value: unknown) {
    const definition = input.options.task.vars?.[name];
    if (!(isSecretInputName(name) || (typeof definition === "object" && definition.sensitive === true)))
      return;
    if (
      (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") ||
      value === ""
    )
      return;
    const token = typeof value === "number" ? numberText(value) : String(value);
    redactionTokens.push(token);
    if (Option.isSome(redaction)) yield* redaction.value.registerValues([token]);
  });
  for (const [name, value] of Object.entries(input.context?.vars ?? {})) yield* register(name, value);
  const callerVars = input.context?.vars ?? {};
  const sites = input.sites.filter(
    (site) => site.path[0] !== "vars" || !Object.hasOwn(callerVars, String(site.path[1])),
  );
  const admitted = yield* admitToolingTask({
    plan: input.plan,
    ...input.options,
    name: input.options.lookupKey,
    sites: input.sites,
    placementSites: sites,
    source: normalizationSource,
  });
  redactionTokens.push(...admitted.redactionTokens);
  const { lookupKey } = input.options;
  const hooks =
    input.bracketed === true
      ? yield* firedEventNeeds(input.plan, [`pre-${lookupKey}`, `post-${lookupKey}`])
      : { steps: [], exposes: undefined, container: false };
  // A task that only may reach this computer is asked about once its inputs say that it does.
  const hostSites = toolingHostSites(input.options.task);
  const usesContainer =
    !isHostOnlyTask(input.options.task) &&
    holdsUserValues(input.plan, ["tooling", lookupKey], {
      task: input.options.task,
      sites: approval.shownSites,
    });
  const asks =
    hooks.steps.length > 0 ||
    hooks.exposes !== undefined ||
    hooks.container ||
    hostSites.some(({ reach }) => reach === "host") ||
    (usesContainer && hostSites.length === 0);
  const own = toolingGrant(approval, false);
  if (asks)
    yield* requireFiredEvents(
      input.plan,
      { ...hooks, container: hooks.container || usesContainer },
      own === undefined ? hooks.steps : [own, ...hooks.steps],
    );
  const forced = toolingGrant(approval, true);
  const authorizeHost =
    forced === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const environment = !asks && usesContainer ? yield* planEnvironmentGrants(input.plan) : [];
          yield* requirePlanGrants(input.plan, [forced, ...environment], asks ? "check" : "ask");
        });
  const authorizeContainer = usesContainer
    ? yield* Effect.cached(requirePlanEnvironment(input.plan, asks ? "check" : "ask"))
    : Effect.void;
  return yield* Effect.gen(function* () {
    const preparedInput = { ...admitted, redactionTokens };
    const name = input.options.lookupKey;
    const serviceExpressions = {
      sites,
      dynamicVars: dynamicToolingNames(input.options.task),
      callerVars: new Set(Object.keys(callerVars)),
    };
    const options = { ...input.options, source: normalizationSource, serviceExpressions };
    const serviceUrls = yield* resolveInvocationServiceUrls({
      plan: input.plan,
      tool: name,
      sites,
      effectivePath: (site) => ["tooling", name, ...site.path],
    });
    const context = {
      ...input.context,
      ...(serviceUrls === undefined ? {} : { services: { ...input.context?.services, ...serviceUrls } }),
      flags: admitted.values.flags,
      args: admitted.values.args,
      raw:
        admitted.invocation._tag === "RawArgv"
          ? admitted.invocation.argv
          : (admitted.invocation.passthroughArgv ?? []),
      task: {
        name,
        subnamespace: name.includes(":") ? name.slice(0, name.lastIndexOf(":")) : "",
        commandNamespace: "app",
        canonicalId: `app:${name}`,
      },
    };
    const resolved = yield* resolveToolingTaskShape(
      input.options.task,
      context,
      sites,
      {
        name: input.options.lookupKey,
        evaluate: makeDynamicToolingVarResolver({
          plan: input.plan,
          options,
          admitted: preparedInput,
          authorizeHost: () => authorizeHost,
          authorizeContainer,
        }),
        register,
        validate: (task) =>
          Effect.fromResult(validateToolingTargets(task, admitted.values, input.options.lookupKey)),
      },
      input.eventData,
    );
    const compiled = yield* compileToolingInvocations(
      {
        ...options,
        ...resolved,
        admitted: preparedInput,
      },
      input.plan,
    );
    if (compiled.invocations.some((invocation) => invocation.service === ":host")) yield* authorizeHost;
    if (compiled.invocations.some((invocation) => invocation.service !== ":host")) yield* authorizeContainer;
    return { ...compiled, admitted: preparedInput, authorizeHost };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const redactor = Option.isSome(redaction)
          ? yield* redaction.value.forProfile("secrets")
          : createRedactor("secrets", {
              values: [...planValues.substring, ...redactionTokens],
              wholeTokenValues: planValues.wholeToken,
            });
        return yield* Effect.failCause(
          mapFailureCause(cause, (error) => {
            switch (error._tag) {
              case "ToolingCompileError":
                return preserveInvocationRefusal(
                  error,
                  new ToolingCompileError(projectToolingDiagnostic(error, redactor)),
                );
              case "ToolingExecError":
                return new ToolingExecError({
                  ...error,
                  message: redactor.redactString(error.message),
                  remediation: redactor.redactString(error.remediation),
                });
              default:
                return error;
            }
          }),
        );
      }),
    ),
  );
});
