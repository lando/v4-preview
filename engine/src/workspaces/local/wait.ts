import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { WorkspaceAdmissionError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { WorkspaceReceipt } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { type Cause, Clock, Context, DateTime, Duration, Effect, Exit, Option, Schema } from "effect";
import { hasTypedReceipt } from "../owner-failure.ts";

const WAIT_INITIAL_DELAY_MS = 250;
const WAIT_MAX_DELAY_MS = 2_000;

/**
 * Injectable wait sleeper so tests can advance virtual time deterministically without racing
 * wall-clock async I/O against internal probe timeouts.
 */
export const WaitSleep = Context.Reference<(delayMs: number) => Effect.Effect<void>>(
  "@lando/engine/workspaces/WaitSleep",
  { defaultValue: () => (delayMs) => Effect.sleep(Duration.millis(delayMs)) },
);

export type WaitableAdmissionReason = "over-budget" | "host-pressure" | "quota";

const WAITABLE_ADMISSION_REASONS: ReadonlySet<string> = new Set<WaitableAdmissionReason>([
  "over-budget",
  "host-pressure",
  "quota",
]);

export const isWaitableAdmissionReason = (reason: string): reason is WaitableAdmissionReason =>
  WAITABLE_ADMISSION_REASONS.has(reason);

export type WaitPollResult =
  | { readonly ready: true }
  | {
      readonly ready: false;
      readonly reason?: WaitableAdmissionReason;
      readonly nextExpiryMs?: number;
    };

type WaitableRefusal = {
  readonly reason: WaitableAdmissionReason;
  readonly receipt?: WorkspaceReceipt;
};

const extractWaitableRefusal = <E>(cause: Cause.Cause<E>): WaitableRefusal | undefined => {
  const { error, workspaceReceipt } = failureOutcomeFromCause(cause);
  if (!(error instanceof WorkspaceAdmissionError) || !isWaitableAdmissionReason(error.reason))
    return undefined;
  const typed = hasTypedReceipt(error) ? error.context.receipt : undefined;
  const receipt = workspaceReceipt ?? (Schema.is(WorkspaceReceipt)(typed) ? typed : undefined);
  // Never retry an unanswered or unfinished mutation.
  if (receipt !== undefined && receipt.delivery !== "settled" && receipt.delivery !== "undelivered")
    return undefined;
  return { reason: error.reason, ...(receipt === undefined ? {} : { receipt }) };
};

const waitExpiredError = (last: WaitableRefusal): WorkspaceAdmissionError => {
  const detail =
    last.reason === "host-pressure"
      ? "insufficient available host memory"
      : last.reason === "quota"
        ? "offer workspace quota reached"
        : "workspace claims exceed the host budget";
  const remediation =
    last.reason === "host-pressure"
      ? "Free host memory or stop an idle workspace with `lando workspace:stop <name>` (`lando workspace:list` shows them), then try again."
      : "Stop an idle workspace with `lando workspace:stop <name>` (`lando workspace:list` shows them) or raise the budget with `lando workspace:budget`, then try again.";
  return new WorkspaceAdmissionError({
    reason: "wait-expired",
    message: `The workspace did not fit before the wait expired (${detail}).`,
    remediation,
    ...(last.receipt === undefined ? {} : { context: { receipt: last.receipt } }),
  });
};

const formatWaitSeconds = (ms: number): string => `${Math.max(1, Math.ceil(ms / 1000))}s`;

const waitContextText = (
  reason: WorkspaceAdmissionError["reason"],
  now: number,
  nextExpiryMs?: number,
): string => {
  const cause =
    reason === "host-pressure"
      ? "host-pressure: not enough available memory"
      : reason === "quota"
        ? "quota: offer workspace limit reached"
        : "over-budget: workspace claims at budget";
  if (nextExpiryMs !== undefined && nextExpiryMs > now) {
    return `${cause}; next workspace expires in ${formatWaitSeconds(nextExpiryMs - now)}`;
  }
  return reason === "host-pressure"
    ? `${cause}; free memory or stop an idle workspace in another terminal`
    : `${cause}; stop an idle workspace with \`lando workspace:stop <name>\` to free capacity`;
};

const publishWaitInfo = Effect.fnUntraced(function* (body: string) {
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isNone(events)) return;
  yield* events.value
    .publish(
      MessageInfoEvent.make({
        body,
        timestamp: DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
      }),
    )
    .pipe(Effect.ignore);
});

/**
 * Retries a workspace mutation in the foreground up to `waitMs` when refused for capacity or headroom.
 * Holds no lock between attempts, polls read-only between dispatches to avoid ledger bloat, aligns
 * sleep with the soonest known workspace expiry when earlier than the backoff interval, submits a
 * new request only when capacity may fit, and never retries an unanswered mutation or interrupts an
 * admitted start.
 */
export const withCapacityWait = Effect.fnUntraced(function* <A, E, R, R2, R3 = never>(options: {
  readonly waitMs?: number;
  readonly attempt: Effect.Effect<A, E, R>;
  readonly pollReady: Effect.Effect<WaitPollResult, never, R2>;
  readonly readNextExpiry?: Effect.Effect<number | undefined, never, R3>;
}): Effect.fn.Return<A, E | WorkspaceAdmissionError, R | R2 | R3> {
  const { waitMs, attempt, pollReady, readNextExpiry } = options;
  if (waitMs === undefined || waitMs <= 0) return yield* attempt;

  const sleep = yield* WaitSleep;
  const deadline = (yield* Clock.currentTimeMillis) + waitMs;
  const first = yield* Effect.exit(attempt);
  if (Exit.isSuccess(first)) return first.value;
  let last = extractWaitableRefusal(first.cause);
  if (last === undefined) return yield* Effect.failCause(first.cause);

  let nextExpiryMs = readNextExpiry === undefined ? undefined : yield* readNextExpiry;
  const startNow = yield* Clock.currentTimeMillis;
  let announcedReason = last.reason;
  yield* publishWaitInfo(
    `Waiting up to ${formatWaitSeconds(waitMs)} for workspace capacity (${waitContextText(last.reason, startNow, nextExpiryMs)})...`,
  );

  let delayMs = WAIT_INITIAL_DELAY_MS;
  while (true) {
    const now = yield* Clock.currentTimeMillis;
    const remaining = deadline - now;
    if (remaining <= 0) return yield* waitExpiredError(last);
    const bounded = Math.min(delayMs, remaining);
    const untilExpiry =
      nextExpiryMs !== undefined && nextExpiryMs > now ? Math.max(1, nextExpiryMs - now) : undefined;
    const sleepMs = untilExpiry !== undefined && untilExpiry < bounded ? untilExpiry : bounded;
    yield* sleep(sleepMs);
    delayMs = Math.min(delayMs * 2, WAIT_MAX_DELAY_MS);

    const status = yield* pollReady;
    if (!status.ready) {
      nextExpiryMs = status.nextExpiryMs;
      if (status.reason !== undefined && status.reason !== announcedReason) {
        announcedReason = status.reason;
        const pollNow = yield* Clock.currentTimeMillis;
        yield* publishWaitInfo(
          `Still waiting for workspace capacity (${waitContextText(status.reason, pollNow, nextExpiryMs)})...`,
        );
      }
      continue;
    }

    const next = yield* Effect.exit(attempt);
    if (Exit.isSuccess(next)) return next.value;
    const refusal = extractWaitableRefusal(next.cause);
    if (refusal === undefined) return yield* Effect.failCause(next.cause);
    last = refusal;
    nextExpiryMs = readNextExpiry === undefined ? undefined : yield* readNextExpiry;
    if (last.reason !== announcedReason) {
      announcedReason = last.reason;
      const retryNow = yield* Clock.currentTimeMillis;
      yield* publishWaitInfo(
        `Still waiting for workspace capacity (${waitContextText(last.reason, retryNow, nextExpiryMs)})...`,
      );
    }
  }
});
