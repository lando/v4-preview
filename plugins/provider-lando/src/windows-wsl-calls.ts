import { ProviderUnavailableError } from "@lando/sdk/errors";
import { runProbeDetailed } from "@lando/sdk/probe";
import { Clock, Duration, Effect, Predicate, Result } from "effect";

/** WSL gave up on a call before the command inside the machine ran. */
export class WslUnresponsiveError extends ProviderUnavailableError {
  constructor(operation: string, cause?: unknown) {
    super({
      providerId: "lando",
      operation,
      message:
        "Windows Subsystem for Linux (WSL) stopped answering, so Lando could not reach its Podman machine.",
      remediation:
        "This is not a problem with your app. WSL can stop answering while Windows is very busy: wait for the load to drop, then run the same command again. If `wsl --list --verbose` hangs too, restart Windows.",
      ...(cause === undefined ? {} : { cause }),
    });
  }
}

/**
 * Under load `wsl.exe` can wait 30 seconds for the WSL service, give up, and exit with -1 before the
 * guest command runs. Podman reports that exit in its own error output. A direct call prints the
 * service's timeout code in UTF-16, which reads here as text with NUL characters in between.
 */
const PODMAN_WSL_CALL_DROPPED = /wsl\.exe.*exit status 0xffffffff/isu;
const WSL_SERVICE_TIMEOUT = "0x8007274c";
export const isDroppedWslCall = (cause: unknown): boolean => {
  if (!Predicate.isObject(cause)) return false;
  const { stderr, stdout } = cause;
  return (
    (typeof stderr === "string" && PODMAN_WSL_CALL_DROPPED.test(stderr)) ||
    (typeof stdout === "string" && stdout.replaceAll("\0", "").includes(WSL_SERVICE_TIMEOUT))
  );
};

/** How much time WSL may lose, over all queries of one command, before a dropped query is final. */
const WSL_WAIT_CAP_MS = Duration.toMillis("90 seconds");
/** Every try gets at least this long, so WSL's own answer after 30 seconds arrives first. */
const WSL_TRY_MIN_MS = Duration.toMillis("35 seconds");
/** A long-lived process gets the full wait again once WSL has behaved for this long. */
const WSL_WAIT_RESET_MS = Duration.toMillis("5 minutes");

/**
 * Runs read-only queries again when WSL drops them, until their shared wait is used up. The wait limits
 * only the retries: every query still runs once, because WSL may be answering again.
 */
export const makeWslQueryRetry = () => {
  let lostMs = 0;
  let lostUntil = Number.NEGATIVE_INFINITY;
  // Queries can wait side by side, so overlapping time counts once.
  const recordLost = Effect.fnUntraced(function* (from: number) {
    const now = yield* Clock.currentTimeMillis;
    lostMs += Math.max(0, now - Math.max(from, lostUntil));
    lostUntil = Math.max(now, lostUntil);
  });
  return Effect.fnUntraced(function* <A>(
    operation: string,
    query: Effect.Effect<A, ProviderUnavailableError>,
  ): Effect.fn.Return<A, ProviderUnavailableError> {
    const startedAt = yield* Clock.currentTimeMillis;
    if (startedAt - lostUntil > WSL_WAIT_RESET_MS) lostMs = 0;
    const attempt = Effect.gen(function* () {
      const attemptedAt = yield* Clock.currentTimeMillis;
      const result = yield* query.pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(Math.max(WSL_WAIT_CAP_MS - lostMs, WSL_TRY_MIN_MS)),
          orElse: () => Effect.fail(new WslUnresponsiveError(operation)),
        }),
        Effect.result,
      );
      const dropped = Result.isFailure(result) && result.failure instanceof WslUnresponsiveError;
      if (dropped) yield* recordLost(attemptedAt);
      return { result, retry: dropped && lostMs < WSL_WAIT_CAP_MS };
    });
    const { last } = yield* runProbeDetailed(
      {
        id: "provider-lando-wsl-query",
        policy: { maxAttempts: 10, delay: Duration.millis(250) },
        classify: ({ retry }) => (retry ? "red" : "green"),
      },
      attempt,
    );
    if (last === undefined) return yield* Effect.fail(new WslUnresponsiveError(operation));
    return yield* Effect.fromResult(last.value.result);
  });
};
