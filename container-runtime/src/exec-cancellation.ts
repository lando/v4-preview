import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { runProbe } from "@lando/sdk/probe";
import type { AppPlan } from "@lando/sdk/schema";
import type { ExecTarget, ProviderError } from "@lando/sdk/services";
import { Deferred, Duration, Effect, Exit, Schema, type Scope } from "effect";
import type { EngineHttpApi, ProviderErrorContext } from "./engine-api.ts";
import { supervisionFailure } from "./exec-launch.ts";
import { exec as transportExec } from "./podman/exec-transport.ts";

/** The exec supervision owns while it runs and after its caller stopped reading. */
export interface SupervisedExec {
  readonly api: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
  readonly plan: AppPlan;
  readonly target: ExecTarget;
  readonly containerId: string;
  readonly helper: string;
  readonly nonce: string;
  readonly signal: AbortSignal | undefined;
}

/** A fiber interruption with no signal of its own cancels as SIGTERM. */
const execCancelSignal = (signal: AbortSignal | undefined): "INT" | "TERM" =>
  signal?.aborted === true && signal.reason === "SIGINT" ? "INT" : "TERM";

// Engines always send `Running`; an entry without it is a finished exec, as the transport reads it.
const ExecState = Schema.Struct({ Running: Schema.optionalKey(Schema.Boolean) });

const unavailable = (exec: SupervisedExec, cause?: unknown) =>
  new ProviderUnavailableError({
    providerId: exec.ctx.providerId,
    operation: "exec",
    message: "Could not cancel and observe the container exec after its control channel stalled.",
    remediation: "Check the provider connection and service processes before retrying.",
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * The nonce-addressed control exec. `false` means no supervisor answered (exit 3), so the caller
 * decides whether that proves the exec gone or merely a start that has not landed yet.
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

/** Poll the exec until it stops, failing `cleanup-unconfirmed` if it is still running at the end. */
const awaitExecStopped = (
  exec: SupervisedExec,
  execId: string,
  policy: { readonly maxAttempts: number; readonly delay: Duration.Duration },
): Effect.Effect<void, ProviderError> => {
  const request = exec.api.request;
  if (request === undefined) return Effect.fail(unavailable(exec));
  let observed: Exit.Exit<boolean, ProviderError> = Exit.succeed(true);
  return runProbe(
    {
      id: "exec-disconnect-join",
      policy,
      classify: {
        success: () => (Exit.isFailure(observed) || !observed.value ? "green" : "yellow"),
        failure: () => "red",
      },
    },
    Effect.gen(function* () {
      const response = yield* request({
        method: "GET",
        path: `/exec/${encodeURIComponent(execId)}/json`,
      });
      if (response.status < 200 || response.status >= 300) return yield* Effect.fail(unavailable(exec));
      const state = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExecState))(response.body).pipe(
        mapFailures((cause) => unavailable(exec, cause)),
      );
      return state.Running === true;
    }).pipe(
      Effect.exit,
      Effect.tap((exit) =>
        Effect.sync(() => {
          observed = exit;
        }),
      ),
    ),
  ).pipe(
    mapFailures((cause) => unavailable(exec, cause)),
    Effect.andThen(
      Effect.suspend(() =>
        Exit.isFailure(observed)
          ? Effect.failCause(observed.cause)
          : observed.value
            ? Effect.fail(supervisionFailure(exec, "cleanup-unconfirmed"))
            : Effect.void,
      ),
    ),
  );
};

const IN_BAND_JOIN = { maxAttempts: 11, delay: Duration.millis(100) } as const;
const IN_BAND_CANCEL_BUDGET = Duration.millis(1500);
// Both TTY waits are bounded only by the one deadline on the whole cancellation.
const TTY_POLL = { maxAttempts: Number.MAX_SAFE_INTEGER, delay: Duration.millis(100) } as const;

/** The spec budget for a TTY cancellation: control exec, the supervisor's grace, and the join. */
const EXEC_TTY_CANCEL_BUDGET = Duration.seconds(6);

/**
 * Non-TTY cancellation fallback: the in-band control frame stalled, so disconnect the attach and
 * signal the supervisor out of band before proving the exec stopped.
 */
export const cancelWedgedExec = (
  exec: SupervisedExec,
  execId: string,
): Effect.Effect<void, ProviderError, Scope.Scope> =>
  Effect.gen(function* () {
    yield* signalSupervisor(exec);
    yield* awaitExecStopped(exec, execId, IN_BAND_JOIN);
  }).pipe(
    Effect.interruptible,
    Effect.timeout(IN_BAND_CANCEL_BUDGET),
    Effect.catchTag("TimeoutError", (cause) => Effect.fail(unavailable(exec, cause))),
  );

/**
 * TTY cancellation. The pty belongs to the payload, so there is no in-band frame: signal the
 * supervisor by nonce while the attach keeps draining, then prove the payload stopped. A start that
 * has not landed yet answers nothing, so keep asking until it does or the attach settles and no
 * start can be issued any more. One deadline covers all of it.
 */
export const cancelTtyExec = (
  exec: SupervisedExec,
  execId: string,
  attachFinished: Deferred.Deferred<void, ProviderError>,
): Effect.Effect<void, ProviderError, Scope.Scope> =>
  Effect.gen(function* () {
    const answered = yield* runProbe(
      {
        id: "exec-tty-cancel",
        policy: TTY_POLL,
        classify: { success: (settled) => (settled ? "green" : "yellow"), failure: () => "red" },
      },
      Effect.gen(function* () {
        const found = yield* signalSupervisor(exec);
        if (found) return true;
        return yield* Deferred.isDone(attachFinished);
      }),
    ).pipe(mapFailures((cause) => unavailable(exec, cause)));
    if (answered.outcome !== "green")
      return yield* Effect.fail(supervisionFailure(exec, "cleanup-unconfirmed", answered.lastError));
    yield* awaitExecStopped(exec, execId, TTY_POLL);
  }).pipe(
    Effect.timeout(EXEC_TTY_CANCEL_BUDGET),
    Effect.catchTag("TimeoutError", (cause) =>
      Effect.fail(supervisionFailure(exec, "cleanup-unconfirmed", cause)),
    ),
  );
