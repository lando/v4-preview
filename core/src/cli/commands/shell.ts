import { withAgentContextEnv } from "@lando/engine/config/agent-env";
import { resolveAgentEnvForwardAllowlist } from "@lando/engine/config/agent-env-policy";
import { loadUserLandofile } from "@lando/engine/landofile/app-resolution";
import { execExitUnobserved } from "@lando/engine/operations/exec-stream-drain";
import { unknownPlanServiceError } from "@lando/engine/operations/unknown-service";
import { planAppKind, requireOwningEngine } from "@lando/engine/providers/app-placement";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import {
  appliedAppPlan,
  appliedServicePlanFrom,
  selectCommandIdentity,
} from "@lando/engine/services/execution-identity";
import { requireUnmanagedShell } from "@lando/engine/services/shell-runner";
import { RedactionService, createPayloadValues } from "@lando/redaction/service";
import { createTimedPayload } from "@lando/redaction/timed-payload";
import { isStdioRendererIO } from "@lando/renderer/io";
import { emitOptionalStderr, emitOptionalStdout } from "@lando/renderer/output";
import type { AppPlanResolutionError } from "@lando/sdk/app";
import {
  type AppPlacementError,
  type DeprecatedSurfaceError,
  type ExecutionPolicyError,
  type ExecutionSessionClosedError,
  type ShellExecError,
  ShellRequiresTtyError,
  type ToolingExecError,
} from "@lando/sdk/errors";
import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import {
  AppPlanner,
  type CommandSpec,
  type ConfigService,
  DeprecationService,
  type ExecTarget,
  LandofileService,
  PathsService,
  type ProviderError,
  Renderer,
  RuntimeProviderRegistry,
  SecretStore,
  ShellRunner,
  drainExecStream,
  execContainerEndedWarning,
} from "@lando/sdk/services";
/**
 * `lando shell` — host shell at the app root by default, or a service shell with `--service`.
 *
 * Service mode runs a login shell in the requested service via provider execStream
 * (bash when present, otherwise sh). Host mode uses `ShellRunner` for an
 * interactive Bun Shell line REPL.
 */
import { DateTime, Effect, Option, Queue, Schema, Semaphore, Stream } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { serviceLoginShellCommand, withSessionNoHistoryEnv } from "../service-login-shell";
import { cancellableTerminalStdin } from "./terminal-stdin";

export interface ShellAppOptions {
  readonly host?: boolean;
  readonly service?: string;
  readonly noHistory?: boolean;
  readonly noInteractive?: boolean;
  readonly user?: string;
  readonly signal?: AbortSignal;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly io?: ShellIO;
  readonly isInteractive?: () => boolean;
  readonly historyFile?: string;
}

export interface ShellTerminalSize {
  readonly columns: number;
  readonly rows: number;
}

export interface ShellIO {
  readonly writeStdout: (chunk: string | Uint8Array) => void;
  readonly writeStderr: (chunk: string | Uint8Array) => void;
  readonly stdin?: AsyncIterable<Uint8Array>;
  readonly stdinIsTTY?: () => boolean;
  readonly stdinIsRaw?: () => boolean;
  readonly stdinIsPaused?: () => boolean;
  readonly setStdinRawMode?: (raw: boolean) => void;
  readonly resumeStdin?: () => void;
  readonly pauseStdin?: () => void;
  readonly terminalSize?: () => ShellTerminalSize | undefined;
  readonly onResize?: (listener: () => void) => () => void;
}

const processShellIO: ShellIO = {
  writeStdout: () => {},
  writeStderr: () => {},
  stdin: cancellableTerminalStdin(process.stdin),
  stdinIsTTY: () => process.stdin.isTTY === true,
  stdinIsRaw: () => process.stdin.isRaw === true,
  stdinIsPaused: () => process.stdin.isPaused(),
  setStdinRawMode: (raw) => process.stdin.setRawMode(raw),
  resumeStdin: () => {
    process.stdin.resume();
  },
  pauseStdin: () => {
    process.stdin.pause();
  },
  terminalSize: () => {
    const columns = process.stdout.columns;
    const rows = process.stdout.rows;
    return typeof columns === "number" && columns > 0 && typeof rows === "number" && rows > 0
      ? { columns, rows }
      : undefined;
  },
  onResize: (listener) => {
    // Bun reports the previous size inside a SIGWINCH handler; the stdout `resize` event carries the
    // new one, as `lando exec` and `lando ssh` already rely on.
    process.stdout.on("resize", listener);
    return () => process.stdout.off("resize", listener);
  },
};

export const ShellAppResult = Schema.Struct({
  mode: Schema.Literals(["host", "service"]).annotate({ description: "Shell execution location." }),
  app: Schema.String.annotate({ description: "Application name." }),
  shell: Schema.String.annotate({ description: "Shell used for the session." }),
  cwd: Schema.String.annotate({ description: "Working directory of the shell." }),
  service: Schema.optionalKey(Schema.String).annotate({ description: "Service name in service mode." }),
  exitCode: Schema.Number.annotate({ description: "Shell process exit code." }),
});
export type ShellAppResult = typeof ShellAppResult.Type;

export type ShellAppError =
  | AppPlacementError
  | AppPlanResolutionError
  | ProviderError
  | DeprecatedSurfaceError
  | ExecutionPolicyError
  | ExecutionSessionClosedError
  | ShellExecError
  | ShellRequiresTtyError
  | ToolingExecError;

export type ShellAppServices =
  | AppPlanner
  | ConfigService
  | LandofileService
  | PathsService
  | RuntimeProviderRegistry
  | SecretStore
  | ShellRunner;

const HOST_FLAG_DEPRECATION_ID = "app:shell --host";

const shellRequiresTtyError = (): ShellRequiresTtyError =>
  new ShellRequiresTtyError({
    message: "lando shell requires an interactive terminal (TTY).",
    remediation: "Run a command non-interactively with `lando exec <service> -- <command>`.",
  });

const recordHostFlagDeprecation = (enabled: boolean): Effect.Effect<void, DeprecatedSurfaceError> => {
  if (!enabled) return Effect.void;
  return Effect.serviceOption(DeprecationService).pipe(
    Effect.flatMap((deprecations) => {
      if (deprecations._tag === "None") return Effect.void;
      return deprecations.value.lookup("flag", HOST_FLAG_DEPRECATION_ID).pipe(
        Effect.flatMap((notice) =>
          notice._tag === "None"
            ? Effect.void
            : deprecations.value.use({
                kind: "flag",
                id: HOST_FLAG_DEPRECATION_ID,
                notice: notice.value,
                timestamp: DateTime.nowUnsafe(),
              }),
        ),
      );
    }),
  );
};

const resolveService = (
  serviceName: string,
  plan: AppPlanBase,
): Effect.Effect<ServicePlan, ToolingExecError> => {
  const match = Object.values(plan.services).find((service) => String(service.name) === serviceName);
  return match === undefined
    ? Effect.fail(
        unknownPlanServiceError({
          prefix: "shell",
          tool: "app:shell",
          requested: serviceName,
          services: plan.services,
          remediation: (first) => `Example: lando shell --service ${first}`,
        }),
      )
    : Effect.succeed(match);
};

const writeStdout = (io: ShellIO | undefined, chunk: string | Uint8Array): Effect.Effect<void> =>
  io === undefined ? emitOptionalStdout(chunk) : Effect.sync(() => io.writeStdout(chunk));

const writeStderr = (io: ShellIO | undefined, chunk: string | Uint8Array): Effect.Effect<void> =>
  io === undefined ? emitOptionalStderr(chunk) : Effect.sync(() => io.writeStderr(chunk));

const resizeStream = (io: ShellIO | undefined): Stream.Stream<ShellTerminalSize> => {
  if (io?.onResize === undefined || io.terminalSize === undefined) return Stream.empty;
  const onResize = io.onResize;
  const terminalSize = io.terminalSize;
  return Stream.callback<ShellTerminalSize>((emit) => {
    const listener = () => {
      const size = terminalSize();
      if (size !== undefined) Queue.offerUnsafe(emit, size);
    };
    return Effect.gen(function* () {
      const removeListener = onResize(listener);
      yield* Effect.addFinalizer(() => Effect.sync(removeListener));
    });
  });
};

const currentTerminalSize = (io: ShellIO | undefined): ShellTerminalSize | undefined => io?.terminalSize?.();

const withInteractiveStdinRawMode = <A, E, R>(
  io: ShellIO,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      if (io.stdin === undefined || io.stdinIsTTY?.() !== true || io.setStdinRawMode === undefined) {
        return () => {};
      }
      const wasRaw = io.stdinIsRaw?.() === true;
      const wasPaused = io.stdinIsPaused?.() === true;
      io.setStdinRawMode(true);
      io.resumeStdin?.();
      return () => {
        io.setStdinRawMode?.(wasRaw);
        if (wasPaused) io.pauseStdin?.();
      };
    }),
    () => effect,
    (restore) => Effect.sync(restore),
  );

export const shellApp = Effect.fn("ShellApp.shell")(function* (
  options: ShellAppOptions = {},
): Effect.fn.Return<ShellAppResult, ShellAppError, ShellAppServices> {
  yield* recordHostFlagDeprecation(options.host === true);
  const invocation = yield* CliInvocation;
  const sourceEnv = invocation.env;

  if (options.noInteractive === true) {
    return yield* Effect.fail(shellRequiresTtyError());
  }

  const landofileService = yield* LandofileService;
  const registry = yield* RuntimeProviderRegistry;

  const landofile = yield* loadUserLandofile(landofileService);
  const plan = yield* AppPlanner.use((planner) => planner.plan(landofile, { purpose: "existing" }));

  if (options.service !== undefined && options.service.length > 0) {
    const io =
      options.io ??
      (isStdioRendererIO(invocation.io)
        ? processShellIO
        : {
            writeStdout: invocation.io.writeStdout,
            writeStderr: invocation.io.writeStderr,
            ...(invocation.io.stdin === undefined ? {} : { stdin: invocation.io.stdin }),
            stdinIsTTY: () => invocation.io.stdinIsTTY === true,
          });
    const service = yield* resolveService(options.service, plan);
    const applied = yield* appliedAppPlan(registry, plan);
    const provider = yield* registry.select(plan);
    yield* requireOwningEngine(provider, planAppKind(plan), [applied]);
    const appliedService = appliedServicePlanFrom(applied, String(service.name));
    const identity = selectCommandIdentity({
      cliUser: options.user,
      service: appliedService,
    });
    const redaction = yield* Effect.serviceOption(RedactionService);
    const values = Option.isSome(redaction)
      ? yield* redaction.value.payloadValues()
      : createPayloadValues([]);
    // Per-fd timed payload streams, as the host shell uses: a prompt tail
    // held as a possible value prefix expires after the live hold instead
    // of waiting for the next output. Expiry delivery serializes with the
    // drain writes on one semaphore, so expired bytes never overtake or
    // interleave with admitted output.
    const renderer = yield* Effect.serviceOption(Renderer);
    const writeChunk = (fd: "stdout" | "stderr", bytes: Uint8Array): Effect.Effect<void> =>
      options.io !== undefined
        ? fd === "stdout"
          ? writeStdout(options.io, bytes)
          : writeStderr(options.io, bytes)
        : Option.isSome(renderer)
          ? renderer.value.output[fd](bytes)
          : Effect.void;
    const outputLock = Semaphore.makeUnsafe(1);
    const pending: Array<{ readonly fd: "stdout" | "stderr"; readonly bytes: Uint8Array }> = [];
    const drainPending: Effect.Effect<void> = Effect.suspend(() => {
      const next = pending[0];
      if (next === undefined) return Effect.void;
      return writeChunk(next.fd, next.bytes).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            pending.shift();
          }),
        ),
        Effect.andThen(drainPending),
      );
    });
    const makePayload = () => {
      // `emit` only queues bytes; the real write is the drain after the
      // tick. A refused drain is invisible to the timed payload, so
      // report it: the payload rearms a tick whose drain retries the
      // queued tail instead of leaving it off-screen while the shell
      // waits for input. The pending queue is shared, so either
      // payload's retry tick drains whichever fd was refused.
      let payload: ReturnType<typeof createTimedPayload<"stdout" | "stderr">> | undefined;
      const scheduleExpiry = (delayMillis: number, callback: () => void): (() => void) => {
        const timer = setTimeout(() => {
          Effect.runPromise(
            outputLock.withPermits(1)(
              Effect.suspend(() => {
                callback();
                return drainPending;
              }),
            ),
          ).then(
            () => undefined,
            () => payload?.deliveryFailed(),
          );
        }, delayMillis);
        timer.unref?.();
        return () => clearTimeout(timer);
      };
      payload = createTimedPayload<"stdout" | "stderr">({
        getValues: values,
        emit: (source, bytes) => {
          pending.push({ fd: source, bytes });
        },
        scheduleExpiry,
      });
      return payload;
    };
    const payloads = { stdout: makePayload(), stderr: makePayload() };
    const target: ExecTarget = {
      app: plan.id,
      service: service.name,
      plan,
      ...(identity.user === undefined ? {} : { user: identity.user }),
    };
    const terminalSize = currentTerminalSize(io);
    const allowlist = yield* resolveAgentEnvForwardAllowlist(landofile.document.agentEnv, sourceEnv);
    const forwardedEnv = withAgentContextEnv(options.env, sourceEnv, {
      allowlist,
      lowerThanEnv: service.environment,
    });
    const baseEnv = options.noHistory === true ? withSessionNoHistoryEnv(forwardedEnv ?? {}) : forwardedEnv;
    const serviceEnv =
      Object.keys(identity.environment).length === 0
        ? baseEnv
        : { ...identity.environment, ...(baseEnv ?? {}) };
    const spec: CommandSpec = {
      command: serviceLoginShellCommand(options.args),
      stdin: "inherit",
      ...(io.stdin === undefined ? {} : { stdinStream: io.stdin }),
      tty: true,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(serviceEnv === undefined ? {} : { env: serviceEnv }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(terminalSize === undefined ? {} : { terminalSize }),
      terminalResize: resizeStream(io),
    };
    const exit = yield* withInteractiveStdinRawMode(
      io,
      drainExecStream(
        provider.execStream(target, spec),
        (chunk) =>
          outputLock.withPermits(1)(
            Effect.suspend(() => {
              payloads[chunk.kind].write(chunk.kind, chunk.chunk);
              return drainPending;
            }),
          ),
        { signal: options.signal, failure: () => execExitUnobserved(provider.id, service.name) },
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            outputLock.withPermits(1)(
              Effect.suspend(() => {
                payloads.stdout.flush();
                payloads.stderr.flush();
                return drainPending;
              }),
            ),
          ),
        ),
        Effect.scoped,
      ),
    );
    if (exit.containerEnded !== undefined)
      yield* publishCommandWarnings([execContainerEndedWarning(String(service.name), exit.containerEnded)]);
    return {
      mode: "service" as const,
      app: plan.name,
      service: String(service.name),
      shell: "sh",
      cwd: options.cwd ?? service.workingDirectory ?? "/app",
      exitCode: exit.exitCode,
    };
  }

  const shellRunner = yield* ShellRunner;
  const paths = yield* PathsService;
  const secretStore = yield* SecretStore;
  const interactive =
    options.isInteractive?.() ?? (invocation.io.stdinIsTTY === true && invocation.io.stdoutIsTTY === true);
  if (!interactive) return yield* Effect.fail(shellRequiresTtyError());

  const cwd = options.cwd ?? String(plan.root);
  yield* requireUnmanagedShell(cwd);
  const hostUser = sourceEnv.USER ?? sourceEnv.USERNAME;
  const hostHome = sourceEnv.HOME ?? sourceEnv.USERPROFILE;
  const env: Record<string, string> = {
    ...(options.env ?? {}),
    LANDO: "ON",
    LANDO_DEBUG: sourceEnv.LANDO_DEBUG === "1" ? "1" : "",
    LANDO_HOST_IP: "127.0.0.1",
    LANDO_HOST_OS: process.platform,
    LANDO_APP_NAME: plan.name,
    LANDO_APP_KIND: "user",
    LANDO_APP_ROOT: String(plan.root),
    LANDO_PROJECT: String(plan.slug),
    LANDO_PROJECT_MOUNT: String(plan.root),
    ...(hostUser === undefined ? {} : { LANDO_HOST_USER: hostUser }),
    ...(process.getuid === undefined ? {} : { LANDO_HOST_UID: String(process.getuid()) }),
    ...(process.getgid === undefined ? {} : { LANDO_HOST_GID: String(process.getgid()) }),
    ...(hostHome === undefined ? {} : { LANDO_HOST_HOME: hostHome }),
  };

  const historyFile =
    options.noHistory === true
      ? undefined
      : (options.historyFile ?? paths.shellHistoryFile(plan.name, String(plan.root)));

  const launched = yield* shellRunner.interactive({
    cwd,
    env,
    resolveSecret: (id) => secretStore.get(id),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(historyFile === undefined ? {} : { historyFile }),
  });

  return {
    mode: "host" as const,
    app: plan.name,
    shell: "Bun.$",
    cwd,
    exitCode: launched.exitCode,
  };
});

export const renderShellAppResult = (_result: ShellAppResult): string | undefined => undefined;
