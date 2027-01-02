import { commandText, folderLine } from "@lando/landofile/host-code-text";
import { resolveServiceRef } from "@lando/landofile/tooling-input";
import {
  type NormalizedToolingStep,
  type NormalizedToolingTask,
  type ToolingNormalizationSource,
  normalizeToolingTask,
} from "@lando/landofile/tooling-normalize";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type AppPlacementError,
  type HostApprovalRequiredError,
  ServiceExecError,
  ToolingCompileError,
  type ToolingExecError,
  type ToolingInputError,
} from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type HostTerminal,
  SecretRef,
  type ServiceName,
  type ToolingTaskShape,
  type ToolingWhenStopped,
} from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  type ProviderError,
  type ProviderSelectionError,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ShellRunner,
  ToolingEngine,
  type ToolingEngineResult,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { Effect, Option, Result, Schema, type Scope } from "effect";
import { type AdmissionError, ExecutionAdmission } from "../execution/admission.ts";
import { authorizeToolingService } from "../execution/tooling-service.ts";
import { launcherServicesForPlan } from "../planner/effective-tooling.ts";
import { isLauncherMarker } from "../planner/launchers.ts";
import { missingProjectApproval } from "../project-approval/authorize.ts";
import { reportApprovals } from "../project-approval/masking.ts";
import { admitRecordedApp, planAppKind } from "../providers/app-placement.ts";
import { runtimeProviderService } from "../runtime/bootstrap-layer-support.ts";
import { appliedAppPlan, selectCommandIdentity } from "../services/execution-identity.ts";
import { validateHostShellSteps } from "../services/host-shell-validation.ts";
import { resolveHostSteps, runHostToolingWith } from "../services/host-tooling-engine.ts";
import { withShellRedactionTokens } from "../services/shell-runner.ts";
import { commandTakingArguments } from "../tooling/argument-placement.ts";
import { compileToolingLauncher } from "../tooling/launchers.ts";
import { checkToolingService, toolingServiceSelection } from "../tooling/service-target.ts";
import type { ToolingShellBindings } from "../tooling/task-shape.ts";
import { idleContainerState } from "./event-step-availability.ts";
import { publishNodePackageManagerWarning } from "./node-package-manager-warning.ts";
import type { AdmittedToolingInput } from "./tooling-input-admission.ts";
import { withToolingOutput } from "./tooling-output.ts";

const POSITIONAL_PARAMETER = /\$(?:@|[1-9]|\{(?:@|[1-9]))/u;

const shellCommand = (command: string, args: ReadonlyArray<string>): ReadonlyArray<string> => [
  "sh",
  "-c",
  args.length === 0 || POSITIONAL_PARAMETER.test(command) ? command : `${command} "$@"`,
  "lando-tooling",
  ...args,
];

export interface ToolingSource extends ToolingNormalizationSource {
  readonly task: string;
}

interface InvocationOptions {
  readonly args?: ReadonlyArray<string>;
  readonly user?: string;
  readonly cwd?: string;
  readonly env?: import("@lando/sdk/schema").Environment;
  readonly agentEnvAllowlist: ReadonlyArray<string>;
  readonly tty?: boolean;
  readonly hostTerminal?: HostTerminal;
  readonly stdinStream?: ToolingInvocation["stdinStream"];
  readonly terminalResize?: ToolingInvocation["terminalResize"];
  readonly signal?: AbortSignal;
}

/** A step's invocation plus what preparation does when its container is not running; engines never see it. */
export interface CompiledToolingInvocation extends ToolingInvocation {
  readonly whenStopped: ToolingWhenStopped;
}

export const stepInvocation = (
  tool: string,
  step: NormalizedToolingStep & { readonly resolvedService?: string },
  options: InvocationOptions,
): CompiledToolingInvocation => {
  const args = options.args ?? [];
  const cwd = step.dir ?? options.cwd;
  const user = options.user ?? step.user;
  return {
    tool,
    ...(step.resolvedService === undefined ? {} : { service: step.resolvedService }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(user === undefined ? {} : { user }),
    ...(Object.keys(step.env).length === 0 && options.env === undefined
      ? {}
      : { env: { ...step.env, ...options.env } }),
    agentEnvAllowlist: options.agentEnvAllowlist,
    ...(options.tty === undefined ? {} : { tty: options.tty }),
    ...(options.hostTerminal === undefined ? {} : { hostTerminal: options.hostTerminal }),
    ...(options.stdinStream === undefined ? {} : { stdinStream: options.stdinStream }),
    ...(options.terminalResize === undefined ? {} : { terminalResize: options.terminalResize }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    commands: [step.argv === undefined ? shellCommand(step.cmd, args) : [...step.argv, ...args]],
    hostSteps: [
      step.argv === undefined
        ? { kind: "shell", source: step.cmd, argv: args }
        : { kind: "argv", argv: [...step.argv, ...args] },
    ],
    whenStopped: step.whenStopped,
  };
};

export interface CompiledTooling {
  readonly normalized: NormalizedToolingTask;
  /**
   * Service a bare `pre-`/`post-` bracket step inherits, forced only when such a step runs.
   * Undefined keeps the primary-service default.
   */
  readonly bracketService: Result.Result<string | undefined, ToolingInputError | ToolingExecError>;
  readonly invocations: ReadonlyArray<CompiledToolingInvocation>;
  readonly redactionTokens: readonly string[];
}

const bracketServiceFor = (
  normalized: NormalizedToolingTask,
  values: AdmittedToolingInput["values"],
): Result.Result<string | undefined, ToolingInputError> => {
  const ref = normalized.service;
  if (ref === undefined) return Result.succeed(undefined);
  switch (ref.kind) {
    case "host":
      return Result.succeed(undefined);
    case "service":
      return Result.succeed(ref.name);
    case "flag":
      return Object.hasOwn(values.flags, ref.flag)
        ? resolveServiceRef(ref, values, normalized)
        : Result.succeed(undefined);
    default:
      return ref satisfies never;
  }
};

export interface CompileToolingInput extends Omit<InvocationOptions, "args"> {
  readonly admitted: AdmittedToolingInput;
  /** Display name used in errors, e.g. `app:build`. */
  readonly name: string;
  /** Effective-tooling key used for normalization and bracket event names. */
  readonly lookupKey: string;
  readonly task: ToolingTaskShape;
  readonly source: ToolingSource;
  readonly bindings?: ToolingShellBindings;
  readonly serviceExpressions?: Parameters<typeof toolingServiceSelection>[0]["serviceExpressions"];
}

/**
 * Turns a resolved, admitted task into one invocation per normalized step. Empty tasks,
 * bad argv, and invalid service references fail before task steps or brackets run.
 */
export const compileToolingInvocations = Effect.fnUntraced(function* (
  input: CompileToolingInput,
  plan?: AppPlanBase,
): Effect.fn.Return<CompiledTooling, ToolingCompileError | ToolingInputError | ToolingExecError> {
  const normalized = yield* Effect.fromResult(
    normalizeToolingTask(input.lookupKey, input.task, input.source),
  );
  const admitted = input.admitted;
  if (normalized.steps.length === 0) {
    return yield* Effect.fail(
      new ToolingCompileError({
        message: `Tooling command ${input.name} does not define cmd or cmds.`,
        tool: input.name,
      }),
    );
  }
  const { values, argv } = admitted;
  const check = (
    service: string | undefined,
    path: readonly (string | number)[],
    ref: NormalizedToolingStep["service"],
  ) =>
    plan === undefined
      ? Result.succeed(service)
      : checkToolingService(plan, {
          tool: input.name,
          service,
          selection: toolingServiceSelection(input, path, ref),
        });
  const invocations = yield* Effect.forEach(
    normalized.steps,
    (
      step,
      index,
    ): Effect.Effect<CompiledToolingInvocation, ToolingInputError | ToolingCompileError | ToolingExecError> =>
      Effect.gen(function* () {
        const service = yield* Effect.fromResult(resolveServiceRef(step.service, values, normalized));
        const authoredStep = input.task.cmds?.[index];
        const path =
          typeof authoredStep === "object" && authoredStep.service !== undefined
            ? ["cmds", index, "service"]
            : ["service"];
        yield* Effect.fromResult(check(service, path, step.service));
        const loweredArgv =
          plan === undefined ||
          step.argv === undefined ||
          input.task.cmd === undefined ||
          !isLauncherMarker(step.argv[0])
            ? step.argv
            : yield* Effect.fromResult(
                compileToolingLauncher(
                  step.argv,
                  {
                    name: service ?? plan.primaryService,
                    services: launcherServicesForPlan(plan),
                  },
                  { name: input.lookupKey, source: input.source },
                ),
              );
        const bound = input.bindings?.commands.get(input.task.cmd !== undefined ? "cmd" : `cmds.${index}`);
        const clash = Object.entries(bound ?? {}).find(([name, binding]) => {
          const existing =
            input.env !== undefined && Object.hasOwn(input.env, name) ? input.env[name] : undefined;
          if (existing === undefined) return false;
          if (typeof binding === "string") return true;
          return !(
            binding._tag === "SecretRef" &&
            Schema.is(SecretRef)(existing) &&
            existing.reference === binding.reference
          );
        });
        if (clash !== undefined)
          return yield* Effect.fail(
            new ToolingCompileError({
              tool: input.name,
              message: `Cannot bind tooling data in ${input.name}: the generated binding ${clash[0]} is already set in the invocation environment.`,
              remediation: `Remove ${clash[0]} from the environment passed to ${input.name}; Lando owns that generated name.`,
            }),
          );
        const args = index === normalized.steps.length - 1 ? argv : [];
        const onHost = service === ":host";
        const cmd =
          args.length === 0 || step.argv !== undefined || (!onHost && POSITIONAL_PARAMETER.test(step.cmd))
            ? step.cmd
            : yield* Effect.fromResult(
                Result.mapError(
                  commandTakingArguments(step.cmd, onHost ? "bun" : "posix"),
                  (ending) =>
                    new ToolingCompileError({
                      tool: input.name,
                      message: `Cannot pass arguments to ${input.name}: Lando adds the flags and args a task doesn't read to its last command, but this one ends with ${ending}.`,
                      remediation:
                        "Say where they go with {{ flags.<name> }} or {{ args.<name> }}, or with {{ raw }} when the task declares neither. Or end the task with the command that takes them.",
                    }),
                ),
              );
        return stepInvocation(
          input.name,
          {
            ...step,
            cmd,
            ...(loweredArgv === undefined ? {} : { argv: loweredArgv }),
            ...(service === undefined ? {} : { resolvedService: service }),
          },
          {
            ...input,
            args,
            ...(bound === undefined ? {} : { env: { ...input.env, ...bound } }),
          },
        );
      }),
  );
  for (const invocation of invocations) {
    if (invocation.service === ":host") {
      yield* validateHostShellSteps(input.name, invocation.hostSteps ?? [], admitted.redactionTokens);
    }
  }
  return {
    normalized,
    bracketService: Result.flatMap(bracketServiceFor(normalized, values), (service) =>
      check(service, ["service"], normalized.service),
    ),
    invocations,
    redactionTokens: admitted.redactionTokens,
  };
});

export type ToolingExecutionError =
  | AdmissionError
  | HostApprovalRequiredError
  | AppPlacementError
  | ProviderSelectionError
  | ToolingCompileError
  | ToolingExecError
  | ProviderError;

/**
 * What one body step did before exec. `started` names services that step's selected start brought
 * up; `parked` names those of them it started parked.
 */
export interface ContainerStepPreparation {
  readonly refreshed: boolean;
  readonly started: ReadonlyArray<string>;
  readonly parked: ReadonlyArray<string>;
  readonly inconclusive: boolean;
}

/** The step about to run in a container, by its position in the task that compiled it. */
export interface ContainerStep {
  readonly index: number;
  readonly service: ServiceName;
  readonly whenStopped: ToolingWhenStopped;
  /**
   * Set for a `pre-`/`post-` bracket step. Its `index` is not a body step's, and no key of the
   * invoked task decides its `whenStopped`: an event step has none of its own.
   */
  readonly bracket?: true;
}

export type PrepareContainerStep<E> = (
  provider: RuntimeProviderShape,
  step: ContainerStep,
) => Effect.Effect<ContainerStepPreparation, E>;

export interface ExecuteToolingInput<E = never> {
  readonly provider?: import("@lando/sdk/services").RuntimeProvider["Service"];
  readonly plan: AppPlan;
  readonly tool: string;
  readonly invocations: ReadonlyArray<CompiledToolingInvocation>;
  /** Whether any normalized step targets a container, so the provider is selected once. */
  readonly requiresProvider: boolean;
  readonly authorizeHost?: Effect.Effect<void, HostApprovalRequiredError>;
  /** Explicit substring tokens (tooling inputs, caller overrides). Plan authorization is applied here. */
  readonly redactionTokens?: ReadonlyArray<string>;
  /** Prepares an idle container target. Each step runs after the previous step finishes. */
  readonly prepareContainerStep?: PrepareContainerStep<E>;
}

/** Nobody can approve these commands here, so say what each one would have run. */
const unapprovedTooling = Effect.fnUntraced(function* ({
  plan,
  tool,
  invocations,
}: Pick<ExecuteToolingInput, "plan" | "tool" | "invocations">) {
  const report = yield* reportApprovals;
  const hosted = invocations.filter(({ service }) => service === ":host");
  return yield* missingProjectApproval(
    plan.root,
    report([
      {
        kind: "tooling-command",
        file: plan.metadata.source,
        path: ["tooling", tool],
        describe: (text) => [
          `Run when you use \`lando ${text.quoted(tool)}\``,
          ...hosted.flatMap((invocation) => [
            ...resolveHostSteps(invocation).flatMap((step) => {
              const words = step.argv.length === 0 ? "" : commandText(step.argv);
              return text.lines(step.kind === "shell" ? `${step.source} ${words}`.trimEnd() : words);
            }),
            folderLine(text, invocation.cwd, "caller"),
          ]),
        ],
      },
    ]),
  );
});

/**
 * Runs compiled invocations in authored order, stopping at the first non-zero exit. A
 * non-zero exit is the task's result, not a failure, so the accumulated streams travel
 * with it. A task that never touches a container never initializes a provider.
 */
export const executeToolingInvocations = Effect.fnUntraced(function* <E = never>(
  input: ExecuteToolingInput<E>,
): Effect.fn.Return<
  ToolingEngineResult,
  ToolingExecutionError | E,
  ToolingEngine | RuntimeProviderRegistry | EnvironmentValueResolver | Scope.Scope
> {
  const admission = yield* ExecutionAdmission;
  if (admission !== undefined) {
    for (const invocation of input.invocations) {
      if (invocation.service !== ":host")
        yield* authorizeToolingService(input.plan, invocation.tool, invocation.service, invocation.user);
    }
  }
  const authorizeHost = input.authorizeHost ?? unapprovedTooling(input);
  if (input.invocations.some(({ service }) => service === ":host")) yield* authorizeHost;
  const legacySession =
    admission === undefined ? yield* (yield* EnvironmentValueResolver).openSession() : undefined;
  // Running-command defaults come from the applied plan: a container created
  // before the project user existed has no mapping, so its commands must keep
  // the old identity. Reuse this lookup for the placement verdict.
  const readAppliedPlan = Effect.flatMap(RuntimeProviderRegistry, (registry) =>
    appliedAppPlan(registry, input.plan),
  );
  let appliedPlan = input.requiresProvider ? yield* readAppliedPlan : undefined;
  const selected =
    input.provider ??
    (input.requiresProvider
      ? yield* Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select(input.plan))
      : runtimeProviderService);
  const provider = input.requiresProvider
    ? yield* admitRecordedApp(selected, planAppKind(input.plan), [appliedPlan])
    : selected;
  if (admission !== undefined) {
    for (const invocation of input.invocations) {
      if (invocation.service === ":host") continue;
      yield* authorizeToolingService(input.plan, invocation.tool, invocation.service, invocation.user, {
        provider,
        engine: yield* ToolingEngine,
      });
    }
  }
  const session = legacySession ?? (yield* (yield* EnvironmentValueResolver).openSession());
  let combined: ToolingEngineResult = {
    tool: input.tool,
    service: "",
    exitCode: 0,
    stdout: "",
    stderr: "",
  };
  const started: string[] = [];
  const parked: string[] = [];
  const primary = input.plan.primaryService;
  const compared = new Set<string>();
  for (const [index, { whenStopped, ...typedInvocation }] of input.invocations.entries()) {
    let invocation = {
      ...typedInvocation,
      ...(admission === undefined ? {} : { agentEnvAllowlist: [] }),
      ...(typedInvocation.env === undefined
        ? {}
        : { env: yield* session.resolveEnvironment(typedInvocation.env) }),
    };
    let prepared: ContainerStepPreparation | undefined;
    if (typedInvocation.service !== ":host") {
      const serviceName = typedInvocation.service ?? primary;
      const findService = (services: AppPlanBase["services"]) =>
        serviceName === undefined
          ? undefined
          : Object.values(services).find((service) => String(service.name) === serviceName);
      const target = findService(input.plan.services);
      // Starting or parking an idle service requires separate lifecycle authority.
      prepared =
        admission === undefined && input.prepareContainerStep !== undefined && target !== undefined
          ? yield* input.prepareContainerStep(provider, { index, service: target.name, whenStopped })
          : undefined;
      if (prepared?.refreshed) appliedPlan = yield* readAppliedPlan;
      for (const name of prepared?.started ?? []) {
        if (!started.includes(name)) started.push(name);
      }
      for (const name of prepared?.parked ?? []) {
        if (!parked.includes(name)) parked.push(name);
      }
      const service = findService(appliedPlan?.services ?? {});
      if (
        serviceName !== undefined &&
        appliedPlan?.provider === input.plan.provider &&
        !compared.has(serviceName)
      ) {
        compared.add(serviceName);
        yield* publishNodePackageManagerWarning(findService(input.plan.services), service);
      }
      const identity = selectCommandIdentity({ taskUser: typedInvocation.user, service });
      if (identity.user !== undefined || Object.keys(identity.environment).length > 0) {
        invocation = {
          ...invocation,
          ...(identity.user === undefined ? {} : { user: identity.user }),
          ...(Object.keys(identity.environment).length === 0
            ? {}
            : { env: { ...identity.environment, ...(invocation.env ?? {}) } }),
        };
      }
    }
    const run: Effect.Effect<
      ToolingEngineResult,
      ToolingExecutionError,
      EnvironmentValueResolver | ToolingEngine
    > =
      invocation.service === ":host"
        ? Effect.gen(function* () {
            yield* authorizeHost;
            const shell = yield* Effect.serviceOption(ShellRunner);
            if (Option.isNone(shell)) {
              return yield* Effect.fail(
                new ToolingCompileError({
                  message: `ShellRunner is unavailable for tooling command ${input.tool}.`,
                  tool: input.tool,
                }),
              );
            }
            const hostRun = runHostToolingWith(shell.value, invocation, input.plan, provider);
            const planValues = planRedactionValues(input.plan);
            return yield* withShellRedactionTokens(
              {
                substring: input.redactionTokens ?? [],
                wholeToken: planValues.wholeTokenValues,
                publicValues: planValues.publicValues,
              },
              hostRun,
            );
          })
        : Effect.flatMap(ToolingEngine, (engine) =>
            authorizeToolingService(input.plan, invocation.tool, invocation.service, invocation.user, {
              provider,
              engine,
            }).pipe(Effect.andThen(() => engine.run(invocation, input.plan, provider))),
          );
    const result = yield* withToolingOutput(
      Effect.suspend(() => (invocation.signal?.aborted ? Effect.interrupt : run)),
    ).pipe(
      mapFailures((error) =>
        prepared?.inconclusive === true &&
        error._tag === "ServiceExecError" &&
        idleContainerState(error.details)
          ? new ServiceExecError({
              providerId: error.providerId,
              operation: error.operation,
              message: error.message,
              service: error.service,
              remediation: `Lando could not tell whether \`${error.service}\` was running, so it was not started. Run \`lando start -s ${error.service}\` and retry.`,
              ...(error.details === undefined ? {} : { details: error.details }),
              ...(error.cause === undefined ? {} : { cause: error.cause }),
            })
          : error,
      ),
    );
    combined = {
      ...result,
      stdout: combined.stdout + (result.stdout ?? ""),
      stderr: combined.stderr + (result.stderr ?? ""),
    };
    if (result.exitCode !== 0) break;
  }
  const [firstStarted, ...moreStarted] = started;
  const [firstParked, ...moreParked] = parked;
  return {
    ...combined,
    ...(firstStarted === undefined ? {} : { started: [firstStarted, ...moreStarted] }),
    ...(firstParked === undefined ? {} : { parked: [firstParked, ...moreParked] }),
  };
}, Effect.scoped);
