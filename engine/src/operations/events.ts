import {
  RedactionService,
  collectSecretStructuralValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileEventStepFailedError, ToolingCompileError } from "@lando/sdk/errors";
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
import {
  LANDO_HOST_EVENT_ENV,
  ServiceName,
  formatValidationIssuePath,
  isDownRunStatus,
} from "@lando/sdk/schema";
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
import { DateTime, Effect, Option } from "effect";
import { mapFailureErrors } from "../lifecycle/failure-compensation.ts";
import { isDynamic } from "../planner/host-shell-issues.ts";
import { invocationAuthorityForPlan, sitesUnder } from "../planner/invocation-authority.ts";
import { missingEventApproval, requireProjectEvent } from "../project-approval/events.ts";
import { admitRecordedApp, planAppKind } from "../providers/app-placement.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { EventCommandExecutor } from "../services/event-command-executor.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import {
  type EventRuntimeError,
  isEventBoundaryError,
  isEventRuntimeError,
} from "../tooling/event-errors.ts";
import { serviceNames, unknownServiceText } from "../tooling/service-target.ts";
import { EventStepCompileError, compileEventStepProgram } from "../tooling/step-compiler.ts";
import type { ToolingCommandStepLeaf } from "../tooling/step-program.ts";
import { runToolingStepProgram } from "../tooling/step-runner.ts";
import type { ApproveHostEvent } from "./event-host-admission.ts";
import { EventInvocationSignal, runCanonicalCommand, withinEventInvocation } from "./event-invocation.ts";
import { containerCmdStepService, isEphemeralStep, isTeardownPreEvent } from "./event-step-availability.ts";
import { eventStepFailure, eventStepFailureSource, rememberEventStepSource } from "./event-step-failure.ts";
import { eventStepFile, eventStepLabel } from "./event-step-identity.ts";
import { type EventRedactionSources, makeEventStepRunners } from "./event-step-runtime.ts";
import { resolveInvocationServiceUrls } from "./invocation-service-urls.ts";
import type { CompiledTooling, PrepareContainerStep } from "./tooling-compile.ts";

interface EventRedactor {
  readonly redactString: (value: string) => string;
}

const authoredStepKind = (step: EventStep): "cmd" | "task" | "command" => {
  if (typeof step === "string") return "cmd";
  if ("task" in step && step.task !== undefined) return "task";
  if ("command" in step && step.command !== undefined) return "command";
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
  if ("command" in step && step.command !== undefined) return undefined;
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
  readonly service: string;
} & (
  | { readonly cause: "down"; readonly status: string }
  /** The app has no such service, so starting the app would not help. */
  | { readonly cause: "unknown-service"; readonly remediation: string }
);

/** The literal service an authored step names that the app does not have, with how to fix it. */
const unknownStepService = (plan: AppPlan, event: LandofileEventName, entry: EventStepPlan) => {
  const { step, sourceIndex } = entry;
  if (typeof step === "string" || !("service" in step) || step.service === undefined) return undefined;
  const names = serviceNames(plan.services);
  const path = ["events", event, sourceIndex, "service"];
  if (names.includes(step.service) || isDynamic(invocationAuthorityForPlan(plan)?.sites ?? [], path))
    return undefined;
  return unknownServiceText({ name: step.service, path: formatValidationIssuePath(path) }, names).remediation;
};

const resolveCompiledSteps = Effect.fnUntraced(function* (
  plan: AppPlan,
  event: LandofileEventName,
  context: { readonly redactor: EventRedactor; readonly services?: readonly unknown[] },
) {
  const compiled = plan.events?.[event] ?? [];
  const primary = plan.primaryService;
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
  const resolved: EventStepPlan[] = [];
  const unavailable: UnavailableTeardownStep[] = [];
  for (const entry of compiled) {
    // A one-off container needs neither a running service nor one in the selection.
    if (entry.status !== "active" || isEphemeralStep(entry.step)) {
      resolved.push(entry);
      continue;
    }
    const service = hostStepService(entry.step, primary);
    const scopedGuard =
      context.services !== undefined &&
      authoredStepKind(entry.step) === "cmd" &&
      !context.services.includes(service);
    const teardownGuard =
      entry.source !== "host" &&
      isTeardownPreEvent(event) &&
      containerCmdStepService(entry.step, primary) !== undefined;
    const inspect = entry.source === "host" || scopedGuard || teardownGuard;
    if (service === undefined || service === ":host" || !inspect) {
      resolved.push(entry);
      continue;
    }
    // A name the app doesn't have needs no provider to judge, and no start brings it up.
    const unknown = entry.source === "host" ? undefined : unknownStepService(plan, event, entry);
    if (unknown !== undefined && teardownGuard) {
      unavailable.push({
        event,
        index: entry.sourceIndex,
        service,
        cause: "unknown-service",
        remediation: unknown,
      });
      continue;
    }
    const status = yield* Effect.gen(function* () {
      const selected = yield* provider;
      return selected === undefined ? undefined : yield* inspectHostContainer(plan, service, selected);
    }).pipe(
      mapFailures((error) =>
        eventError(error, event, entry.step, context.redactor, entry.source, entry.sourceIndex),
      ),
    );
    // A down container cannot run a step, so the step is skipped rather than failed.
    if (status !== undefined && isDownRunStatus(status)) {
      if (scopedGuard && entry.source !== "host") {
        yield* publishInfo(
          unknown === undefined
            ? `Skipped events.${event}[${entry.sourceIndex}]: service ${service} is not running.`
            : `Skipped events.${event}[${entry.sourceIndex}]: this app has no service ${service}. ${unknown}`,
        );
        continue;
      }
      if (teardownGuard) {
        unavailable.push({ event, index: entry.sourceIndex, service, cause: "down", status });
        continue;
      }
      const reason =
        status === "absent" ? `service ${service} is not running` : `service ${service} is ${status}`;
      resolved.push({ ...entry, status: "skipped", skipReason: reason });
      continue;
    }
    resolved.push(entry);
  }
  return { steps: resolved, unavailable };
});

const inspectRedactorFor = Effect.fnUntraced(function* (plan: AppPlan) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const planValues = yield* registerPlanRedaction(plan);
  return Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", {
        sourceEnv: process.env,
        redactionTokens: planValues.substring,
        wholeTokenValues: planValues.wholeToken,
      })
    : { redactString: () => "Provider inspection failed." };
});

/**
 * The project steps of a teardown-side `pre-*` event that would be skipped because their
 * service is down, so a data-removing caller can decide before anything runs.
 */
export const unavailableTeardownSteps = Effect.fn("AppOperation.unavailableTeardownSteps")(function* (
  plan: AppPlan,
  event: LandofileEventName,
): Effect.fn.Return<ReadonlyArray<UnavailableTeardownStep>, EventRuntimeError> {
  if (!isTeardownPreEvent(event)) return [];
  const redactor = yield* inspectRedactorFor(plan);
  return (yield* resolveCompiledSteps(plan, event, { redactor })).unavailable;
});

const publishUnavailableTeardownSteps = (plan: AppPlan, steps: ReadonlyArray<UnavailableTeardownStep>) =>
  publishCommandWarnings(
    steps.map((step) => {
      const { event, index, service } = step;
      const context = { app: String(plan.id), event, index: String(index), service };
      return step.cause === "unknown-service"
        ? {
            code: "LANDO_EVENT_STEP_SKIPPED" as const,
            message: `Skipped events.${event}[${index}]: this app has no service ${service}.`,
            remediation: step.remediation,
            context: { ...context, status: step.cause },
          }
        : {
            code: "LANDO_EVENT_STEP_SKIPPED" as const,
            message: `Skipped events.${event}[${index}]: service ${service} is not running${step.status === "absent" ? "" : ` (${step.status})`}.`,
            remediation: `Run \`lando start -s ${service}\` first when this step must run, or set service: ":host" on it.`,
            context: { ...context, status: step.status },
          };
    }),
  );

/**
 * Destroy runs `post-stop` after it removed the app's containers and possibly its storage, so an
 * ephemeral step there has no service to copy and would recreate volumes. Skip each with a warning.
 */
export const skipEphemeralSteps = Effect.fnUntraced(function* (plan: AppPlan, event: LandofileEventName) {
  const steps = plan.events?.[event] ?? [];
  const skipped = new Set(steps.filter((entry) => entry.status === "active" && isEphemeralStep(entry.step)));
  if (skipped.size === 0) return plan;
  const reason = "lando destroy removed its service";
  yield* publishCommandWarnings(
    [...skipped].map((entry) => {
      const service = hostStepService(entry.step, plan.primaryService) ?? "";
      return {
        code: "LANDO_EVENT_STEP_SKIPPED" as const,
        message: `Skipped events.${event}[${entry.sourceIndex}]: ${reason}, so no one-off container of ${service} can run it.`,
        remediation: "Move the step to pre-stop or pre-destroy to run it before Lando removes the app.",
        context: {
          app: String(plan.id),
          event,
          index: String(entry.sourceIndex),
          service,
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
    ...(Array.isArray(payload?.services) ? { services: payload.services } : {}),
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
      const appPlanRedactionTokens = planValues.substring;
      const publicValues = planValues.publicValues;
      const redactor = yield* redactionOption.value.forProfile("secrets", {
        sourceEnv: process.env,
        redactionTokens: appPlanRedactionTokens,
      });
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
          ...(sources.directTokens ?? []),
          ...values.substring,
          ...collectRecords(sources.input),
        ];
        yield* redactionOption.value.registerValues(redactionTokens);
        const scopeOptions = { sourceEnv: process.env, redactionTokens };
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
                cwd: String(plan.root),
                silent: leaf.silent,
                plan,
              }).pipe(
                mapFailures((cause) => {
                  if (cause instanceof ToolingCompileError) return cause;
                  const detail = cause instanceof Error ? cause.message : String(cause);
                  const remediation = (cause as { readonly remediation?: unknown } | null)?.remediation;
                  const suffix =
                    typeof remediation === "string" && remediation.length > 0 ? ` ${remediation}` : "";
                  return new ToolingCompileError({
                    message: `Failed to validate canonical command ${leaf.command}: ${detail}${suffix}`,
                    tool: leaf.command,
                    cause,
                  });
                }),
              )
          : undefined;
      const program = yield* compileEventStepProgram(
        runnable.map((entry) => entry.step),
        validateCommand,
        runnable.map((entry) => ({
          authoredIndex: entry.sourceIndex,
          source: entry.source,
          invocationSites: sitesUnder(invocationAuthorityForPlan(plan)?.sites ?? [], [
            entry.source === "host" ? "hostEvents" : "events",
            event,
            entry.sourceIndex,
          ]),
        })),
      ).pipe(mapFailureErrors((error) => eventError(error, event, first.step, redactor, first.source)));
      const context: ExpressionContext = payload === undefined ? {} : { event: payload };
      const environmentResolver = yield* Effect.serviceOption(EnvironmentValueResolver);
      const processRunner = yield* Effect.serviceOption(ProcessRunner);
      const builds = yield* Effect.serviceOption(BuildOrchestrator);
      const authorize = yield* requireProjectEvent;
      const approveHostEvent: ApproveHostEvent = (index, reached) => {
        const entry = runnable.find(
          (candidate) => candidate.source === "project" && candidate.sourceIndex === index,
        );
        const at = {
          appRoot: String(plan.root),
          file: eventStepFile("project", plan.metadata.source),
          event,
          index,
        };
        return authorize === undefined || entry === undefined
          ? Effect.fail(missingEventApproval(at, reached))
          : authorize({ ...at, step: entry.step, ...(reached === undefined ? {} : { reached }) });
      };

      yield* runToolingStepProgram(
        program,
        context,
        makeEventStepRunners({
          plan,
          event,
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
          approveHostEvent,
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
      ).pipe(mapFailureErrors((error) => eventError(error, event, first.step, redactor, first.source)));
    }),
  );
});

type FailedPostEvent = Extract<LandofileEventsOutcome, { status: "failed" }>;

export const runPostAppEvent = Effect.fn("AppOperation.runPostEvent")(function* (
  plan: AppPlan,
  event: FailedPostEvent["event"],
  payload?: ExpressionContext["event"],
) {
  return yield* runAppEvent(plan, event, payload).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (error._tag === "HostApprovalRequiredError") return yield* Effect.fail(error);
        const service = yield* Effect.serviceOption(RedactionService);
        const tokens = yield* registerPlanRedaction(plan);
        const options = {
          sourceEnv: process.env,
          redactionTokens: tokens.substring,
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
        const warning: LandoCommandWarning = isEventBoundaryError(error)
          ? {
              code: "LANDO_EVENT_STEP_FAILED",
              message: stepFailure.message,
              remediation: stepFailure.remediation,
              context: {
                app: String(plan.id),
                event: error.event,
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
        return { status: "failed", event, stepFailure } satisfies FailedPostEvent;
      }),
    ),
  );
});

export const publishAndRunAppEvent = Effect.fnUntraced(function* (
  plan: AppPlan,
  name: LandofileEventName,
  event: LandoEvent & ExpressionContext["event"],
) {
  const events = yield* EventService;
  yield* events.publish(event);
  yield* runAppEvent(plan, name, event);
});

export const publishAndRunPostAppEvent = Effect.fnUntraced(function* (
  plan: AppPlan,
  name: FailedPostEvent["event"],
  event: LandoEvent & ExpressionContext["event"],
) {
  const events = yield* EventService;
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
