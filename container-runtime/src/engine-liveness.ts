import { raceJoined, withDeadline } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { runProbeDetailed } from "@lando/sdk/probe";
import { Clock, Context, Deferred, Duration, Effect, Ref } from "effect";
import type { EngineHttpRequest, EngineHttpResponse, ProviderErrorContext } from "./engine-api.ts";
import { redactDetails, redactorFor } from "./redact.ts";

const QUIET_BEFORE_PING = Duration.seconds(30);
const PING_LIMIT = Duration.seconds(10);
const PING_ATTEMPTS = 3;
const SILENCE_SECONDS =
  Duration.toSeconds(QUIET_BEFORE_PING) + PING_ATTEMPTS * Duration.toSeconds(PING_LIMIT);

const LIVENESS_OPERATION = "engine-liveness";

/** Needs no API version and no engine lock, so a busy engine still answers it. */
export const ENGINE_PING_REQUEST = { method: "GET", path: "/_ping" } as const;

interface EngineLivenessOptions {
  readonly engine: "Docker" | "Podman";
  /**
   * Identifies the engine: a command builds several clients for one, and they share what is known of it,
   * as do a Docker and a Podman client on one socket.
   */
  readonly endpoint: string;
  /** One ping on its own connection, aborted when the signal fires. */
  readonly ping: (signal: AbortSignal) => Promise<Pick<EngineHttpResponse, "status">>;
}

export interface EngineLiveness extends EngineLivenessOptions {
  /** When the engine was last found silent. Cleared by any answer. */
  readonly silentAt: Ref.Ref<number | undefined>;
}

const silences = new Map<string, EngineLiveness["silentAt"]>();

export const makeEngineLiveness = (options: EngineLivenessOptions): EngineLiveness => {
  const key = options.endpoint.replace(/^unix:(?:\/\/)?(?=\/)/u, "");
  const silentAt = silences.get(key) ?? Ref.makeUnsafe<number | undefined>(undefined);
  silences.set(key, silentAt);
  return { ...options, silentAt };
};

const ACTIONS: ReadonlyArray<readonly [method: string, path: RegExp, action: string]> = [
  ["GET", /^containers\/json$/u, "listing containers"],
  ["POST", /^containers\/create$/u, "creating a container"],
  ["GET", /^containers\/[^/]+\/json$/u, "reading a container's state"],
  ["POST", /^containers\/[^/]+\/start$/u, "starting a container"],
  ["POST", /^containers\/[^/]+\/stop$/u, "stopping a container"],
  ["POST", /^containers\/[^/]+\/restart$/u, "restarting a container"],
  ["POST", /^containers\/[^/]+\/wait$/u, "waiting for a container to exit"],
  ["GET", /^containers\/[^/]+\/logs$/u, "reading container logs"],
  ["GET", /^containers\/[^/]+\/archive$/u, "copying files from a container"],
  ["PUT", /^containers\/[^/]+\/archive$/u, "copying files into a container"],
  ["DELETE", /^containers\/[^/]+$/u, "removing a container"],
  ["POST", /^(?:containers\/[^/]+\/exec|exec\/[^/]+\/start)$/u, "running a command in a container"],
  ["GET", /^exec\/[^/]+\/json$/u, "waiting for a command in a container"],
  ["GET", /^images\/json$/u, "listing images"],
  ["GET", /^images\/.+\/json$/u, "reading an image"],
  ["POST", /^images\/(?:create|pull)$/u, "pulling an image"],
  ["DELETE", /^images\/.+$/u, "removing an image"],
  ["POST", /^build$/u, "building an image"],
  ["GET", /^volumes(?:\/json)?$/u, "listing volumes"],
  ["GET", /^volumes\/.+$/u, "reading a volume"],
  ["POST", /^volumes\/create$/u, "creating a volume"],
  ["POST", /^volumes\/prune$/u, "removing unused volumes"],
  ["DELETE", /^volumes\/.+$/u, "removing a volume"],
  ["GET", /^networks$/u, "listing networks"],
  ["GET", /^networks\/.+$/u, "reading a network"],
  ["POST", /^networks\/create$/u, "creating a network"],
  ["POST", /^networks\/[^/]+\/connect$/u, "connecting a container to a network"],
  ["POST", /^networks\/[^/]+\/disconnect$/u, "disconnecting a container from a network"],
  ["DELETE", /^networks\/.+$/u, "removing a network"],
  ["GET", /^(?:info|_ping)$/u, "checking the engine"],
];

const requestPath = (path: string): string => path.replace(/\?.*$/su, "").replace(/^\/(?:libpod\/)?/u, "");

const describeRequest = ({ method, path }: EngineHttpRequest): string => {
  const target = requestPath(path);
  return (
    ACTIONS.find(([verb, pattern]) => verb === method && pattern.test(target))?.[2] ??
    "handling a request from Lando"
  );
};

const changesState = ({ method, path }: EngineHttpRequest): boolean =>
  method !== "GET" && !requestPath(path).endsWith("/wait");

const engineSilent = (
  engine: EngineLiveness["engine"],
  ctx: ProviderErrorContext,
  request: EngineHttpRequest,
  message = `${engine} stopped answering: no reply for ${SILENCE_SECONDS} seconds while ${describeRequest(request)}.${
    changesState(request) ? " The change may still have happened." : ""
  }`,
) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: LIVENESS_OPERATION,
    message,
    details: redactDetails({ method: request.method, path: request.path }, redactorFor(ctx)),
    remediation:
      ctx.silentRemediation ??
      `Check that ${engine} is running, and restart it if it is stuck. Then run \`lando doctor\` and try again.`,
  });

export const isEngineSilent = (error: unknown): boolean =>
  error instanceof ProviderUnavailableError && error.operation === LIVENESS_OPERATION;

/**
 * How long a diagnosis gives an engine to answer one ping. It has no minute to spend on a silent engine,
 * so while this is set, a request to an engine already found silent fails at once.
 */
export const EngineDiagnosisLimit = Context.Reference<Duration.Duration | undefined>(
  "@lando/container-runtime/EngineDiagnosisLimit",
  { defaultValue: () => undefined },
);

/** Takes the first request's ping instead of sending that request. */
const PingHandover = Context.Reference<
  Deferred.Deferred<Effect.Effect<ProviderUnavailableError | undefined>> | undefined
>("@lando/container-runtime/PingHandover", { defaultValue: () => undefined });

/**
 * Ping the engine that `contact` would reach, once, and return the failure if no answer comes within
 * `EngineDiagnosisLimit`. `contact` only leads to the engine: it is stopped at its first request, and
 * finding nothing to ping, like a refused or closed ping, is not silence.
 */
export const findSilentEngine = Effect.fnUntraced(function* <A, E, R>(contact: Effect.Effect<A, E, R>) {
  const limit = yield* EngineDiagnosisLimit;
  if (limit === undefined) return undefined;
  const handover = yield* Deferred.make<Effect.Effect<ProviderUnavailableError | undefined>>();
  const reached = yield* withDeadline(
    raceJoined(
      contact.pipe(Effect.provideService(PingHandover, handover), Effect.exit, Effect.as(undefined)),
      Deferred.await(handover),
    ),
    Duration.times(limit, 0.5),
  );
  return reached._tag === "Completed" && reached.value !== undefined ? yield* reached.value : undefined;
});

/**
 * Wait for `attempt` as long as the engine is alive. An attempt still unanswered after 30 seconds
 * pings the engine, and only three missed pings in a row end it, so slow work never fails and a hung
 * engine is reported after about a minute. Misses are counted rather than elapsed time, so a host
 * waking from sleep gets fresh pings first. A command's next requests to an engine just found silent
 * ping at once and end on one more miss, so their waits do not add up to a minute each.
 */
export const whileEngineAnswers = <A, E>(
  attempt: Effect.Effect<A, E>,
  liveness: EngineLiveness,
  ctx: ProviderErrorContext,
  request: EngineHttpRequest,
): Effect.Effect<A, E | ProviderUnavailableError> => {
  // Only silence is a miss. A refused or closed connection is an engine that is restarting or gone, and
  // the request's own connection reports that. A gateway error waits out the limit, so three misses
  // always span the reported time.
  const answered = Effect.tryPromise(liveness.ping).pipe(
    Effect.flatMap(({ status }) => (status < 500 ? Effect.void : Effect.never)),
    Effect.catch(() => Effect.void),
    (ping) => withDeadline(ping, PING_LIMIT),
  );
  const pinged = (maxAttempts: number) =>
    runProbeDetailed(
      {
        id: "engine-ping",
        policy: { maxAttempts },
        classify: ({ _tag }) => (_tag === "Completed" ? "green" : "red"),
      },
      answered,
    );
  const recentlySilent = Effect.gen(function* () {
    const silentAt = yield* Ref.get(liveness.silentAt);
    const age = silentAt === undefined ? undefined : (yield* Clock.currentTimeMillis) - silentAt;
    return age !== undefined && age >= 0 && age < SILENCE_SECONDS * 1000;
  });
  const checked = Effect.gen(function* () {
    const stillSilent = yield* recentlySilent;
    if (!stillSilent) yield* Effect.sleep(QUIET_BEFORE_PING);
    const { result } = yield* pinged(stillSilent ? 1 : PING_ATTEMPTS);
    const silent = result.outcome !== "green";
    yield* Ref.set(liveness.silentAt, silent ? yield* Clock.currentTimeMillis : undefined);
    return silent;
  });
  const silence = runProbeDetailed(
    {
      id: LIVENESS_OPERATION,
      policy: { maxAttempts: Number.MAX_SAFE_INTEGER },
      classify: (silent) => (silent ? "green" : "yellow"),
    },
    checked,
  ).pipe(Effect.andThen(Effect.suspend(() => Effect.fail(engineSilent(liveness.engine, ctx, request)))));
  // Both sides stay cancellable in an uninterruptible caller such as a finalizer, or neither could end.
  const guarded = raceJoined(
    Effect.interruptible(attempt.pipe(Effect.tap(() => Ref.set(liveness.silentAt, undefined)))),
    Effect.interruptible(silence),
  );
  return Effect.gen(function* () {
    const limit = yield* EngineDiagnosisLimit;
    if (limit === undefined) return yield* guarded;
    const silent = engineSilent(
      liveness.engine,
      ctx,
      request,
      `${liveness.engine} did not answer within ${Duration.toSeconds(limit)} seconds.`,
    );
    const handover = yield* PingHandover;
    if (handover !== undefined) {
      const ping = withDeadline(Effect.ignore(Effect.tryPromise(liveness.ping)), limit).pipe(
        Effect.flatMap(({ _tag }) =>
          _tag === "Completed"
            ? Effect.undefined
            : Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) => Ref.set(liveness.silentAt, now)),
                Effect.as(silent),
              ),
        ),
      );
      yield* Deferred.succeed(handover, ping);
      return yield* Effect.never;
    }
    return yield* (yield* recentlySilent) ? Effect.fail(silent) : guarded;
  });
};
