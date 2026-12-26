import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { runProbe } from "@lando/sdk/probe";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { ExecTarget, ProviderError } from "@lando/sdk/services";
import { Duration, Effect, Exit, Schema, type Scope } from "effect";
import type { ProviderErrorContext } from "./engine-api.ts";
import { type SupervisedTarget, supervisedInstanceEnded, supervisionFailure } from "./exec-launch.ts";
import { exec as transportExec } from "./podman/exec-transport.ts";

/** The exec supervision owns while it runs and after its caller stopped reading. */
export interface SupervisedExec extends SupervisedTarget {
  readonly ctx: ProviderErrorContext;
  readonly plan: AppPlanBase;
  readonly target: ExecTarget;
  readonly nonce: string;
  readonly signal: AbortSignal | undefined;
}

/** A cancellation target: the exec to stop, and what the attach observed about its start. */
export interface SupervisedExecCancel extends SupervisedExec {
  readonly execId: string;
  /** The engine accepted the exec start (its response head) before the attach settled. */
  readonly startAccepted: boolean;
}

/** A fiber interruption with no signal of its own cancels as SIGTERM. */
const execCancelSignal = (signal: AbortSignal | undefined): "INT" | "TERM" =>
  signal?.aborted === true && signal.reason === "SIGINT" ? "INT" : "TERM";

// Engines always send `Running`; an entry without it is a finished exec, as the transport reads it.
// `Pid` is what tells an exec that exited from one that never started (a not-yet-started exec also
// reports `Running: false, ExitCode: 0`). Docker sends `ExitCode: null` until an exec exits.
const ExecState = Schema.Struct({
  Running: Schema.optionalKey(Schema.Boolean),
  Pid: Schema.optionalKey(Schema.Number),
  ExitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

interface ExecObservation {
  readonly running: boolean;
  readonly pid: number | undefined;
  readonly exitCode: number | undefined;
}

const KILLED_WITH_INSTANCE: ExecObservation = { running: false, pid: undefined, exitCode: 137 };

const unavailable = (exec: SupervisedExec, cause?: unknown) =>
  new ProviderUnavailableError({
    providerId: exec.ctx.providerId,
    operation: "exec",
    message: "Could not cancel and observe the container exec after its control channel stalled.",
    remediation: "Check the provider connection and service processes before retrying.",
    ...(cause === undefined ? {} : { cause }),
  });

const inspectExec = (exec: SupervisedExec, execId: string): Effect.Effect<ExecObservation, ProviderError> => {
  const request = exec.api.request;
  if (request === undefined) return Effect.fail(unavailable(exec));
  return Effect.gen(function* () {
    const response = yield* request({
      method: "GET",
      path: `/exec/${encodeURIComponent(execId)}/json`,
    });
    if (response.status < 200 || response.status >= 300) {
      // Engines can discard the exec session before cancellation can inspect it.
      if (yield* supervisedInstanceEnded(exec)) return KILLED_WITH_INSTANCE;
      return yield* Effect.fail(unavailable(exec));
    }
    const state = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExecState))(response.body).pipe(
      mapFailures((cause) => unavailable(exec, cause)),
    );
    return {
      running: state.Running === true,
      pid:
        typeof state.Pid === "number" && Number.isInteger(state.Pid) && state.Pid > 0 ? state.Pid : undefined,
      exitCode:
        typeof state.ExitCode === "number" &&
        Number.isInteger(state.ExitCode) &&
        state.ExitCode >= 0 &&
        state.ExitCode <= 255
          ? state.ExitCode
          : undefined,
    };
  });
};

/**
 * The nonce-addressed control exec. `false` means no supervisor answered (exit 3).
 */
const signalSupervisor = (exec: SupervisedExec): Effect.Effect<boolean, ProviderError, Scope.Scope> =>
  transportExec(
    exec.plan,
    exec.target,
    {
      command: [exec.helper, "exec-signal", "--nonce", exec.nonce, execCancelSignal(exec.signal)],
      raw: true,
    },
    { api: exec.api, ctx: exec.ctx, containerId: exec.containerId },
  ).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0 || result.exitCode === 3
        ? Effect.succeed(result.exitCode === 0)
        : Effect.fail(unavailable(exec, { exitCode: result.exitCode })),
    ),
  );

/**
 * Poll the exec until it stops. An accepted start must also show that the payload ran (a pid or a
 * signal exit): `Running: false` alone describes an exec the engine has not spawned yet.
 */
const awaitExecStopped = (
  exec: SupervisedExec,
  execId: string,
  policy: { readonly maxAttempts: number; readonly delay: Duration.Duration },
): Effect.Effect<void, ProviderError> => {
  let observed: Exit.Exit<ExecObservation, ProviderError> = Exit.succeed({
    running: true,
    pid: undefined,
    exitCode: undefined,
  });
  const stopped = (state: ExecObservation): boolean =>
    !state.running && (state.pid !== undefined || (state.exitCode ?? 0) > 0);
  return runProbe(
    {
      id: "exec-disconnect-join",
      policy,
      classify: {
        success: () => (Exit.isFailure(observed) || stopped(observed.value) ? "green" : "yellow"),
        failure: () => "red",
      },
    },
    inspectExec(exec, execId).pipe(
      Effect.tap((state) =>
        Effect.sync(() => {
          observed = Exit.succeed(state);
        }),
      ),
      Effect.catch((error) =>
        Effect.sync(() => {
          observed = Exit.fail(error);
        }),
      ),
    ),
  ).pipe(
    mapFailures((cause) => unavailable(exec, cause)),
    Effect.andThen(
      Effect.suspend(() =>
        Exit.isFailure(observed)
          ? Effect.failCause(observed.cause)
          : stopped(observed.value)
            ? Effect.void
            : Effect.fail(supervisionFailure(exec, "cleanup-unconfirmed")),
      ),
    ),
  );
};

const JOIN = { maxAttempts: 11, delay: Duration.millis(100) } as const;
const CANCEL_BUDGET = Duration.millis(1500);

/**
 * The out-of-band cancellation fallback, identical for terminal and piped payloads.
 *
 * The SIGNAL frame could not be written or the payload did not join, so the attach was disconnected
 * and has settled. When the engine never accepted the start, nothing launched and the aborted
 * request was this exec's only start attempt: one inspection proves it, because such an exec reports
 * `Running: false` with no `Pid`. Otherwise one control exec signals the supervisor by nonce and the
 * inspection confirms the payload stopped; a refused control exec is settled when one container
 * inspection shows the run the exec started in has ended.
 */
export const cancelWedgedExec = (
  session: SupervisedExecCancel,
): Effect.Effect<void, ProviderError, Scope.Scope> => {
  const { execId } = session;
  return Effect.gen(function* () {
    if (!session.startAccepted) {
      const state = yield* inspectExec(session, execId);
      if (!state.running && state.pid === undefined) return;
    }
    // A container whose run ended refuses the control exec, and that end already killed the payload.
    const ended = yield* signalSupervisor(session).pipe(
      Effect.as(false),
      Effect.catch((error) =>
        Effect.flatMap(supervisedInstanceEnded(session), (instance) =>
          instance === undefined ? Effect.fail(error) : Effect.succeed(true),
        ),
      ),
    );
    if (ended) return;
    yield* awaitExecStopped(session, execId, JOIN);
  }).pipe(
    Effect.interruptible,
    Effect.timeout(CANCEL_BUDGET),
    Effect.catchTag("TimeoutError", (cause) => Effect.fail(unavailable(session, cause))),
  );
};
