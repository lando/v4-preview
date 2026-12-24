import { sitesUnder } from "@lando/landofile/compiled-sites";
import { stepNamesHost } from "@lando/landofile/host-code";
import { requiresProvider } from "@lando/landofile/tooling-normalize";
import { mapFailures } from "@lando/sdk/command-result";
import {
  HostApprovalRequiredError,
  LandofileEventStepFailedError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import type { ExpressionContext } from "@lando/sdk/expressions";
import type { AppPlan, LandofileEventName, ToolingTaskShape } from "@lando/sdk/schema";
import { LANDO_HOST_EVENT_ENV } from "@lando/sdk/schema";
import type { TieredRedactionValues } from "@lando/sdk/secrets";
// allow: SIZE_OK - leaf adapters share one private request-scoped redaction, output-tail, and failure context.
import {
  type BuildOrchestrator,
  EnvironmentValueResolver,
  type EventService,
  ProcessRunner,
  RuntimeProviderRegistry,
  ShellRunner,
  ToolingEngine,
  type ToolingEngineResult,
} from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Clock, type Context, Effect, Option, Result } from "effect";
import { resolveConnectionClientTask } from "../planner/connection-client-task.ts";
import { effectiveToolingForPlan, toolingSourcePathForPlan } from "../planner/effective-tooling.ts";
import { hostByExpressionError } from "../planner/event-host-choices.ts";
import { invocationAuthorityForPlan } from "../planner/invocation-authority.ts";
import { missingEventApproval } from "../project-approval/events.ts";
import { inlineScratchInvocation } from "../services/event-command-executor.ts";
import { type EventRuntimeError, isEventRuntimeError } from "../tooling/event-errors.ts";
import { checkToolingService } from "../tooling/service-target.ts";
import type { ToolingStepLeaf } from "../tooling/step-program.ts";
import type {
  ResolvedToolingCmdStepLeaf,
  ResolvedToolingCommandStepLeaf,
  ResolvedToolingStepLeaf,
  ResolvedToolingTaskStepLeaf,
  ToolingStepRunners,
} from "../tooling/step-runner.ts";
import { runEphemeralEventInvocations } from "./event-ephemeral-step.ts";
import { type ApproveHostEvent, withHostStepApproval } from "./event-host-admission.ts";
import { publishEventOutputProgress } from "./event-output-progress.ts";
import { eventStepFailure, rememberEventStepSource, stepRetryRemediation } from "./event-step-failure.ts";
import { eventStepLabel } from "./event-step-identity.ts";
import {
  type EventStepOutputTail,
  failureOutputTail,
  redactCollectedOutput,
  withStreamedTail,
} from "./event-step-output.ts";
import { runBunShellTooling } from "./tooling-bun-script.ts";
import {
  type CompiledTooling,
  type PrepareContainerStep,
  compileToolingInvocations,
  executeToolingInvocations,
} from "./tooling-compile.ts";
import { admitToolingTask } from "./tooling-input-admission.ts";
import { prepareToolingInvocation } from "./tooling-prepare.ts";
import { beginLiveToolingTree } from "./tooling-progress.ts";

interface Redactor {
  readonly redactString: (value: string) => string;
  readonly redactPrefix: (value: string) => string;
}

interface EventRedactionScope {
  readonly redactor: Redactor;
  readonly redactionTokens: ReadonlyArray<string>;
  /** The scope's exact values, for the value layer that must run before output is framed. */
  readonly payloadValues: () => TieredRedactionValues;
}

type EventRecord = Readonly<Record<string, unknown>> | undefined;

export interface EventRedactionSources {
  readonly env?: ReadonlyArray<EventRecord>;
  readonly input?: ReadonlyArray<EventRecord>;
  readonly directTokens?: ReadonlyArray<string>;
}

interface EventRuntimeOptions {
  readonly plan: AppPlan;
  readonly event: LandofileEventName;
  /** Service a bare project `cmd` step inherits; undefined keeps the primary service. */
  readonly defaultService?: CompiledTooling["bracketService"];
  /** By project step index: the `for` items that were already skipped with a warning. */
  readonly skippedItems?: ReadonlyMap<number, ReadonlySet<unknown>>;
  /** Prepares an idle container target before each container step, as a task body does. */
  readonly prepareContainerStep?: PrepareContainerStep<unknown>;
  /** Builds the service image an ephemeral `cmd` step's one-off container is created from. */
  readonly builds: Option.Option<BuildOrchestrator["Service"]>;
  readonly signal?: AbortSignal;
  readonly events: Context.Service.Shape<typeof EventService>;
  readonly privateFileAccess: PrivateFileAccess;
  readonly environmentResolver: Option.Option<Context.Service.Shape<typeof EnvironmentValueResolver>>;
  readonly hostRunner?: Context.Service.Shape<typeof ShellRunner>;
  readonly processRunner?: ProcessRunner["Service"];
  readonly redactor: Redactor;
  /** `env` maps hold env-style names; `input` holds command flags and args, named like config fields. */
  readonly redactorFor: (sources: EventRedactionSources) => Effect.Effect<EventRedactionScope>;
  readonly approveHostEvent?: ApproveHostEvent;
  readonly runCanonical: (
    leaf: ResolvedToolingCommandStepLeaf,
    redactionTokens: ReadonlyArray<string>,
  ) => Effect.Effect<ToolingEngineResult, unknown>;
}

interface EventLeafResult {
  readonly leaf: ResolvedToolingStepLeaf;
  readonly startedAt: number;
  readonly result: ToolingEngineResult;
  readonly redactor: Redactor;
  readonly payloadValues: () => TieredRedactionValues;
  /** Bounded copy of output that a live sink already delivered; the result holds none of it. */
  readonly streamedTail?: EventStepOutputTail;
}

type EventLeafError = EventRuntimeError;

const leafTargetsHost = (
  leaf: ToolingStepLeaf | ResolvedToolingStepLeaf,
  result?: ToolingEngineResult,
): boolean => {
  if (leaf.kind === "cmd" && leaf.service === ":host") return true;
  if (result !== undefined && String(result.service) === ":host") return true;
  return false;
};

const stepFailure = (
  options: EventRuntimeOptions,
  leaf: ToolingStepLeaf | ResolvedToolingStepLeaf,
  error: unknown,
): LandofileEventStepFailedError | HostApprovalRequiredError => {
  if (error instanceof HostApprovalRequiredError) return error;
  return eventStepFailure(
    {
      event: options.event,
      label: eventStepLabel(options.event, leaf.source, leaf.authoredIndex),
      index: leaf.authoredIndex,
      kind: leaf.kind,
      source: leaf.source,
      ...(leaf.kind === "cmd" && leaf.service !== undefined ? { service: leaf.service } : {}),
      ...(leaf.kind === "cmd" && options.plan.primaryService !== undefined
        ? { defaultService: options.plan.primaryService }
        : {}),
      hostShell: leafTargetsHost(leaf),
    },
    error,
    options.redactor,
  );
};

const nonzeroFailure = (
  options: EventRuntimeOptions,
  leaf: ResolvedToolingStepLeaf,
  result: ToolingEngineResult,
  outputTail: string,
): LandofileEventStepFailedError => {
  const label = eventStepLabel(options.event, leaf.source, leaf.authoredIndex);
  return rememberEventStepSource(
    new LandofileEventStepFailedError({
      message: `Event ${label} failed with exit code ${result.exitCode}.`,
      event: options.event,
      index: leaf.authoredIndex,
      kind: leaf.kind,
      ...(String(result.service) === "" ? {} : { service: String(result.service) }),
      exitCode: result.exitCode,
      outputTail,
      remediation: stepRetryRemediation(label, leafTargetsHost(leaf, result)),
    }),
    leaf.source,
  );
};

const hostEventChildEnv = (
  source: "host" | "project" | undefined,
  env: import("@lando/sdk/schema").Environment | undefined,
  service: string | undefined,
): import("@lando/sdk/schema").Environment | undefined => {
  if (source !== "host" || service !== ":host") return env;
  return { ...env, [LANDO_HOST_EVENT_ENV]: "1" };
};

const toolingRuntime = Effect.fnUntraced(function* (tool: string) {
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  if (Option.isNone(registry)) {
    return yield* Effect.fail(
      new ToolingCompileError({
        message: "Runtime provider registry is unavailable for event execution.",
        tool,
      }),
    );
  }
  const engine = yield* Effect.serviceOption(ToolingEngine);
  if (Option.isNone(engine)) {
    return yield* Effect.fail(
      new ToolingCompileError({ message: "Tooling engine is unavailable for event execution.", tool }),
    );
  }
  return { registry: registry.value, engine: engine.value };
});

const runInvocation = Effect.fnUntraced(function* (
  options: EventRuntimeOptions,
  tool: string,
  task: ToolingTaskShape,
  invocationOptions: {
    readonly compiled?: Effect.Success<ReturnType<typeof compileToolingInvocations>>;
    readonly user?: string;
    readonly redactionTokens?: ReadonlyArray<string>;
    readonly env?: import("@lando/sdk/schema").Environment;
    readonly authorizeHost?: Effect.Effect<void, HostApprovalRequiredError>;
    /** Runs each invocation in a one-off container of its service instead of exec. */
    readonly ephemeral?: true;
  } = {},
) {
  const runtime = yield* toolingRuntime(tool);
  const scratch = yield* inlineScratchInvocation(options.plan);
  const compiled =
    invocationOptions.compiled ??
    (yield* compileToolingInvocations({
      admitted: yield* admitToolingTask({
        name: tool,
        task,
        source: { path: toolingSourcePathForPlan(options.plan, tool), task: tool },
      }),
      name: tool,
      lookupKey: tool,
      task,
      source: {
        path: toolingSourcePathForPlan(options.plan, tool),
        task: tool,
      },
      ...(scratch === undefined ? {} : { agentEnvAllowlist: scratch.agentEnvAllowlist }),
      ...(invocationOptions.user === undefined ? {} : { user: invocationOptions.user }),
      ...(invocationOptions.env === undefined ? {} : { env: invocationOptions.env }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }));
  if (
    options.hostRunner === undefined &&
    compiled.invocations.some((invocation) => invocation.service === ":host")
  ) {
    return yield* Effect.fail(
      new ToolingCompileError({
        message: "ShellRunner is unavailable for host event execution.",
        tool,
      }),
    );
  }
  if (invocationOptions.ephemeral === true)
    return yield* runEphemeralEventInvocations({
      plan: options.plan,
      tool,
      invocations: compiled.invocations,
      builds: options.builds,
      event: options.event,
    }).pipe(Effect.provideService(RuntimeProviderRegistry, runtime.registry));
  // An event step is an inline invocation of an already-running lifecycle, so it executes
  // the compiled steps directly and never re-fires the task's own pre/post brackets.
  const execution = executeToolingInvocations({
    plan: options.plan,
    tool,
    invocations: compiled.invocations,
    requiresProvider: requiresProvider(compiled.normalized),
    ...(invocationOptions.authorizeHost === undefined
      ? {}
      : { authorizeHost: invocationOptions.authorizeHost }),
    ...(options.prepareContainerStep === undefined
      ? {}
      : { prepareContainerStep: options.prepareContainerStep }),
    ...(invocationOptions.redactionTokens === undefined
      ? {}
      : { redactionTokens: invocationOptions.redactionTokens }),
  }).pipe(
    Effect.provideService(ToolingEngine, runtime.engine),
    Effect.provideService(RuntimeProviderRegistry, runtime.registry),
  );
  return yield* options.hostRunner === undefined
    ? execution
    : execution.pipe(Effect.provideService(ShellRunner, options.hostRunner));
});

const approveHostEvent =
  (options: EventRuntimeOptions): ApproveHostEvent =>
  (index, reached) =>
    options.approveHostEvent?.(index, reached) ??
    Effect.fail(
      missingEventApproval(
        { appRoot: options.plan.root, file: options.plan.metadata.source, event: options.event, index },
        reached,
      ),
    );

const runCmd = Effect.fnUntraced(function* (options: EventRuntimeOptions, leaf: ResolvedToolingCmdStepLeaf) {
  // Every project `cmd` and `defer` step comes through here with its service filled in, and only text that
  // was planned may say `:host`.
  if (leaf.service === ":host" && leaf.source !== "host") {
    const planned = options.plan.events?.[options.event]?.find(
      ({ source, sourceIndex }) => source === "project" && sourceIndex === leaf.authoredIndex,
    );
    if (planned === undefined || !stepNamesHost(planned.step))
      return yield* hostByExpressionError(options.event, leaf.authoredIndex);
  }
  const startedAt = yield* Clock.currentTimeMillis;
  const { redactor, redactionTokens, payloadValues } = yield* options.redactorFor({ env: [leaf.env] });
  yield* Effect.fromResult(
    checkToolingService(options.plan, {
      tool: options.event,
      service: leaf.service,
      selection: {
        path: leaf.serviceSite?.source.path ?? [
          leaf.source === "host" ? "hostEvents" : "events",
          options.event,
          leaf.authoredIndex,
          "service",
        ],
        template: leaf.serviceSite?.template,
      },
    }),
  ).pipe(mapFailures((error) => stepFailure({ ...options, redactor }, leaf, error)));
  const env = hostEventChildEnv(leaf.source, leaf.env, leaf.service);
  const task: ToolingTaskShape = {
    cmd: leaf.command,
    ...(leaf.service === undefined ? {} : { service: leaf.service }),
    ...(leaf.dir === undefined ? {} : { dir: leaf.dir }),
  };
  const result = yield* runInvocation(options, `${options.event}`, task, {
    ...(leaf.service === ":host"
      ? {
          authorizeHost: leaf.source === "host" ? Effect.void : approveHostEvent(options)(leaf.authoredIndex),
        }
      : {}),
    ...(leaf.user === undefined ? {} : { user: leaf.user }),
    ...(leaf.ephemeral === true ? { ephemeral: true } : {}),
    redactionTokens,
    ...(env === undefined ? {} : { env }),
  }).pipe(mapFailures((error) => stepFailure({ ...options, redactor }, leaf, error)));
  return { leaf, result, startedAt, redactor, payloadValues };
});

const runTask = Effect.fnUntraced(function* (
  options: EventRuntimeOptions,
  leaf: ResolvedToolingTaskStepLeaf,
  context: ExpressionContext,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const task = effectiveToolingForPlan(options.plan)?.[leaf.task];
  const scratch = yield* inlineScratchInvocation(options.plan);
  const variableRedaction = yield* options.redactorFor({ env: [leaf.vars] });
  if (task === undefined) {
    if (scratch !== undefined)
      return yield* new ToolingCompileError({
        message: `Unknown scratch event tooling task: ${leaf.task}.`,
        tool: leaf.task,
        remediation: "Declare the task in the supplied scratch configuration.",
      });
    if (options.hostRunner === undefined)
      return yield* Effect.fail(
        new ToolingCompileError({
          message: "ShellRunner is unavailable for script-backed event execution.",
          tool: leaf.task,
          remediation: "Provide the selected ShellRunner in the event runtime.",
        }),
      );
    const script = yield* runBunShellTooling(
      {
        name: leaf.task,
        yes: leaf.flags?.yes,
        cwd: String(options.plan.root),
        plan: options.plan,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      String(options.plan.root),
    ).pipe(
      Effect.provideService(PrivateFileAccessService, options.privateFileAccess),
      Effect.provideService(ShellRunner, options.hostRunner),
    );
    if (script !== undefined) {
      return {
        leaf,
        result: { ...script, stdout: script.stdout ?? "", stderr: script.stderr ?? "" },
        startedAt,
        redactor: variableRedaction.redactor,
        payloadValues: variableRedaction.payloadValues,
      };
    }
    return yield* Effect.fail(
      stepFailure(
        { ...options, redactor: variableRedaction.redactor },
        leaf,
        new ToolingCompileError({
          message: `Unknown event tooling task ${leaf.task}.`,
          tool: leaf.task,
          remediation: "Define the named tooling task or update the event to reference an existing task.",
        }),
      ),
    );
  }
  const client = yield* resolveConnectionClientTask({
    plan: options.plan,
    name: leaf.task,
    task,
    sites: sitesUnder(invocationAuthorityForPlan(options.plan)?.sites ?? [], ["tooling", leaf.task]),
  });
  const compileOptions = {
    name: leaf.task,
    lookupKey: leaf.task,
    task: client.task,
    yes: leaf.flags?.yes,
    source: { path: toolingSourcePathForPlan(options.plan, leaf.task), task: leaf.task },
    ...(scratch === undefined ? {} : { agentEnvAllowlist: scratch.agentEnvAllowlist }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const runtime = yield* toolingRuntime(leaf.task);
  const resolution = prepareToolingInvocation({
    plan: options.plan,
    options: compileOptions,
    sites: client.sites,
    context,
  }).pipe(
    Effect.provideService(ToolingEngine, runtime.engine),
    Effect.provideService(RuntimeProviderRegistry, runtime.registry),
  );
  const compiled = yield* options.hostRunner === undefined
    ? resolution
    : resolution.pipe(Effect.provideService(ShellRunner, options.hostRunner));
  const { redactor, redactionTokens, payloadValues } = yield* options.redactorFor({
    env: [leaf.vars, ...compiled.invocations.map((invocation) => invocation.env)],
    directTokens: compiled.redactionTokens,
  });
  const result = yield* runInvocation(options, leaf.task, client.task, {
    redactionTokens,
    compiled,
    authorizeHost: compiled.authorizeHost,
  }).pipe(mapFailures((error) => stepFailure({ ...options, redactor }, leaf, error)));
  return { leaf, result, startedAt, redactor, payloadValues };
});

const publish = Effect.fnUntraced(function* (options: EventRuntimeOptions, execution: EventLeafResult) {
  const durationMs = (yield* Clock.currentTimeMillis) - execution.startedAt;
  if (execution.leaf.kind === "cmd" || execution.leaf.kind === "task") {
    return yield* publishEventOutputProgress({
      events: options.events,
      task: `${options.event}:${execution.leaf.authoredIndex + 1}`,
      service: String(execution.result.service),
      stdout: redactCollectedOutput(execution, execution.result.stdout),
      stderr: redactCollectedOutput(execution, execution.result.stderr),
      exitCode: execution.result.exitCode,
      durationMs,
    });
  }
  const tree = beginLiveToolingTree(options.events, `${options.event}:${execution.leaf.authoredIndex + 1}`);
  yield* tree.start;
  yield* tree.finish(execution.result.exitCode, durationMs);
});

const finish = (options: EventRuntimeOptions, execution: EventLeafResult) => {
  if (execution.result.exitCode === 0) return Effect.succeed(execution);
  const tail = failureOutputTail(execution, execution.result, execution.streamedTail);
  const failure = Effect.fail(
    nonzeroFailure({ ...options, redactor: execution.redactor }, execution.leaf, execution.result, tail),
  );
  return execution.leaf.silent ? failure : publish(options, execution).pipe(Effect.andThen(failure));
};

export const makeEventStepRunners = (
  options: EventRuntimeOptions,
): ToolingStepRunners<EventLeafError, EventLeafResult> => {
  const checked = (
    leaf: ResolvedToolingStepLeaf,
    effect: Effect.Effect<EventLeafResult, unknown, EnvironmentValueResolver>,
  ): Effect.Effect<EventLeafResult, EventLeafError> =>
    Effect.suspend(() =>
      options.signal?.aborted
        ? Effect.interrupt
        : withStreamedTail(
            options.redactor,
            Option.isSome(options.environmentResolver)
              ? effect.pipe(
                  Effect.provideService(EnvironmentValueResolver, options.environmentResolver.value),
                )
              : Effect.fail(
                  new ToolingCompileError({
                    message: "Environment value resolver is unavailable for event execution.",
                    tool: options.event,
                  }),
                ),
          ).pipe(
            mapFailures((error) => (isEventRuntimeError(error) ? error : stepFailure(options, leaf, error))),
            Effect.flatMap((execution) => finish(options, execution)),
          ),
    );
  return {
    skips: (leaf, { key }) =>
      leaf.source === "project" && options.skippedItems?.get(leaf.authoredIndex)?.has(key) === true,
    runCmd: (leaf) => {
      const inherited =
        leaf.service === undefined && leaf.source === "project" ? options.defaultService : undefined;
      if (inherited === undefined) return checked(leaf, runCmd(options, leaf));
      if (Result.isFailure(inherited)) return checked(leaf, Effect.fail(inherited.failure));
      const resolved = inherited.success === undefined ? leaf : { ...leaf, service: inherited.success };
      return checked(resolved, runCmd(options, resolved));
    },
    runTask: (leaf, context) =>
      checked(
        leaf,
        options.processRunner === undefined
          ? Effect.fail(
              new ToolingCompileError({
                message: "Process runner is unavailable for event task execution.",
                tool: options.event,
              }),
            )
          : withHostStepApproval(options.plan, options.event, leaf, approveHostEvent(options), (approved) =>
              runTask(options, approved, context),
            ).pipe(Effect.provideService(ProcessRunner, options.processRunner)),
      ),
    runCommand: (leaf) =>
      checked(
        leaf,
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((startedAt) =>
            options.redactorFor({ input: [leaf.flags, leaf.args], directTokens: leaf.raw }).pipe(
              Effect.flatMap(({ redactor, redactionTokens, payloadValues }) =>
                withHostStepApproval(
                  options.plan,
                  options.event,
                  leaf,
                  approveHostEvent(options),
                  (approved) => options.runCanonical(approved, redactionTokens),
                ).pipe(
                  mapFailures((error) =>
                    isEventRuntimeError(error) ? error : stepFailure({ ...options, redactor }, leaf, error),
                  ),
                  Effect.map((result) => ({ leaf, result, startedAt, redactor, payloadValues })),
                ),
              ),
            ),
          ),
        ),
      ),
    present: ({ result }) => publish(options, result),
    mapLeafError: (leaf, error) => (isEventRuntimeError(error) ? error : stepFailure(options, leaf, error)),
  };
};
