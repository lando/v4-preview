import type { ExecAppOptions, ExecAppResult, ExecAppError as SdkExecAppError } from "@lando/sdk/app";
import {
  type ComposeKeyRejectedError,
  type LandofileLoadExpressionError,
  ToolingExecError,
} from "@lando/sdk/errors";
import type { AppPlanBase, HostTerminal, LoadScopedLandofile, ServicePlan } from "@lando/sdk/schema";
import {
  type AppPlanner,
  type CommandSpec,
  type ConfigService,
  EnvironmentValueResolver,
  type ExecTarget,
  LandofileService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StreamFrameSink,
  type StreamFrameSinkShape,
  collectExecStream,
  execContainerEndedWarning,
} from "@lando/sdk/services";
import { Effect, type Option, Stream } from "effect";
import { withAgentContextEnv } from "../config/agent-env.ts";
import { resolveAgentEnvForwardAllowlist } from "../config/agent-env-policy.ts";
import { withTerminalEnv } from "../config/terminal-env.ts";
import { authorizeService } from "../execution/admission.ts";
import { preflightEnvironment } from "../execution/environment-preflight.ts";
import { type ResolvedAppTarget, loadUserLandofileAt, planExistingApp } from "../landofile/app-resolution.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { appliedAppPlan, selectCommandIdentity } from "../services/execution-identity.ts";
import { HostExecutionDefaults, resolveScopedInvocationCwd } from "../services/host-execution-context.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import { resolveContainerCwd } from "../subsystems/host-proxy/cwd-remap.ts";
import { execExitUnobserved } from "./exec-stream-drain.ts";
import { publishNodePackageManagerWarning } from "./node-package-manager-warning.ts";
import { availableServiceList, unknownPlanServiceError } from "./unknown-service.ts";

export type ExecAppError = SdkExecAppError | ComposeKeyRejectedError | LandofileLoadExpressionError;
export type { ExecAppOptions, ExecAppResult } from "@lando/sdk/app";

export type ExecAppRuntimeOptions = ExecAppOptions & {
  /**
   * How many command words the CLI user typed before `--` (-1: no `--`). With
   * 0 the first word is the program, never a service. Absent for library, MCP,
   * and event command arrays, which keep literal handling.
   */
  readonly cliSeparatorAt?: number;
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  readonly terminalResize?: Stream.Stream<{ readonly columns: number; readonly rows: number }>;
  readonly hostTerminal?: HostTerminal;
  readonly signal?: AbortSignal;
};

export type ExecAppResultWithTokens = ExecAppResult & {
  readonly redactionTokens?: ReadonlyArray<string>;
};

export const execAppRedactionTokens = (result: unknown): ReadonlyArray<string> => {
  if (result === null || typeof result !== "object" || !("redactionTokens" in result)) return [];
  const tokens = result.redactionTokens;
  if (!Array.isArray(tokens)) return [];
  return tokens.filter((token): token is string => typeof token === "string");
};

export type ExecAppServices =
  | AppPlanner
  | ConfigService
  | LandofileService
  | RuntimeProviderRegistry
  | EnvironmentValueResolver;

const noPrimaryServiceError = (services: AppPlanBase["services"]): ToolingExecError => {
  const list = availableServiceList(services);
  const first = list.split(", ")[0];
  return new ToolingExecError({
    message:
      list.length === 0
        ? "exec needs a service, but this app has none."
        : `exec needs a service (available: ${list}).`,
    tool: "app:exec",
    remediation:
      first === undefined || first.length === 0
        ? "Add a service to the Landofile before running lando exec."
        : `Example: lando exec ${first} -- <command>`,
  });
};

export const splitExecServiceCommand = (
  plan: AppPlanBase,
  options: Pick<ExecAppRuntimeOptions, "service" | "command" | "cliSeparatorAt">,
): { readonly service: string | undefined; readonly command: ReadonlyArray<string> } => {
  const { service: explicitService, command, cliSeparatorAt } = options;
  if (explicitService !== undefined && explicitService.length > 0) {
    return { service: explicitService, command };
  }
  const [first, ...rest] = command;
  if (first === undefined || rest.length === 0) return { service: undefined, command };
  const match = Object.values(plan.services).find((service) => String(service.name) === first);
  if (match === undefined) return { service: undefined, command };
  // The CLI already removed its own `--`, so a `--` left after the service is the command's.
  const peeled = cliSeparatorAt === undefined && rest[0] === "--" ? rest.slice(1) : rest;
  return { service: first, command: peeled };
};

const resolveService = (
  requested: string | undefined,
  plan: AppPlanBase,
): Effect.Effect<ServicePlan, ToolingExecError> => {
  if (requested !== undefined && requested.length > 0) {
    const match = Object.values(plan.services).find((service) => String(service.name) === requested);
    if (match === undefined)
      return Effect.fail(
        unknownPlanServiceError({
          prefix: "exec",
          tool: "app:exec",
          requested,
          services: plan.services,
          remediation: (first) => `Example: lando exec ${first} -- <command>`,
        }),
      );
    return Effect.succeed(match);
  }
  const name = plan.primaryService;
  const primary = Object.values(plan.services).find((service) => service.name === name);
  if (primary === undefined) return Effect.fail(noPrimaryServiceError(plan.services));
  return Effect.succeed(primary);
};

const inheritTty = (options: ExecAppRuntimeOptions): boolean => options.tty === true;

const inheritStdin = (options: ExecAppRuntimeOptions): boolean => options.stdinStream !== undefined;

export const execServiceCommand = Effect.fn("AppOperation.execServiceCommand")(function* (
  input: {
    readonly provider: RuntimeProviderShape;
    readonly target: ExecTarget;
    readonly service: ServicePlan;
    readonly options: ExecAppRuntimeOptions;
  },
  sink: Option.Option<StreamFrameSinkShape>,
) {
  const { provider, target, service, options } = input;
  const intent = {
    kind: "dispatch",
    phase: "prepare",
    provider,
    target,
    service,
    command: options.command,
  } as const;
  const admission = yield* authorizeService(intent);
  const host = yield* HostExecutionDefaults;
  const tty = inheritTty(options);
  const session = yield* (yield* EnvironmentValueResolver).openSession();
  const typedEnv = withTerminalEnv({
    tty,
    hostEnv: host?.env ?? process.env,
    ...(options.hostTerminal === undefined ? {} : { hostTerminal: options.hostTerminal }),
    serviceEnv: service.environment,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const mergedEnv = typedEnv === undefined ? undefined : yield* session.resolveEnvironment(typedEnv);
  const cwd = resolveContainerCwd(service, options.cwd, yield* resolveScopedInvocationCwd());
  const spec: CommandSpec = {
    command: options.command,
    ...(cwd === undefined ? {} : { cwd }),
    ...(mergedEnv === undefined || Object.keys(mergedEnv).length === 0 ? {} : { env: mergedEnv }),
    ...(tty
      ? {
          tty: true,
          ...(options.hostTerminal?.columns !== undefined && options.hostTerminal.rows !== undefined
            ? { terminalSize: { columns: options.hostTerminal.columns, rows: options.hostTerminal.rows } }
            : {}),
          ...(options.terminalResize === undefined ? {} : { terminalResize: options.terminalResize }),
        }
      : {}),
    ...(inheritStdin(options) ? { stdin: "inherit", stdinStream: options.stdinStream } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const stream =
    admission === undefined
      ? provider.execStream(target, spec)
      : Stream.unwrap(
          authorizeService({ ...intent, phase: "subscribe" }, admission).pipe(
            Effect.map(() => provider.execStream(target, spec)),
          ),
        );
  const { containerEnded, ...result } = yield* collectExecStream(stream, sink, {
    signal: options.signal,
    failure: () => execExitUnobserved(provider.id, target.service),
  });
  if (containerEnded !== undefined)
    yield* publishCommandWarnings([execContainerEndedWarning(String(service.name), containerEnded)]);
  return result;
}, Effect.scoped);

export const execApp = Effect.fn("AppOperation.exec")(function* (
  options: ExecAppRuntimeOptions,
  appTarget?: ResolvedAppTarget,
): Effect.fn.Return<ExecAppResult, ExecAppError, ExecAppServices> {
  const admission = yield* authorizeService(
    appTarget?.plan === undefined ? undefined : { kind: "app", target: appTarget, options },
  );
  yield* preflightEnvironment(options.env);
  const landofileService = yield* LandofileService;
  const registry = yield* RuntimeProviderRegistry;

  let plan: AppPlanBase;
  let landofile: LoadScopedLandofile | undefined;
  if (appTarget?.plan !== undefined) {
    plan = appTarget.plan;
    landofile = appTarget.landofile;
    if (!landofile && admission === undefined)
      landofile = yield* loadUserLandofileAt(landofileService, appTarget.root);
  } else {
    ({ plan, landofile } = yield* planExistingApp);
  }

  const split =
    options.cliSeparatorAt === 0
      ? { service: options.service, command: options.command }
      : splitExecServiceCommand(plan, options);
  // `lando exec web -c x`: a flag right after a positional service, with no `--` anywhere.
  if (
    options.cliSeparatorAt === -1 &&
    split.command !== options.command &&
    split.command[0]?.startsWith("-") === true
  ) {
    return yield* Effect.fail(
      new ToolingExecError({
        message: `Lando can't tell where the command starts: ${split.command[0]} follows service ${split.service} without --.`,
        tool: "app:exec",
        remediation: `Put the command after --, for example: lando exec -s ${split.service} -- <command>`,
      }),
    );
  }
  if (split.command.length === 0) {
    const list = availableServiceList(plan.services);
    const first = split.service ?? list.split(", ")[0];
    return yield* Effect.fail(
      new ToolingExecError({
        message: "exec requires a command to run.",
        tool: "app:exec",
        remediation:
          first === undefined || first.length === 0
            ? "Pass a command after --, e.g. lando exec -- ls."
            : `Example: lando exec ${first} -- <command>`,
      }),
    );
  }

  const service = yield* resolveService(split.service, plan);
  yield* registerPlanRedaction(plan);
  const provider = yield* registry.select(plan);
  if (admission && appTarget)
    yield* authorizeService({ kind: "provider", target: appTarget, provider, service }, admission);
  const applied = yield* appliedAppPlan(registry, plan);
  if (admission && appTarget)
    yield* authorizeService({ kind: "placement", target: appTarget, provider, service, applied }, admission);
  yield* requireOwningEngine(provider, appTarget?.app.kind ?? "user", [applied]);
  const appliedService = Object.values(applied?.services ?? {}).find((entry) => entry.name === service.name);
  if (applied?.provider === plan.provider) yield* publishNodePackageManagerWarning(service, appliedService);
  const identity = selectCommandIdentity({
    cliUser: options.user,
    service: appliedService,
  });
  const target: ExecTarget = {
    app: plan.id,
    service: service.name,
    plan,
    ...(identity.user === undefined ? {} : { user: identity.user }),
  };
  // Installation-wide agent forwarding cannot grant host values to a managed invocation.
  let env = options.env;
  if (admission === undefined && landofile !== undefined) {
    const hostEnv = (yield* HostExecutionDefaults)?.env ?? process.env;
    const allowlist = yield* resolveAgentEnvForwardAllowlist(landofile.document.agentEnv, hostEnv);
    env = withAgentContextEnv(env, hostEnv, {
      allowlist,
      lowerThanEnv: service.environment,
    });
  }
  const commandEnv =
    Object.keys(identity.environment).length === 0 ? env : { ...identity.environment, ...(env ?? {}) };
  const sink = yield* Effect.serviceOption(StreamFrameSink);
  const result = yield* execServiceCommand(
    {
      provider,
      target,
      service,
      options: {
        ...options,
        command: split.command,
        ...(commandEnv === undefined ? {} : { env: commandEnv }),
      },
    },
    sink,
  );

  const withTokens: ExecAppResultWithTokens = {
    app: plan.name,
    service: String(service.name),
    command: split.command,
    ...result,
  };
  return withTokens;
});
