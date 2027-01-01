import { sitesUnder } from "@lando/landofile/compiled-sites";
import { isTemplated } from "@lando/landofile/host-code";
import {
  RedactionService,
  collectSecretStructuralValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileEventStepFailedError, NotImplementedError, ToolingCompileError } from "@lando/sdk/errors";
import { MessageInfoEvent, PostInitEvent, PreInitEvent } from "@lando/sdk/events";
import type { ExpressionContext } from "@lando/sdk/expressions";
import type {
  AppPlan,
  EventStep,
  EventStepPlan,
  LandoCommandWarning,
  LandofileEventName,
  LandofileEventsOutcome,
} from "@lando/sdk/schema";
import { LANDO_HOST_EVENT_ENV, ServiceName, isDownRunStatus } from "@lando/sdk/schema";
// allow: SIZE_OK - the lifecycle bracket owns admission, execution, and failure compensation as one scoped coordinator.
import {
  BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  type LandoEvent,
  ProcessRunner,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ShellRunner,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Option, Result } from "effect";
import { resolvePlanAgentEnvAllowlist } from "../config/agent-env-policy.ts";
import { isAdmissionError } from "../execution/admission.ts";
import { mapFailureErrors, settleOrdinaryFailure } from "../lifecycle/failure-compensation.ts";
import { effectiveToolingForPlan } from "../planner/effective-tooling.ts";
import { invocationAuthorityForPlan } from "../planner/invocation-authority.ts";
import { admitRecordedApp, planAppKind } from "../providers/app-placement.ts";
import { scratchProjectRoot } from "../scratch-app/identity.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { diagnosticRedactionOptions } from "../services/diagnostic-redaction.ts";
import { EventCommandExecutor } from "../services/event-command-executor.ts";
import { noteEventSteps } from "../services/operation-images.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import {
  type EventRuntimeError,
  isEventBoundaryError,
  isEventRuntimeError,
} from "../tooling/event-errors.ts";
import { eventExpressionContext } from "../tooling/event-expression-context.ts";
import { EventStepCompileError, compileEventStepProgram } from "../tooling/step-compiler.ts";
import type { ToolingCommandStepLeaf } from "../tooling/step-program.ts";
import { runToolingStepProgram } from "../tooling/step-runner.ts";
import { EventInvocationSignal, runCanonicalCommand, withinEventInvocation } from "./event-invocation.ts";
import { isEphemeralStep, isTeardownPreEvent } from "./event-step-availability.ts";
import { eventStepFailure, eventStepFailureSource, rememberEventStepSource } from "./event-step-failure.ts";
import { eventStepFile, eventStepLabel } from "./event-step-identity.ts";
import { type EventRedactionSources, makeEventStepRunners } from "./event-step-runtime.ts";
import { type EventStepService, eventStepServices } from "./event-step-services.ts";
import { resolveInvocationServiceUrls } from "./invocation-service-urls.ts";
import type { CompiledTooling, PrepareContainerStep } from "./tooling-compile.ts";

interface EventRedactor {
  readonly redactString: (value: string) => string;
}

const authoredStepKind = (step: EventStep): "cmd" | "task" | "command" => {
  if (typeof step === "string") return "cmd";
  if ("task" in step && step.task !== undefined) return "task";
  if ("lando" in step && step.lando !== undefined) return "command";
  return "cmd";
};

const eventError = (
  error: unknown,
  event: LandofileEventName,
  step: EventStep,
  redactor: EventRedactor,
  source?: "host" | "project",
  sourceIndex = 0,
): EventRuntimeError => {
  if (isEventRuntimeError(error)) {
    return error;
  }
  const identity =
    error instanceof EventStepCompileError
      ? { index: error.authoredIndex, kind: error.kind }
      : { index: sourceIndex, kind: authoredStepKind(step) };
  const failure = error instanceof EventStepCompileError ? error.cause : error;
  const stepSource = error instanceof EventStepCompileError ? error.source : source;
  // Failures that reach this point happened outside a step's process: compiling the program or
  // evaluating a predicate or selector. None of them has an exit code.
  return eventStepFailure(
    { event, label: eventStepLabel(event, stepSource, identity.index), source: stepSource, ...identity },
    failure,
    redactor,
  );
};

const publishInfo = Effect.fnUntraced(function* (body: string) {
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isNone(events)) return;
  yield* events.value
    .publish(MessageInfoEvent.make({ body, timestamp: DateTime.nowUnsafe() }))
    .pipe(Effect.ignore);
});

const hostStepService = (step: EventStep, primary: string | undefined): string | undefined => {
  if (typeof step === "string") return primary;
  if ("lando" in step && step.lando !== undefined) return undefined;
  if ("service" in step && step.service !== undefined) return step.service;
  return primary;
};

const inspectHostContainer = Effect.fnUntraced(function* (
  plan: AppPlan,
  service: string,
  provider: RuntimeProviderShape,
) {
  if (!Object.hasOwn(plan.services, service)) return "absent" as const;
  return yield* provider.inspect({ app: plan.id, service: ServiceName.make(service), plan }).pipe(
    Effect.map((info) => info.status),
    Effect.catch((error) =>
      typeof error === "object" && error !== null && "_tag" in error && error._tag === "ServiceNotFoundError"
        ? Effect.succeed("absent" as const)
        : Effect.fail(error),
    ),
  );
});

/** A project step Lando skips because it runs before teardown and has no running service to run in. */
export type UnavailableTeardownStep = {
  readonly event: LandofileEventName;
  readonly index: number;
  /** The service's name, or its authored expression when that can't be resolved. */
  readonly service: string;
  /** Only some of the step's loop items are skipped; its other items run. */
  readonly partial?: true;
} & (
  | { readonly cause: "down"; readonly status: string }
  /** The app has no such service, so starting the app would not help. */
  | { readonly cause: "unknown-service"; readonly remediation: string }
  /** The step's `service` has no value, or an expression picked `:host`. `service` and `reason` are redacted. */
  | { readonly cause: "unresolved-service"; readonly reason: string; readonly remediation: string }
);

const skippedStepLabel = (step: {
  readonly event: LandofileEventName;
  readonly index: number;
  readonly partial?: boolean;
}): string => `Skipped ${step.partial === true ? "part of " : ""}events.${step.event}[${step.index}]`;

const resolveCompiledSteps = Effect.fnUntraced(function* (
  plan: AppPlan,
  event: LandofileEventName,
  context: { readonly redactor: EventRedactor; readonly payload: ExpressionContext["event"] },
) {
  const compiled = plan.events?.[event] ?? [];
  const primary = plan.primaryService;
  const selection: readonly unknown[] | undefined = Array.isArray(context.payload?.services)
    ? context.payload.services
    : undefined;
  // A different engine's silence is not evidence that a service is down.
  const provider = yield* Effect.cached(
    Effect.gen(function* () {
      const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
      if (Option.isNone(registry)) return undefined;
      const applied = yield* registry.value.readAppliedPlanStrict(plan);
      const selected = yield* registry.value.select(plan);
      return yield* admitRecordedApp(selected, planAppKind(plan), [applied]);
    }),
  );
  /** The status that stops `entry` from running in `service`, or undefined when it can run. */
  const downStatus = Effect.fnUntraced(
    function* (_entry: EventStepPlan, service: string) {
      const selected = yield* provider;
      if (selected === undefined) return undefined;
      const status = yield* inspectHostContainer(plan, service, selected);
      return isDownRunStatus(status) ? status : undefined;
    },
    (effect, entry) =>
      effect.pipe(
        mapFailures((error) =>
          eventError(error, event, entry.step, context.redactor, entry.source, entry.sourceIndex),
        ),
      ),
  );
  const resolved: EventStepPlan[] = [];
  const unavailable: UnavailableTeardownStep[] = [];
  /** The items of a looped step that are skipped, while its other items run. */
  const skippedItems = new Map<number, ReadonlySet<unknown>>();
  for (const entry of compiled) {
    if (entry.status !== "active") {
      resolved.push(entry);
      continue;
    }
    if (entry.source === "host") {
      const service = hostStepService(entry.step, primary);
      const status =
        service === undefined || service === ":host" ? undefined : yield* downStatus(entry, service);
      const skipReason =
        status === "absent" ? `service ${service} is not running` : `service ${service} is ${status}`;
      resolved.push(status === undefined ? entry : { ...entry, status: "skipped", skipReason });
      continue;
    }
    const teardown = isTeardownPreEvent(event);
    const templated =
      typeof entry.step !== "string" && "service" in entry.step && isTemplated(entry.step.service ?? "");
    if (authoredStepKind(entry.step) !== "cmd" || (selection === undefined && !teardown && !templated)) {
      resolved.push(entry);
      continue;
    }
    const services = yield* eventStepServices(plan, event, entry, context.payload);
    const skipped = new Set<EventStepService>();
    const stepUnavailable: UnavailableTeardownStep[] = [];
    const notices: string[] = [];
    for (const { target } of services ?? []) {
      const step = { event, index: entry.sourceIndex };
      if (target.kind === "unresolved") {
        // Reported before the event's first step starts, except when the app must still come down.
        if (target.refusal !== undefined && event !== "pre-stop" && event !== "pre-destroy")
          return yield* Effect.fail(
            eventError(target.refusal, event, entry.step, context.redactor, "project", entry.sourceIndex),
          );
        // Teardown must not stop on a step that can never run; any other event reports its failure.
        if (!teardown) continue;
        skipped.add(target);
        stepUnavailable.push({
          ...step,
          cause: "unresolved-service",
          service: context.redactor.redactString(target.expression),
          reason: context.redactor.redactString(target.reasons.join(" ")),
          remediation: target.remediation,
        });
        continue;
      }
      const service = target.name;
      if (service === undefined || service === ":host") continue;
      // A name the app doesn't have needs no provider to judge, and no start brings it up.
      if (target.kind === "unknown" && teardown) {
        skipped.add(target);
        stepUnavailable.push({
          ...step,
          service,
          cause: "unknown-service",
          remediation: target.remediation,
        });
        continue;
      }
      // A one-off container needs neither a running service nor one in the selection.
      if (isEphemeralStep(entry.step)) continue;
      const unselected = selection !== undefined && !selection.includes(service);
      if (!unselected && !teardown) continue;
      const status = yield* downStatus(entry, service);
      if (status === undefined) continue;
      // A down container cannot run a step, so the step is skipped rather than failed.
      skipped.add(target);
      if (unselected)
        notices.push(
          target.kind === "known"
            ? `service ${service} is not running.`
            : `this app has no service ${service}. ${target.remediation}`,
        );
      else stepUnavailable.push({ ...step, service, cause: "down", status });
    }
    // No item of a refused step runs.
    const refused = services?.some(
      ({ target }) => target.kind === "unresolved" && target.refusal !== undefined,
    );
    const partial = refused !== true && skipped.size > 0 && skipped.size < (services?.length ?? 0);
    const label = skippedStepLabel({ event, index: entry.sourceIndex, partial });
    for (const notice of notices) yield* publishInfo(`${label}: ${notice}`);
    unavailable.push(...stepUnavailable.map((step) => (partial ? { ...step, partial } : step)));
    if (skipped.size === 0 || partial) resolved.push(entry);
    if (partial)
      skippedItems.set(
        entry.sourceIndex,
        new Set(services?.flatMap(({ target, items }) => (skipped.has(target) ? [...items] : []))),
      );
  }
  return { steps: resolved, unavailable, skippedItems };
});

const inspectRedactorFor = Effect.fnUntraced(function* (plan: AppPlan) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const planValues = yield* registerPlanRedaction(plan);
  return Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", {
        ...(yield* diagnosticRedactionOptions(planValues.substring)),
        wholeTokenValues: planValues.wholeToken,
      })
    : { redactString: () => "Provider inspection failed." };
});

/**
 * The project steps of a teardown-side `pre-*` event that would be skipped because their service
 * is down, missing, or can't be resolved, so a data-removing caller can decide before anything runs.
 */
export const unavailableTeardownSteps = Effect.fn("AppOperation.unavailableTeardownSteps")(function* (
  plan: AppPlan,
  event: LandofileEventName,
  payload: ExpressionContext["event"],
): Effect.fn.Return<ReadonlyArray<UnavailableTeardownStep>, EventRuntimeError> {
  if (!isTeardownPreEvent(event)) return [];
  const redactor = yield* inspectRedactorFor(plan);
  return (yield* resolveCompiledSteps(plan, event, { redactor, payload })).unavailable;
});

const publishUnavailableTeardownSteps = (plan: AppPlan, steps: ReadonlyArray<UnavailableTeardownStep>) =>
  publishCommandWarnings(
    steps.map((step): LandoCommandWarning => {
      const { event, index, service } = step;
      const context = { app: String(plan.id), event, index: String(index), service };
      const code = "LANDO_EVENT_STEP_SKIPPED";
      const label = skippedStepLabel(step);
      switch (step.cause) {
        case "unresolved-service":
          return {
            code,
            message: `${label}: Lando can't use its \`service\`. ${step.reason}`,
            remediation: step.remediation,
            context: { ...context, status: step.cause },
          };
        case "unknown-service":
          return {
            code,
            message: `${label}: this app has no service ${service}.`,
            remediation: step.remediation,
            context: { ...context, status: step.cause },
          };
        case "down":
          return {
            code,
            message: `${label}: service ${service} is not running${step.status === "absent" ? "" : ` (${step.status})`}.`,
            remediation: `Run \`lando start -s ${service}\` first when this step must run, or set service: ":host" on it.`,
            context: { ...context, status: step.status },
          };
        default:
          return step satisfies never;
      }
    }),
  );

/**
 * Destroy runs `post-stop` after it removed the app's containers and possibly its storage, so an
 * ephemeral step there has no service to copy and would recreate volumes. Skip each with a warning.
 */
export const skipEphemeralSteps = Effect.fnUntraced(function* (
  plan: AppPlan,
  event: LandofileEventName,
  payload: ExpressionContext["event"],
) {
  const steps = plan.events?.[event] ?? [];
  const skipped = new Set(steps.filter((entry) => entry.status === "active" && isEphemeralStep(entry.step)));
  if (skipped.size === 0) return plan;
  const reason = "lando destroy removed its service";
  const targets = yield* Effect.forEach(
    [...skipped],
    Effect.fnUntraced(function* (entry) {
      const services = yield* eventStepServices(plan, event, entry, payload);
      // A step that doesn't compile names no service. One with no runs left has nothing to report.
      if (services === undefined) return [{ entry, service: undefined }];
      return services.map(({ target }) => ({
        entry,
        service: target.kind === "unresolved" ? undefined : target.name,
      }));
    }),
  );
  yield* publishCommandWarnings(
    targets.flat().map(({ entry, service }) => {
      return {
        code: "LANDO_EVENT_STEP_SKIPPED" as const,
        message: `Skipped events.${event}[${entry.sourceIndex}]: ${reason}, so no one-off container${service === undefined ? "" : ` of ${service}`} can run it.`,
        remediation: "Move the step to pre-stop or pre-destroy to run it before Lando removes the app.",
        context: {
          app: String(plan.id),
          event,
          index: String(entry.sourceIndex),
          service: service ?? "",
          status: "removed",
        },
      };
    }),
  );
  return {
    ...plan,
    events: {
      ...plan.events,
      [event]: steps.map((entry) =>
        skipped.has(entry) ? { ...entry, status: "skipped" as const, skipReason: reason } : entry,
      ),
    },
  };
});

export const runAppEvent = Effect.fn("AppOperation.runEvent")(function* (
  plan: AppPlan,
  event: LandofileEventName,
  payload?: ExpressionContext["event"],
  options: {
    readonly signal?: AbortSignal;
    readonly defaultService?: CompiledTooling["bracketService"];
    /** Prepares an idle container target before a step execs; only task brackets pass one. */
    readonly prepareContainerStep?: PrepareContainerStep<unknown>;
  } = {},
): Effect.fn.Return<void, EventRuntimeError> {
  const signal = options.signal ?? (yield* EventInvocationSignal);
  const redactionOption = yield* Effect.serviceOption(RedactionService);
  const planValues = yield* registerPlanRedaction(plan);
  const resolution = yield* resolveCompiledSteps(plan, event, {
    redactor: yield* inspectRedactorFor(plan),
    payload,
  });
  yield* publishUnavailableTeardownSteps(plan, resolution.unavailable);
  const compiled = resolution.steps;
  const skippedByHostGuard = compiled.some(
    (entry) => entry.source === "host" && entry.skipReason === `${LANDO_HOST_EVENT_ENV}=1`,
  );
  if (skippedByHostGuard) {
    yield* publishInfo(`Skipping hostEvents because ${LANDO_HOST_EVENT_ENV}=1.`);
  } else {
    for (const entry of compiled) {
      if (entry.status !== "skipped" || entry.source !== "host") continue;
      yield* publishInfo(
        `Skipped ${eventStepLabel(event, "host", entry.sourceIndex)}: ${entry.skipReason ?? "skipped"}.`,
      );
    }
  }
  const runnable = compiled.filter((entry) => entry.status === "active");
  const first = runnable[0];
  if (first === undefined) return;
  return yield* withinEventInvocation(
    { app: plan.id, event, file: eventStepFile(first.source, plan.metadata.source) },
    Effect.gen(function* () {
      const eventsOption = yield* Effect.serviceOption(EventService);
      const privateFileAccess = yield* Effect.serviceOption(PrivateFileAccessService);
      const shellRunner = yield* Effect.serviceOption(ShellRunner);
      if (Option.isNone(eventsOption) || Option.isNone(redactionOption) || Option.isNone(privateFileAccess)) {
        return yield* Effect.fail(
          rememberEventStepSource(
            new LandofileEventStepFailedError({
              message: `Event ${eventStepLabel(event, first.source, first.sourceIndex)} requires the app event runtime.`,
              event,
              index: first.sourceIndex,
              kind: authoredStepKind(first.step),
              outputTail: "",
              remediation: "Run the lifecycle command with the app bootstrap layer.",
            }),
            first.source,
          ),
        );
      }
      const publicValues = planValues.publicValues;
      const redactor = yield* redactionOption.value.forProfile(
        "secrets",
        yield* diagnosticRedactionOptions(planValues.substring),
      );
      const collectRecords = (records: EventRedactionSources["env"]): string[] =>
        (records ?? []).flatMap((record) => {
          if (record === undefined) return [];
          return Object.entries(record).flatMap(([name, value]) =>
            (Array.isArray(value) ? value : [value]).flatMap((occurrence) =>
              typeof occurrence === "string"
                ? collectSecretStructuralValues({ [name]: occurrence }, publicValues)
                : [],
            ),
          );
        });
      const redactorFor = Effect.fnUntraced(function* (sources: EventRedactionSources) {
        const envValues = (sources.env ?? []).flatMap((record) =>
          Object.entries(record ?? {}).flatMap(([name, value]) =>
            (Array.isArray(value) ? value : [value]).flatMap((occurrence) =>
              typeof occurrence === "string" ? [{ [name]: occurrence }] : [],
            ),
          ),
        );
        const values = yield* registerPlanRedaction(plan, envValues);
        const redactionTokens = [
          ...new Set([
            ...(sources.directTokens ?? []),
            ...values.substring,
            ...collectRecords(sources.input),
          ]),
        ];
        yield* redactionOption.value.registerValues(redactionTokens);
        const scopeOptions = yield* diagnosticRedactionOptions(redactionTokens);
        const redactor = yield* redactionOption.value.forProfile("secrets", scopeOptions);
        const payloadValues = yield* redactionOption.value.payloadValues(scopeOptions);
        return { redactor, redactionTokens, payloadValues };
      });
      const commandExecutor = yield* Effect.serviceOption(EventCommandExecutor);
      const validate = Option.isSome(commandExecutor) ? commandExecutor.value.validate : undefined;
      const validateCommand =
        validate !== undefined
          ? (leaf: ToolingCommandStepLeaf) =>
              validate({
                command: leaf.command,
                flags: leaf.flags,
                args: leaf.args,
                argv: leaf.raw,
                cwd: scratchProjectRoot(plan),
                silent: leaf.silent,
                plan,
              }).pipe(
                mapFailures((cause) => {
                  if (cause instanceof ToolingCompileError) return cause;
                  if (cause instanceof NotImplementedError)
                    return new ToolingCompileError({
                      message: cause.message,
                      tool: leaf.command,
                      remediation: cause.remediation,
                      cause,
                    });
                  const detail = cause instanceof Error ? cause.message : String(cause);
                  const remediation = (cause as { readonly remediation?: unknown } | null)?.remediation;
                  return new ToolingCompileError({
                    message: `Failed to validate ${leaf.command}: ${detail}`,
                    tool: leaf.command,
                    remediation:
                      typeof remediation === "string" && /\S/u.test(remediation)
                        ? remediation
                        : `Correct the ${leaf.command} event step, then retry the command.`,
                    cause,
                  });
                }),
              )
          : undefined;
      const planSites = invocationAuthorityForPlan(plan)?.sites ?? [];
      const program = yield* compileEventStepProgram(
        runnable.map((entry) => entry.step),
        validateCommand,
        runnable.map((entry) => ({
          authoredIndex: entry.sourceIndex,
          source: entry.source,
          invocationSites: sitesUnder(planSites, [
            entry.source === "host" ? "hostEvents" : "events",
            event,
            entry.sourceIndex,
          ]),
        })),
      ).pipe(mapFailureErrors((error) => eventError(error, event, first.step, redactor, first.source)));
      const context = eventExpressionContext(payload);
      const environmentResolver = yield* Effect.serviceOption(EnvironmentValueResolver);
      const processRunner = yield* Effect.serviceOption(ProcessRunner);
      const builds = yield* Effect.serviceOption(BuildOrchestrator);
      yield* runToolingStepProgram(
        program,
        context,
        makeEventStepRunners({
          plan,
          agentEnvAllowlist: yield* resolvePlanAgentEnvAllowlist(plan),
          event,
          skippedItems: resolution.skippedItems,
          ...(options.defaultService === undefined ? {} : { defaultService: options.defaultService }),
          ...(options.prepareContainerStep === undefined
            ? {}
            : { prepareContainerStep: options.prepareContainerStep }),
          ...(signal === undefined ? {} : { signal }),
          events: eventsOption.value,
          builds,
          privateFileAccess: privateFileAccess.value,
          environmentResolver,
          ...(Option.isSome(processRunner) ? { processRunner: processRunner.value } : {}),
          ...(Option.isSome(shellRunner) ? { hostRunner: shellRunner.value } : {}),
          redactor,
          redactorFor,
          runCanonical: (leaf, redactionTokens) => runCanonicalCommand(plan, leaf, redactionTokens, signal),
        }),
        // Event steps have no defaults expansion, so a site's authored path is its effective path.
        (sites) =>
          resolveInvocationServiceUrls({
            plan,
            tool: event,
            sites,
            effectivePath: (site) => site.source.path,
          }),
        effectiveToolingForPlan(plan) ?? {},
      ).pipe(
        mapFailureErrors((error) => eventError(error, event, first.step, redactor, first.source)),
        // Steps that ran before a failed one count too: a failed post-stop does not end the operation.
        Effect.ensuring(noteEventSteps),
      );
    }),
  );
});

type FailedPostEvent = Extract<LandofileEventsOutcome, { status: "failed" }>;

export const warnAppEventFailure = Effect.fnUntraced(function* (
  plan: AppPlan,
  event: LandofileEventName,
  error: EventRuntimeError,
) {
  if (isAdmissionError(error)) return yield* error;
  const service = yield* Effect.serviceOption(RedactionService);
  const tokens = yield* registerPlanRedaction(plan);
  const options = {
    ...(yield* diagnosticRedactionOptions(tokens.substring)),
    wholeTokenValues: tokens.wholeToken,
  };
  const redactor = Option.isSome(service)
    ? yield* service.value.forProfile("secrets", options)
    : createStandaloneRedactor("secrets", options);
  const stepFailure = {
    _tag: error._tag,
    message: redactor.redactString(error.message),
    remediation: redactor.redactString(error.remediation),
    ...(error instanceof LandofileEventStepFailedError && error.issues !== undefined
      ? { issues: error.issues }
      : {}),
  };
  const tail = error instanceof LandofileEventStepFailedError ? error.outputTail.trim() : "";
  const warning: LandoCommandWarning =
    error._tag === "HostApprovalRequiredError"
      ? {
          code: "LANDO_EVENT_STEP_FAILED",
          message: stepFailure.message,
          remediation: stepFailure.remediation,
          context: { app: String(plan.id), event, error: error._tag },
        }
      : isEventBoundaryError(error)
        ? {
            code: "LANDO_EVENT_STEP_FAILED",
            message: stepFailure.message,
            remediation: stepFailure.remediation,
            context: {
              app: String(plan.id),
              event,
              error: error._tag,
              chain: JSON.stringify(error.chain),
            },
          }
        : {
            code: "LANDO_EVENT_STEP_FAILED",
            message: [stepFailure.message, ...(tail.length > 0 ? [tail] : [])].join(" "),
            remediation: stepFailure.remediation,
            ...(stepFailure.issues === undefined ? {} : { issues: stepFailure.issues }),
            context: {
              app: String(plan.id),
              event: error.event,
              error: "LandofileEventStepFailedError",
              source: eventStepFailureSource(error),
              index: String(error.index),
            },
          };
  yield* publishCommandWarnings([warning]);
  return stepFailure;
});

export const runPostAppEvent = Effect.fn("AppOperation.runPostEvent")(function* (
  plan: AppPlan,
  event: FailedPostEvent["event"],
  payload?: ExpressionContext["event"],
) {
  const outcome = yield* settleOrdinaryFailure(runAppEvent(plan, event, payload));
  if (Result.isSuccess(outcome)) return;
  const error = outcome.failure;
  if (error._tag === "HostApprovalRequiredError") return yield* error;
  const stepFailure = yield* warnAppEventFailure(plan, event, error);
  return { status: "failed", event, stepFailure } satisfies FailedPostEvent;
});

export const publishAndRunAppEvent = Effect.fnUntraced(function* (
  plan: AppPlan,
  name: LandofileEventName,
  event: LandoEvent & ExpressionContext["event"],
) {
  const events = yield* EventService;
  // The frame carries the whole plan, so its sensitive values register before it is published.
  yield* registerPlanRedaction(plan);
  yield* events.publish(event);
  yield* runAppEvent(plan, name, event);
});

export const publishAndRunPostAppEvent = Effect.fnUntraced(function* (
  plan: AppPlan,
  name: FailedPostEvent["event"],
  event: LandoEvent & ExpressionContext["event"],
) {
  const events = yield* EventService;
  yield* registerPlanRedaction(plan);
  yield* events.publish(event);
  return yield* runPostAppEvent(plan, name, event);
});

export const runAppInitEvents = Effect.fn("AppOperation.initEvents")(function* (plan: AppPlan) {
  const app = { kind: "user" as const, id: plan.id, root: plan.root };
  const pre = PreInitEvent.make({ app, timestamp: DateTime.nowUnsafe() });
  yield* publishAndRunAppEvent(plan, "pre-init", pre);
  const post = PostInitEvent.make({ app, timestamp: DateTime.nowUnsafe() });
  yield* publishAndRunAppEvent(plan, "post-init", post);
});
