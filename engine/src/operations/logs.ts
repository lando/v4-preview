import type { LogsAppOptions, LogsAppError as SdkLogsAppError } from "@lando/sdk/app";
import { raceJoined } from "@lando/sdk/command-result";
import {
  CapabilityError,
  type ComposeKeyRejectedError,
  type LandofileLoadExpressionError,
  ToolingExecError,
} from "@lando/sdk/errors";
import {
  type AppPlanBase,
  LogSourceId,
  RESERVED_LOG_SOURCE_ID,
  type ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  type AppPlanner,
  CommandStop,
  type LandofileService,
  type LogChunk,
  type LogOptions,
  type ProviderError,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StreamFrameSink,
} from "@lando/sdk/services";
import { Clock, DateTime, Effect, Option, Schema, Stream } from "effect";
import { type ResolvedAppTarget, planExistingApp } from "../landofile/app-resolution.ts";
import { observedAppPlan, requireOwningEngine } from "../providers/app-placement.ts";
import { SCRATCH_EXTENSION_KEY } from "../scratch-app/identity.ts";
import { resolveAppliedLogsTarget } from "./applied-state-target.ts";
import { type OwnedContainer, listLeftovers } from "./owned-containers.ts";

export type LogsAppError = SdkLogsAppError | ComposeKeyRejectedError | LandofileLoadExpressionError;
export type { LogsAppOptions } from "@lando/sdk/app";

export interface FollowLogsAppOptions extends LogsAppOptions {
  /**
   * Optional stop hook for the follow drain: on abort, the follow returns its
   * normal result, as it does when the invocation's `CommandStop` is requested.
   * Without either, follow streams until the running fiber is interrupted
   * (promise callers pass a signal to `Effect.runPromise(effect, { signal })`);
   * Scope cleanup releases the provider log streams on every path.
   */
  readonly signal?: AbortSignal;
  /**
   * Send each line's timestamp to the live sink, which prints it in text output.
   * Collected lines always carry theirs.
   */
  readonly timestamps?: boolean;
}

export const LogsAppResult = Schema.Struct({
  app: Schema.String.annotate({ description: "Application name." }),
  lines: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        service: Schema.String.annotate({ description: "Service that produced the line." }),
        stream: Schema.Literals(["stdout", "stderr"]).annotate({ description: "Output stream." }),
        line: Schema.String.annotate({ description: "Log line content." }),
        source: Schema.optionalKey(Schema.String).annotate({ description: "Log source identifier." }),
        timestamp: Schema.optionalKey(Schema.Number).annotate({
          description: "Timestamp in epoch milliseconds.",
        }),
      }),
    ),
  ).annotate({ description: "Collected log lines; omitted when delivered to a live stream sink." }),
});
export type LogsAppResult = typeof LogsAppResult.Type;
export type LogsAppLine = NonNullable<LogsAppResult["lines"]>[number];
type CollectedLogsAppResult = LogsAppResult & { readonly lines: ReadonlyArray<LogsAppLine> };

type LogsAppServices = AppPlanner | LandofileService | RuntimeProviderRegistry;

/** The command that creates a service's container, or none for a scratch app, which starts once. */
const startCommandFor = (plan: AppPlanBase): string | undefined =>
  Object.hasOwn(plan.extensions, SCRATCH_EXTENSION_KEY)
    ? undefined
    : plan.id === "global"
      ? "lando global:start"
      : "lando start";

export const unreadableServiceError = (
  requested: string,
  readable: ReadonlyArray<string>,
  startCommand?: string,
): ToolingExecError => {
  const available = [...readable].sort().join(", ");
  const remediation = [
    ...(available === "" ? [] : [`Choose one of: ${available}.`]),
    ...(startCommand === undefined
      ? []
      : [`If you just added ${requested} to the Landofile, run \`${startCommand}\` first.`]),
  ];
  return new ToolingExecError({
    message: `logs: no logs to read for service ${requested}${available === "" ? "" : ` (available: ${available})`}.`,
    tool: "app:logs",
    remediation:
      remediation.length === 0
        ? "This app has no containers. Omit --service, or start the app again."
        : remediation.join(" "),
  });
};

/** The requested services in plan order, or every service when none is requested. */
export const selectLogServices = (
  plan: AppPlanBase,
  requested: ReadonlyArray<string> = [],
): Effect.Effect<ReadonlyArray<ServicePlan>, ToolingExecError> => {
  const services = Object.values(plan.services);
  if (requested.length === 0) return Effect.succeed(services);
  const missing = requested.find((name) => !Object.hasOwn(plan.services, name));
  if (missing !== undefined)
    return Effect.fail(unreadableServiceError(missing, Object.keys(plan.services), startCommandFor(plan)));
  return Effect.succeed(services.filter((service) => requested.includes(String(service.name))));
};

const knownSourceIds = (services: ReadonlyArray<ServicePlan>): ReadonlyArray<string> => {
  const ids = new Set<string>([RESERVED_LOG_SOURCE_ID]);
  for (const service of services) {
    for (const source of service.logSources ?? []) ids.add(String(source.id));
  }
  return [...ids].sort();
};

const validateSource = (
  requested: string | undefined,
  services: ReadonlyArray<ServicePlan>,
  serviceLogSources: boolean,
): Effect.Effect<void, ToolingExecError> => {
  if (requested === undefined) return Effect.void;
  const known = knownSourceIds(services);
  if (!known.includes(requested)) {
    return Effect.fail(
      new ToolingExecError({
        message: `logs: unknown log source "${requested}" (available: ${known.join(", ")}).`,
        tool: "app:logs",
        remediation: `Pass --source with one of: ${known.join(", ")}.`,
      }),
    );
  }
  if (requested === RESERVED_LOG_SOURCE_ID || serviceLogSources) return Effect.void;
  const hasConsoleSource = services.some((service) =>
    (service.logSources ?? []).some(
      (source) => String(source.id) === requested && source.strategy !== "follow",
    ),
  );
  if (hasConsoleSource) return Effect.void;
  return Effect.fail(
    new ToolingExecError({
      message: `logs: log source "${requested}" is unavailable because the runtime provider does not advertise serviceLogSources.`,
      tool: "app:logs",
      remediation:
        "Use a provider that advertises serviceLogSources, or omit --source / use --source console.",
    }),
  );
};

const SINCE_DURATION = /^(\d+)(s|m|h|d)$/u;
const SINCE_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const DURATION_UNIT_SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86_400 };

const invalidSinceError = (raw: string): ToolingExecError =>
  new ToolingExecError({
    message: `logs: invalid --since value "${raw}". Use a duration (e.g. 30s, 15m, 2h, 7d) or an RFC3339 timestamp (e.g. 2026-05-15T00:00:00Z).`,
    tool: "app:logs",
    remediation: "Pass --since as a duration like 15m or an RFC3339 timestamp like 2026-05-15T00:00:00Z.",
  });

const daysInUtcMonth = (year: number, month: number): number =>
  DateTime.getPartUtc(
    DateTime.subtract(
      DateTime.makeUnsafe({ year: year < 100 ? year + 1900 : year, month: month + 1, day: 1 }),
      { days: 1 },
    ),
    "day",
  );

const rfc3339EpochSeconds = (raw: string): number | undefined => {
  const match = SINCE_TIMESTAMP.exec(raw);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > daysInUtcMonth(year, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const parsed = DateTime.make(raw);
  return Option.isNone(parsed) ? undefined : Math.floor(DateTime.toEpochMillis(parsed.value) / 1000);
};

export const validateSince = Effect.fnUntraced(function* (
  raw: string | undefined,
): Effect.fn.Return<{ readonly raw: string; readonly epochSeconds: number } | undefined, ToolingExecError> {
  if (raw === undefined) return undefined;
  const duration = SINCE_DURATION.exec(raw);
  if (duration !== null) {
    const amount = Number(duration[1]);
    const unitSeconds = DURATION_UNIT_SECONDS[duration[2] ?? ""] ?? 0;
    const epochSeconds = Math.max(
      0,
      Math.floor((yield* Clock.currentTimeMillis) / 1000) - amount * unitSeconds,
    );
    return { raw, epochSeconds };
  }
  const timestampSeconds = rfc3339EpochSeconds(raw);
  if (timestampSeconds !== undefined) return { raw, epochSeconds: timestampSeconds };
  return yield* Effect.fail(invalidSinceError(raw));
});

interface LogsSubject {
  readonly id: AppPlanBase["id"];
  readonly name: string;
  readonly provider: RuntimeProviderShape;
  /** Absent for a scratch app whose only start failed. */
  readonly plan?: AppPlanBase;
  readonly leftovers: Effect.Effect<ReadonlyArray<OwnedContainer>, ProviderError>;
  readonly startCommand?: string | undefined;
}

type LogReader = (options: LogOptions) => Stream.Stream<LogChunk, ProviderError>;
interface OpenedLogs {
  readonly app: string;
  readonly readers: ReadonlyArray<LogReader>;
}

/** One reader for every leftover: only its console is known, and only its container addresses it. */
const readLeftovers =
  ({ id, provider }: LogsSubject, leftovers: LogsSubject["leftovers"]): LogReader =>
  (logOptions) =>
    Stream.unwrap(
      Effect.map(leftovers, (rows) =>
        Stream.mergeAll(
          rows.map(({ service, containerId }) =>
            provider.logs({ app: id, service, containerId }, { ...logOptions, sources: [] }),
          ),
          { concurrency: logOptions.follow ? "unbounded" : 1 },
        ),
      ),
    );

const openLogs = Effect.fnUntraced(function* (
  subject: LogsSubject,
  options: LogsAppOptions,
): Effect.fn.Return<OpenedLogs, SdkLogsAppError> {
  if ("service" in options) {
    return yield* Effect.fail(
      new ToolingExecError({
        message: "logs: the singular service option is no longer supported.",
        tool: "app:logs",
        remediation: 'Pass { services: [ServiceName.make("web")] } instead of { service: "web" }.',
      }),
    );
  }
  const { plan, provider } = subject;
  if (provider.capabilities.serviceLogs !== true) {
    return yield* Effect.fail(
      new CapabilityError({
        message: "The app's runtime provider cannot stream service logs.",
        capability: "serviceLogs",
        providerId: provider.id,
        remediation:
          "Use a runtime provider whose capabilities advertise service log streaming (serviceLogs).",
      }),
    );
  }
  const requested = options.services ?? [];
  const isRequested = (name: ServiceName) => requested.length === 0 || requested.includes(name);
  const isDeclaredSource = options.source !== undefined && options.source !== RESERVED_LOG_SOURCE_ID;
  const recorded = plan?.services ?? {};
  const services = Object.values(recorded).filter(({ name }) => isRequested(name));

  // Without names or a source there is nothing to check against the leftovers, so they are listed
  // while the recorded services are read. Any other request is settled before the first read.
  const readsEverything = requested.length === 0 && !isDeclaredSource;
  const mayNeedLeftovers =
    requested.length === 0 ? services.length === 0 : requested.some((name) => !Object.hasOwn(recorded, name));
  const found = !readsEverything && mayNeedLeftovers ? yield* subject.leftovers : [];
  // An app with no services reads nothing else, so it needs no reachable runtime to report no lines.
  const unscopedLeftovers =
    services.length === 0
      ? subject.leftovers.pipe(Effect.catchTag("ProviderUnavailableError", () => Effect.succeed([])))
      : subject.leftovers;
  const readable = new Set([...Object.keys(recorded), ...found.map(({ service }) => String(service))]);
  const missing = requested.find((name) => !readable.has(name));
  if (missing !== undefined)
    return yield* Effect.fail(unreadableServiceError(missing, [...readable], subject.startCommand));

  const leftovers = found.filter(({ service }) => isRequested(service));
  if (isDeclaredSource && services.length === 0 && leftovers.length > 0) {
    const names = leftovers.map(({ service }) => service).join(", ");
    return yield* Effect.fail(
      new ToolingExecError({
        message: `logs: log source "${options.source}" is not available for ${names}, which ${leftovers.length === 1 ? "has" : "have"} only console output.`,
        tool: "app:logs",
        remediation: "Omit --source, or use --source console.",
      }),
    );
  }
  const { serviceLogSources } = provider.capabilities;
  yield* validateSource(options.source, services, serviceLogSources);

  return {
    app: subject.name,
    readers: [
      ...services
        .filter(
          (service) =>
            !isDeclaredSource ||
            (service.logSources ?? []).some((source) => String(source.id) === options.source),
        )
        .map(
          (service): LogReader =>
            (logOptions) =>
              provider.logs(
                { app: subject.id, service: service.name, ...(plan === undefined ? {} : { plan }) },
                logOptionsForService(logOptions, service, serviceLogSources, options.source),
              ),
        ),
      ...(isDeclaredSource
        ? []
        : [readLeftovers(subject, readsEverything ? unscopedLeftovers : Effect.succeed(leftovers))]),
    ],
  };
});

const openPlanLogs = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  options: LogsAppOptions,
): Effect.fn.Return<OpenedLogs, SdkLogsAppError, RuntimeProviderRegistry> {
  const registry = yield* RuntimeProviderRegistry;
  const provider = yield* registry.select(plan);
  yield* requireOwningEngine(
    provider,
    Object.hasOwn(plan.extensions, SCRATCH_EXTENSION_KEY)
      ? "scratch"
      : plan.id === "global"
        ? "global"
        : "user",
    [plan],
  );
  return yield* openLogs(
    {
      id: plan.id,
      name: plan.name,
      provider,
      plan,
      leftovers: listLeftovers(plan, provider),
      startCommand: startCommandFor(plan),
    },
    options,
  );
});

const openAppLogs = Effect.fnUntraced(function* (
  options: LogsAppOptions,
  target: ResolvedAppTarget | undefined,
): Effect.fn.Return<OpenedLogs, LogsAppError, LogsAppServices> {
  const resolution = target === undefined ? yield* resolveAppliedLogsTarget : undefined;
  const observedTarget = resolution?.target;
  const initialPlan = observedTarget?.plan ?? target?.plan ?? (yield* planExistingApp).plan;
  const plan =
    observedTarget !== undefined || (resolution?.exact === true && resolution.root === initialPlan.root)
      ? initialPlan
      : yield* observedAppPlan(initialPlan);
  return yield* openPlanLogs(plan, options);
});

const logOptionsFor = (
  options: LogsAppOptions,
  follow: boolean,
  since: { readonly raw: string; readonly epochSeconds: number } | undefined,
): LogOptions => ({
  follow,
  ...(options.tail === undefined ? {} : { tail: options.tail }),
  ...(since === undefined ? {} : { since: String(since.epochSeconds) }),
});

const logOptionsForService = (
  logOptions: LogOptions,
  service: ServicePlan,
  serviceLogSources: boolean,
  requestedSource: string | undefined,
): LogOptions => {
  const serviceSources = service.logSources ?? [];
  const capable = serviceSources.filter((source) => serviceLogSources || source.strategy !== "follow");
  if (requestedSource === undefined) return { ...logOptions, sources: capable };
  if (requestedSource === RESERVED_LOG_SOURCE_ID) return { ...logOptions, sources: [] };
  return {
    ...logOptions,
    sources: capable.filter((source) => String(source.id) === requestedSource),
    source: LogSourceId.make(requestedSource),
  };
};

const waitForAbort = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

const collectLogLines = Effect.fnUntraced(function* (
  { app, readers }: OpenedLogs,
  logOptions: LogOptions,
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError, never> {
  const perReader = yield* Effect.forEach(readers, (read) => read(logOptions).pipe(Stream.runCollect), {
    concurrency: "unbounded",
  });

  const lines: LogsAppLine[] = [];
  for (const chunk of perReader) {
    for (const entry of chunk as Iterable<LogChunk>) {
      lines.push({
        service: String(entry.service),
        stream: entry.stream,
        line: entry.line,
        ...(entry.source === undefined ? {} : { source: String(entry.source) }),
        ...(entry.timestamp === undefined ? {} : { timestamp: entry.timestamp.getTime() }),
      });
    }
  }

  return { app, lines };
});

const drainLogFollow = Effect.fnUntraced(function* (
  { app, readers }: OpenedLogs,
  logOptions: LogOptions,
  options: Pick<FollowLogsAppOptions, "signal" | "timestamps">,
): Effect.fn.Return<LogsAppResult, SdkLogsAppError> {
  const sink = yield* Effect.serviceOption(StreamFrameSink);
  const lines: LogsAppLine[] = [];
  const streams = readers.map((read) => read(logOptions));
  const drain = Stream.runForEach(
    Stream.mergeAll(streams, { concurrency: "unbounded" }),
    (chunk: LogChunk) =>
      Option.isSome(sink)
        ? sink.value.emit({
            kind: "record",
            _tag: chunk.stream,
            chunk: chunk.line,
            service: String(chunk.service),
            ...(chunk.source === undefined ? {} : { source: String(chunk.source) }),
            ...(options.timestamps === true && chunk.timestamp !== undefined
              ? { timestamp: chunk.timestamp.getTime() }
              : {}),
          })
        : Effect.sync(() => {
            lines.push({
              service: String(chunk.service),
              stream: chunk.stream,
              line: chunk.line,
              ...(chunk.source === undefined ? {} : { source: String(chunk.source) }),
              ...(chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp.getTime() }),
            });
          }),
  );

  const stop = (yield* CommandStop).requested;
  // A stop returns the normal result only after the provider streams are released; a release
  // that fails still fails the follow.
  yield* raceJoined(
    Effect.scoped(drain),
    options.signal === undefined ? stop : Effect.raceFirst(stop, waitForAbort(options.signal)),
  );
  return { app, ...(Option.isSome(sink) ? {} : { lines }) };
});

export const logsForPlan = Effect.fn("AppOperation.logsForPlan")(function* (
  plan: AppPlanBase,
  options: LogsAppOptions = {},
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError, RuntimeProviderRegistry> {
  const since = yield* validateSince(options.since);
  return yield* collectLogLines(yield* openPlanLogs(plan, options), logOptionsFor(options, false, since));
});

export const followLogsForPlan = Effect.fn("AppOperation.followLogsForPlan")(function* (
  plan: AppPlanBase,
  options: FollowLogsAppOptions = {},
): Effect.fn.Return<LogsAppResult, SdkLogsAppError, RuntimeProviderRegistry> {
  const since = yield* validateSince(options.since);
  return yield* drainLogFollow(
    yield* openPlanLogs(plan, options),
    logOptionsFor(options, true, since),
    options,
  );
});

/** An app with containers but no applied plan, as a scratch app's failed first start leaves it. */
export interface UnrecordedApp {
  readonly id: AppPlanBase["id"];
  readonly provider: RuntimeProviderShape;
  readonly leftovers: ReadonlyArray<OwnedContainer>;
}

const openUnrecordedLogs = ({ id, provider, leftovers }: UnrecordedApp, options: LogsAppOptions) =>
  openLogs({ id, name: id, provider, leftovers: Effect.succeed(leftovers) }, options);

export const logsForUnrecorded = Effect.fn("AppOperation.logsForUnrecorded")(function* (
  app: UnrecordedApp,
  options: LogsAppOptions = {},
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError> {
  const since = yield* validateSince(options.since);
  return yield* collectLogLines(
    yield* openUnrecordedLogs(app, options),
    logOptionsFor(options, false, since),
  );
});

export const followLogsForUnrecorded = Effect.fn("AppOperation.followLogsForUnrecorded")(function* (
  app: UnrecordedApp,
  options: FollowLogsAppOptions = {},
): Effect.fn.Return<LogsAppResult, SdkLogsAppError> {
  const since = yield* validateSince(options.since);
  return yield* drainLogFollow(
    yield* openUnrecordedLogs(app, options),
    logOptionsFor(options, true, since),
    options,
  );
});

export const logsApp = Effect.fn("AppOperation.logs")(function* (
  options: LogsAppOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<CollectedLogsAppResult, LogsAppError, LogsAppServices> {
  const since = yield* validateSince(options.since);
  return yield* collectLogLines(
    yield* openAppLogs(options, target),
    logOptionsFor(options, options.follow ?? false, since),
  );
});

export const logsAppForTarget = Effect.fn("AppOperation.logsForTarget")(function* (
  options: LogsAppOptions | undefined,
  target: ResolvedAppTarget,
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError, RuntimeProviderRegistry> {
  // The handle carries the desired plan, which names no engine; judge the record it resolves to.
  const plan = yield* observedAppPlan(target.plan);
  const since = yield* validateSince(options?.since);
  return yield* collectLogLines(
    yield* openPlanLogs(plan, options ?? {}),
    logOptionsFor(options ?? {}, options?.follow ?? false, since),
  );
});

export const followLogsApp = Effect.fn("AppOperation.followLogs")(function* (
  options: FollowLogsAppOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<LogsAppResult, LogsAppError, LogsAppServices> {
  const since = yield* validateSince(options.since);
  return yield* drainLogFollow(
    yield* openAppLogs(options, target),
    logOptionsFor(options, true, since),
    options,
  );
});
