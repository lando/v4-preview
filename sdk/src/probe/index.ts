/**
 * `@lando/sdk/probe` — the pure retry/backoff/timeout probe primitive.
 *
 * A declarative {@link RetryPolicy} plus a pure runner ({@link runProbe} /
 * {@link toSchedule}) that the engine healthcheck runner, `UrlScanner`,
 * `DoctorService`, `Downloader`, and `lando setup` readiness paths all consume
 * to share one deterministic retry/backoff/timeout vocabulary and one
 * green/yellow/red verdict shape.
 *
 * This subpath is the same contracts-only tier as `@lando/sdk/secrets` and
 * `@lando/sdk/expressions`: it constructs no `LandoRuntime`, pulls no service
 * `Layer`, and depends only on Effect and the SDK's pure failure helpers.
 * It is **not** a `Context.Service`
 * service and **not** a pluggable abstraction.
 *
 * Its errors ({@link ProbeError}, {@link ProbeTimeoutError}) deliberately live
 * here rather than on the frozen `@lando/sdk/errors` barrel (mirroring
 * `@lando/sdk/expressions`), so adding this primitive widens no frozen error
 * union.
 *
 * The primitive performs no IO, no logging, and no redaction: a
 * {@link ProbeResult.lastError} that embeds a command, URL, or secret MUST be
 * passed through the canonical `RedactionService` by the **consuming surface**
 * before it reaches a lifecycle event, transcript, or `lando info`.
 */
import { Cause, Clock, Duration, Effect, Schedule, Schema } from "effect";
import { failureDefectCause, unscopedFailureReason, withDeadline } from "../command-result/failure.ts";

/**
 * Declarative retry/backoff/timeout policy. All fields are optional with the
 * documented defaults, so an empty policy means "one attempt, no retry".
 */
export const RetryPolicy = Schema.Struct({
  /** Total attempts including the first; default 1 (no retry). */
  maxAttempts: Schema.optionalKey(Schema.Int),
  /** Base delay between attempts; default 0. */
  delay: Schema.optionalKey(Schema.DurationFromMillis),
  /** Backoff curve applied to {@link delay}; default `"fixed"`. */
  backoff: Schema.optionalKey(Schema.Literals(["fixed", "exponential"])),
  /** Exponential multiplier applied per attempt; default 2. */
  factor: Schema.optionalKey(Schema.Number),
  /**
   * Cap on a single policy inter-attempt delay; default unbounded. Does not
   * cap a {@link ProbeSpec.requestedDelay}, which may exceed it.
   */
  maxDelay: Schema.optionalKey(Schema.DurationFromMillis),
  /** Full jitter applied to each delay; default false. */
  jitter: Schema.optionalKey(Schema.Boolean),
  /** Overall deadline across all attempts; default unbounded. */
  timeout: Schema.optionalKey(Schema.DurationFromMillis),
});

/** Decoded {@link RetryPolicy}. */
export type RetryPolicy = Schema.Schema.Type<typeof RetryPolicy>;

/** Green/yellow/red verdict for a single probe attempt or overall run. */
export const ProbeOutcome = Schema.Literals(["green", "yellow", "red"]);

/** Decoded {@link ProbeOutcome}. */
export type ProbeOutcome = Schema.Schema.Type<typeof ProbeOutcome>;

/**
 * Maps an attempt's success value or failure to a verdict. Returns one of
 * `green` / `yellow` / `red`. `green` stops the run; `yellow` and `red` retry
 * per policy, but `yellow` is surfaced distinctly in the result.
 *
 * The success branch receives the attempt's resolved value; the failure branch
 * receives the attempt's error. Default classification (when no `classify` is
 * supplied): success ⇒ `green`, failure ⇒ `red`.
 */
export interface ClassifyFn {
  readonly success: (value: unknown) => ProbeOutcome;
  readonly failure: (error: unknown) => ProbeOutcome;
}

/**
 * Schema for {@link ProbeSpec}. The `classify`, `requestedDelay`, and
 * `beforeRetry` callbacks are intentionally not part of the decoded wire form
 * (functions are not serializable), so the schema validates `id` and `policy`
 * only; a decoded value omits all three callbacks.
 */
export const ProbeSpec = Schema.Struct({
  id: Schema.String,
  policy: RetryPolicy,
});

/**
 * One completed attempt, handed to {@link ProbeSpec.requestedDelay} and
 * {@link ProbeSpec.beforeRetry}. Exactly one of `value` / `error` is present,
 * mirroring how the attempt settled.
 */
export type ProbeAttempt =
  | { readonly outcome: ProbeOutcome; readonly value: unknown; readonly error?: undefined }
  | { readonly outcome: ProbeOutcome; readonly value?: undefined; readonly error: unknown };

/**
 * Retry timing handed to {@link ProbeSpec.beforeRetry} immediately before
 * sleeping for the next attempt.
 */
export interface ProbeRetryInfo {
  /** 1-based index of the attempt that just settled (1 = before the 2nd attempt). */
  readonly attempt: number;
  /** 1-based index of the next attempt about to run (`attempt + 1`). */
  readonly nextAttempt: number;
  /** Maximum attempts permitted by the policy. */
  readonly maxAttempts: number;
  /** Actual wait before the next attempt, in milliseconds. */
  readonly delayMs: number;
  /** Policy-computed delay before applying `requestedDelay`, in milliseconds. */
  readonly policyDelayMs: number;
  /** Validated positive `requestedDelay` in milliseconds, when supplied. */
  readonly requestedDelayMs?: number | undefined;
}

/**
 * A probe specification: an id for events/transcripts, the retry policy, and
 * optional verdict classifier, requested-delay, and pre-sleep retry hooks.
 * None of the callbacks are part of the decoded wire form.
 */
export interface ProbeSpec extends Schema.Schema.Type<typeof ProbeSpec> {
  /** Optional verdict classifier; defaults to success ⇒ green, failure ⇒ red. */
  readonly classify?: ClassifyFn | undefined;
  /**
   * Optional minimum wait before the next attempt, requested by the attempt
   * itself (for example a server's `Retry-After` hint carried on its failure).
   * The actual wait is the larger of this and the policy delay, so the policy
   * stays a floor: a requested delay of zero never tightens the loop below
   * the policy. A requested delay that cannot fit before the policy deadline
   * ends the run immediately instead of sleeping toward a deadline the next
   * attempt could not start before. Non-finite and non-positive values are
   * ignored. {@link toSchedule} cannot honor this (a schedule never sees the
   * attempt), so it applies the policy delay only.
   */
  readonly requestedDelay?: ((attempt: ProbeAttempt) => Duration.Duration | undefined) | undefined;
  /**
   * Optional effect invoked right before sleeping for the next attempt. Runs
   * only when another attempt will actually start (after checking `maxAttempts`
   * and any policy `timeout` deadline). Ignored by {@link toSchedule}.
   */
  readonly beforeRetry?: ((attempt: ProbeAttempt, info: ProbeRetryInfo) => Effect.Effect<void>) | undefined;
}

/** The terminal result of a {@link runProbe} run. Never thrown; always resolved. */
export const ProbeResult = Schema.Struct({
  /** Final verdict. */
  outcome: ProbeOutcome,
  /** Number of attempts performed. */
  attempts: Schema.Int,
  /** Wall-clock-equivalent elapsed time across the run, in milliseconds. */
  elapsedMs: Schema.Number,
  /**
   * The last attempt error, returned verbatim for the consuming surface to
   * redact. Absent when the run ended green or no attempt failed.
   */
  lastError: Schema.optionalKey(Schema.Unknown),
});

/** Decoded {@link ProbeResult}. */
export type ProbeResult = Schema.Schema.Type<typeof ProbeResult>;

/**
 * Deadline-expiry detail carried by {@link ProbeError}. Deliberately exported
 * from this subpath, not the frozen `@lando/sdk/errors` barrel.
 */
export class ProbeTimeoutError extends Schema.TaggedError<ProbeTimeoutError>()("ProbeTimeoutError", {
  /** Probe id the deadline applied to. */
  probeId: Schema.String,
  /** The configured overall deadline, in milliseconds. */
  timeoutMs: Schema.Number,
  /** Attempts completed before the deadline expired. */
  attempts: Schema.Int,
}) {}

/**
 * The probe primitive's tagged error. {@link runProbe} resolves with a
 * {@link ProbeResult} for exhausted attempts and elapsed timeouts rather than
 * failing, so this error is reserved for genuinely exceptional conditions (an
 * invalid policy). It deliberately does NOT ride the frozen
 * `@lando/sdk/errors` barrel.
 */
export class ProbeError extends Schema.TaggedError<ProbeError>()("ProbeError", {
  /** Probe id this error applies to. */
  probeId: Schema.String,
  /** Human-readable message. */
  message: Schema.String,
  /** Optional deadline-expiry sub-shape. */
  timeout: Schema.optionalKey(ProbeTimeoutError),
  /** Underlying cause, if any. */
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

const DEFAULT_FACTOR = 2;

const policyMaxAttempts = (policy: RetryPolicy): number => {
  const value = policy.maxAttempts ?? 1;
  return value < 1 ? 1 : value;
};

const baseDelayMillis = (policy: RetryPolicy): number =>
  policy.delay === undefined ? 0 : Duration.toMillis(policy.delay);

const maxDelayMillis = (policy: RetryPolicy): number | undefined =>
  policy.maxDelay === undefined ? undefined : Duration.toMillis(policy.maxDelay);

const jitterRatioForRetryIndex = (retryIndex: number): number =>
  (Math.imul(retryIndex + 1, 2_654_435_761) >>> 0) / 0xffff_ffff;

/**
 * The inter-attempt delay (in milliseconds) before the attempt at the given
 * 0-based retry index (0 = delay before the 2nd attempt). Applies the backoff
 * curve, the `maxDelay` cap, and full jitter.
 */
const delayForRetryIndex = (policy: RetryPolicy, retryIndex: number): number => {
  const base = baseDelayMillis(policy);
  if (base <= 0) return 0;

  const factor = policy.factor ?? DEFAULT_FACTOR;
  const curve = policy.backoff ?? "fixed";
  const raw = curve === "exponential" ? base * factor ** retryIndex : base;

  const cap = maxDelayMillis(policy);
  const capped = cap === undefined ? raw : Math.min(raw, cap);

  if (policy.jitter === true) {
    // Deterministic full jitter in [0, capped], keyed by retry index so
    // TestClock assertions can prove exact elapsed time without wall-clock or
    // ambient random state.
    return Math.floor(jitterRatioForRetryIndex(retryIndex) * capped);
  }
  return capped;
};

/**
 * Build an effect {@link Schedule} from a {@link RetryPolicy}: it recurs up to
 * `maxAttempts - 1` times with the policy's backoff/jitter/cap applied to the
 * base delay. Pure and deterministic under Effect's `TestClock`.
 */
export const toSchedule = (policy: RetryPolicy): Schedule.Schedule<number> => {
  // recurs(n) permits n recurrences after the first run; its output is the
  // 0-based recurrence count, which is exactly the retry index the curve wants.
  const maxRetries = policyMaxAttempts(policy) - 1;
  return Schedule.addDelay(Schedule.recurs(maxRetries), ({ output }) =>
    Effect.succeed(Duration.millis(delayForRetryIndex(policy, output))),
  );
};

/**
 * Run `attempt` to a green/yellow/red verdict under `spec.policy`.
 *
 * - Stops at the first `green`.
 * - Retries on `red` / `yellow` per policy; `yellow` is surfaced distinctly.
 * - Resolves with a {@link ProbeResult} (`outcome`, `attempts`, `elapsedMs`,
 *   optional `lastError`). Exhausting `maxAttempts` or hitting the overall
 *   `timeout` resolves with the last non-green result — it does NOT fail the
 *   Effect.
 * - Performs no IO, logging, or redaction; `lastError` is returned verbatim.
 * - Deterministic under Effect's `TestClock`: every delay and the overall
 *   deadline are driven through `Clock`/`Schedule`, never `Date.now()` or
 *   `setTimeout`.
 */
export const runProbe = Effect.fn("Probe.run")(function* <A, E, R, R2 = never>(
  spec: Omit<ProbeSpec, "beforeRetry"> & {
    readonly beforeRetry?:
      | ((attempt: ProbeAttempt, info: ProbeRetryInfo) => Effect.Effect<void, never, R2>)
      | undefined;
  },
  attempt: Effect.Effect<A, E, R>,
): Effect.fn.Return<ProbeResult, ProbeError, R | R2> {
  const classified = attempt.pipe(
    Effect.map(
      (value): ClassifiedAttempt<A> => ({
        _tag: "Value",
        value,
        outcome: spec.classify?.success(value) ?? "green",
      }),
    ),
    Effect.catchCause((cause) => {
      const reason = unscopedFailureReason(cause);
      if (reason !== undefined) {
        if (Cause.isFailReason(reason))
          return Effect.succeed<ClassifiedAttempt<A>>({
            _tag: "Error",
            error: reason.error,
            outcome: spec.classify?.failure(reason.error) ?? "red",
          });
        if (Cause.isDieReason(reason))
          return Effect.fail(
            new ProbeError({
              probeId: spec.id,
              message: `Probe "${spec.id}" attempt failed with a non-error cause`,
              cause,
            }),
          );
      }
      return Effect.failCause(failureDefectCause(cause));
    }),
  );
  const { requestedDelay, beforeRetry } = spec;
  const toAttempt = (completed: ClassifiedAttempt<A>): ProbeAttempt =>
    completed._tag === "Value"
      ? { outcome: completed.outcome, value: completed.value }
      : { outcome: completed.outcome, error: completed.error };
  return (yield* driveProbe(
    {
      id: spec.id,
      policy: spec.policy,
      requestedDelay:
        requestedDelay === undefined ? undefined : (completed) => requestedDelay(toAttempt(completed)),
      beforeRetry:
        beforeRetry === undefined ? undefined : (completed, info) => beforeRetry(toAttempt(completed), info),
    },
    classified,
  )).result;
});

type ClassifiedAttempt<A> =
  | { readonly _tag: "Value"; readonly value: A; readonly outcome: ProbeOutcome }
  | { readonly _tag: "Error"; readonly error: unknown; readonly outcome: ProbeOutcome };

/** Classify completed values, keep the final value as evidence, and propagate exceptional causes. */
export const runProbeDetailed = Effect.fn("Probe.runDetailed")(function* <A, E, R, R2 = never>(
  spec: Omit<ProbeSpec, "classify" | "requestedDelay" | "beforeRetry"> & {
    readonly classify?: (value: A) => ProbeOutcome;
    /**
     * As {@link ProbeSpec.requestedDelay}, but only the value branch ever
     * occurs here: failures propagate instead of classifying.
     */
    readonly requestedDelay?:
      | ((attempt: {
          readonly outcome: ProbeOutcome;
          readonly value: A;
          readonly error?: undefined;
        }) => Duration.Duration | undefined)
      | undefined;
    /**
     * As {@link ProbeSpec.beforeRetry}, narrowed to the value branch because
     * failures propagate instead of classifying.
     */
    readonly beforeRetry?:
      | ((
          attempt: {
            readonly outcome: ProbeOutcome;
            readonly value: A;
            readonly error?: undefined;
          },
          info: ProbeRetryInfo,
        ) => Effect.Effect<void, never, R2>)
      | undefined;
  },
  attempt: Effect.Effect<A, E, R>,
) {
  const { requestedDelay, beforeRetry } = spec;
  return yield* driveProbe(
    {
      id: spec.id,
      policy: spec.policy,
      requestedDelay:
        requestedDelay === undefined
          ? undefined
          : (completed) =>
              completed._tag === "Value"
                ? requestedDelay({ outcome: completed.outcome, value: completed.value })
                : undefined,
      beforeRetry:
        beforeRetry === undefined
          ? undefined
          : (completed, info) =>
              completed._tag === "Value"
                ? beforeRetry({ outcome: completed.outcome, value: completed.value }, info)
                : Effect.void,
    },
    attempt.pipe(
      Effect.map(
        (value): ClassifiedAttempt<A> => ({
          _tag: "Value",
          value,
          outcome: spec.classify?.(value) ?? "green",
        }),
      ),
    ),
  );
});

const driveProbe = Effect.fnUntraced(function* <A, E, R, R2 = never>(
  spec: Omit<ProbeSpec, "classify" | "requestedDelay" | "beforeRetry"> & {
    readonly requestedDelay?: ((attempt: ClassifiedAttempt<A>) => Duration.Duration | undefined) | undefined;
    readonly beforeRetry?:
      | ((attempt: ClassifiedAttempt<A>, info: ProbeRetryInfo) => Effect.Effect<void, never, R2>)
      | undefined;
  },
  attempt: Effect.Effect<ClassifiedAttempt<A>, E, R>,
): Effect.fn.Return<
  {
    readonly result: ProbeResult;
    readonly last?: { readonly value: A; readonly outcome: ProbeOutcome };
  },
  E,
  R | R2
> {
  const maxAttempts = policyMaxAttempts(spec.policy);
  const timeoutMs = spec.policy.timeout === undefined ? undefined : Duration.toMillis(spec.policy.timeout);

  const start = yield* Clock.currentTimeMillis;
  const deadline = timeoutMs === undefined ? undefined : start + timeoutMs;

  let attempts = 0;
  let last: ClassifiedAttempt<A> | undefined;

  while (attempts < maxAttempts) {
    if (deadline !== undefined && attempts > 0) {
      const now = yield* Clock.currentTimeMillis;
      if (now >= deadline) break;
    }

    attempts += 1;
    const completed =
      deadline === undefined
        ? { _tag: "Completed" as const, value: yield* attempt }
        : yield* withDeadline(attempt, Duration.millis(deadline - (yield* Clock.currentTimeMillis)));

    if (completed._tag === "TimedOut") {
      last = {
        _tag: "Error",
        outcome: "red",
        error: new ProbeTimeoutError({ probeId: spec.id, timeoutMs: timeoutMs ?? 0, attempts }),
      };
      break;
    }
    last = completed.value;
    if (last.outcome === "green") break;

    // No more attempts available: stop without an extra delay.
    if (attempts >= maxAttempts) break;

    const requested = spec.requestedDelay?.(last);
    const requestedMs = requested === undefined ? 0 : Duration.toMillis(requested);
    const validRequestedMs = Number.isFinite(requestedMs) && requestedMs > 0 ? requestedMs : 0;
    const policyWait = delayForRetryIndex(spec.policy, attempts - 1);
    const wait = Math.max(policyWait, validRequestedMs);
    const retryInfo = (): ProbeRetryInfo => ({
      attempt: attempts,
      nextAttempt: attempts + 1,
      maxAttempts,
      delayMs: wait,
      policyDelayMs: policyWait,
      ...(validRequestedMs > 0 ? { requestedDelayMs: validRequestedMs } : {}),
    });
    if (deadline !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      const remaining = deadline - now;
      if (remaining <= 0) break;
      // A requested minimum wait that cannot fit before the deadline means
      // the next attempt could not start in budget; stop now rather than
      // sleeping toward the deadline for nothing.
      if (validRequestedMs >= remaining) break;
      // Announce a retry only when the wait leaves room for the next attempt to start.
      if (wait < remaining && spec.beforeRetry !== undefined) yield* spec.beforeRetry(last, retryInfo());
      if (wait > 0) yield* Effect.sleep(Duration.millis(Math.min(wait, remaining)));
      // After sleeping toward the deadline, the next loop guard re-checks it.
    } else {
      if (spec.beforeRetry !== undefined) yield* spec.beforeRetry(last, retryInfo());
      if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
    }
  }

  const end = yield* Clock.currentTimeMillis;

  return {
    result: {
      outcome: last?.outcome ?? "red",
      attempts,
      elapsedMs: end - start,
      ...(last?._tag === "Error" && last.outcome !== "green" ? { lastError: last.error } : {}),
    },
    ...(last?._tag === "Value" ? { last: { value: last.value, outcome: last.outcome } } : {}),
  };
});
