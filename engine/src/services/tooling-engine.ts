import { ToolingExecError } from "@lando/sdk/errors";
import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import {
  type CommandSpec,
  EnvironmentValueResolver,
  type EnvironmentValueResolverSession,
  type EphemeralServiceTarget,
  type ExecChunk,
  type ExecTarget,
  type ProviderError,
  type RuntimeProviderShape,
  StreamFrameSink,
  ToolingEngine,
  type ToolingEngineResult,
  type ToolingInvocation,
  collectExecStream,
  execContainerEndedWarning,
} from "@lando/sdk/services";
import { Effect, Layer, type Scope, type Stream } from "effect";
import { withAgentContextEnv } from "../config/agent-env.ts";
import { withTerminalEnv } from "../config/terminal-env.ts";
import { execExitUnobserved } from "../operations/exec-stream-drain.ts";
import { resolveContainerCwd } from "../subsystems/host-proxy/cwd-remap.ts";
import { publishCommandWarnings } from "./command-warnings.ts";
import { HostExecutionDefaults, resolveScopedInvocationCwd } from "./host-execution-context.ts";

const availableServiceList = (services: AppPlanBase["services"]) =>
  Object.values(services)
    .map((service) => service.name)
    .sort()
    .join(", ");

export const noCommandsError = (tool: string): ToolingExecError =>
  new ToolingExecError({
    message: `Tooling task ${tool} has no commands to run.`,
    tool,
    remediation: `Add at least one command under tooling.${tool}.`,
  });

const noPrimaryServiceError = (tool: string, services: AppPlanBase["services"]) => {
  const available = availableServiceList(services);
  return new ToolingExecError({
    message: `Tooling task ${tool} did not declare service: and the app has no primary service. Set service: on the task or mark one of the available services as primary${available.length === 0 ? "." : `: ${available}.`}`,
    tool,
    remediation:
      available.length === 0
        ? `Declare a service in the Landofile, or set service: on tooling.${tool}.`
        : `Set service: on tooling.${tool} or top-level primary: to one of: ${available}.`,
  });
};

const unknownServiceError = (tool: string, requested: string, services: AppPlanBase["services"]) => {
  const available = availableServiceList(services);
  return new ToolingExecError({
    message: `Tooling task ${tool} declared service: ${requested} but no such service exists in the app plan${available.length === 0 ? "." : ` (available: ${available}).`}`,
    tool,
    remediation:
      available.length === 0
        ? `Add service ${requested} to the Landofile, or change tooling.${tool}.service to an existing service.`
        : `Change tooling.${tool}.service to one of: ${available}.`,
  });
};

const resolveService = (
  invocation: ToolingInvocation,
  plan: AppPlanBase,
): Effect.Effect<ServicePlan, ToolingExecError> => {
  if (invocation.service !== undefined) {
    const matching = Object.values(plan.services).find((service) => service.name === invocation.service);
    if (matching === undefined) {
      return Effect.fail(unknownServiceError(invocation.tool, invocation.service, plan.services));
    }
    return Effect.succeed(matching);
  }
  const name = plan.primaryService;
  const primary = Object.values(plan.services).find((service) => service.name === name);
  if (primary === undefined) {
    return Effect.fail(noPrimaryServiceError(invocation.tool, plan.services));
  }
  return Effect.succeed(primary);
};

const execSpec = (input: {
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly command: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly tty: boolean;
  readonly hostTerminal: ToolingInvocation["hostTerminal"];
  readonly stdinStream: ToolingInvocation["stdinStream"];
  readonly terminalResize: ToolingInvocation["terminalResize"];
  readonly signal: ToolingInvocation["signal"];
  readonly serviceEnv: ServicePlan["environment"];
}): CommandSpec => {
  // A PTY without a forwarded keyboard cannot dismiss a pager. Default only
  // that case to cat, without overriding service or task env.
  const merged = withTerminalEnv({
    tty: input.tty,
    hostEnv: input.hostEnv,
    ...(input.hostTerminal === undefined ? {} : { hostTerminal: input.hostTerminal }),
    serviceEnv: input.serviceEnv,
    env: {
      ...(input.tty && input.stdinStream === undefined && input.serviceEnv.PAGER === undefined
        ? { PAGER: "cat" }
        : {}),
      ...input.env,
    },
  });
  const env =
    merged === undefined
      ? undefined
      : input.tty && input.hostTerminal !== undefined
        ? Object.fromEntries(Object.entries(merged).filter(([name]) => name !== "CI"))
        : merged;
  return {
    command: input.command,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(env === undefined || Object.keys(env).length === 0 ? {} : { env }),
    ...(input.tty ? { tty: true } : {}),
    // A supervised exec always attaches its framed stdin; with no keyboard the host sends EOF,
    // which detaches the terminal's input without closing the payload's pty.
    ...(input.stdinStream !== undefined ? { stdin: "inherit", stdinStream: input.stdinStream } : {}),
    ...(input.terminalResize === undefined ? {} : { terminalResize: input.terminalResize }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.tty && input.hostTerminal?.columns !== undefined && input.hostTerminal.rows !== undefined
      ? { terminalSize: { columns: input.hostTerminal.columns, rows: input.hostTerminal.rows } }
      : {}),
  };
};

type OpenCommand = (
  target: ExecTarget & { readonly plan: AppPlanBase },
  spec: CommandSpec,
  session: EnvironmentValueResolverSession,
) => Stream.Stream<ExecChunk, ProviderError, Scope.Scope>;

const runCommands = Effect.fnUntraced(function* (
  invocation: ToolingInvocation,
  plan: AppPlanBase,
  provider: Pick<RuntimeProviderShape, "id">,
  open: OpenCommand,
) {
  if (invocation.commands.length === 0) {
    return yield* Effect.fail(noCommandsError(invocation.tool));
  }
  const service = yield* resolveService(invocation, plan);
  const host = yield* HostExecutionDefaults;
  const hostEnv = host?.env ?? process.env;
  const cwd = resolveContainerCwd(service, invocation.cwd, yield* resolveScopedInvocationCwd());
  const session = yield* (yield* EnvironmentValueResolver).openSession();
  const typedEnv = withAgentContextEnv(invocation.env, hostEnv, {
    lowerThanEnv: service.environment,
    ...(invocation.agentEnvAllowlist === undefined ? {} : { allowlist: invocation.agentEnvAllowlist }),
  });
  const env = typedEnv === undefined ? undefined : yield* session.resolveEnvironment(typedEnv);
  const sink = yield* Effect.serviceOption(StreamFrameSink);
  const tty = invocation.tty === true;
  let exitCode = 0;
  let stdout = "";
  let stderr = "";
  for (const command of invocation.commands) {
    if (invocation.signal?.aborted) return yield* Effect.interrupt;
    const target = {
      app: plan.id,
      service: service.name,
      plan,
      ...(invocation.user === undefined ? {} : { user: invocation.user }),
    };
    const result = yield* collectExecStream(
      open(
        target,
        execSpec({
          hostEnv,
          command,
          cwd,
          env,
          tty,
          hostTerminal: invocation.hostTerminal,
          stdinStream: invocation.stdinStream,
          terminalResize: invocation.terminalResize,
          signal: invocation.signal,
          serviceEnv: service.environment,
        }),
        session,
      ),
      sink,
      { signal: invocation.signal, failure: () => execExitUnobserved(provider.id, service.name) },
    );
    if (result.containerEnded !== undefined)
      yield* publishCommandWarnings([execContainerEndedWarning(String(service.name), result.containerEnded)]);
    stdout += result.stdout ?? "";
    stderr += result.stderr ?? "";
    exitCode = result.exitCode;
    if (exitCode !== 0) break;
  }
  const out: ToolingEngineResult = {
    tool: invocation.tool,
    service: service.name,
    exitCode,
    stdout,
    stderr,
  };
  return out;
}, Effect.scoped);

const providerExecRun = Effect.fn("ToolingEngine.run")(
  (invocation: ToolingInvocation, plan: AppPlanBase, provider: RuntimeProviderShape) =>
    runCommands(invocation, plan, provider, (target, spec) => provider.execStream(target, spec)),
);

/**
 * Runs an invocation in a one-off container of its service instead of exec in the running one.
 * The command, working directory, user, and environment are the ones exec would use; `plan` must
 * carry the service's built artifact.
 */
export const runEphemeralToolingInvocation = Effect.fn("ToolingEngine.runEphemeral")(
  (
    invocation: ToolingInvocation,
    plan: AppPlanBase,
    provider: RuntimeProviderShape,
    runEphemeralService: NonNullable<RuntimeProviderShape["runEphemeralService"]>,
    onVolumeCreated?: EphemeralServiceTarget["onVolumeCreated"],
  ) =>
    runCommands(invocation, plan, provider, (target, spec, session) =>
      runEphemeralService.call(
        provider,
        {
          ...target,
          resolveServiceEnvironment: (service) => session.resolveEnvironment(service.environment),
          ...(onVolumeCreated === undefined ? {} : { onVolumeCreated }),
        },
        spec,
      ),
    ),
);

export const layer = Layer.effect(
  ToolingEngine,
  Effect.gen(function* () {
    const resolver = yield* EnvironmentValueResolver;
    return ToolingEngine.of({
      id: "providerExec",
      run: (invocation, plan, provider) =>
        providerExecRun(invocation, plan, provider).pipe(
          Effect.provideService(EnvironmentValueResolver, resolver),
        ),
    });
  }),
);
