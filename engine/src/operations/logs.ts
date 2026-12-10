import type { LogsAppOptions, LogsAppError as SdkLogsAppError } from "@lando/sdk/app";
import { raceJoined } from "@lando/sdk/command-result";
import {
  CapabilityError,
  type ComposeKeyRejectedError,
  type LandofileLoadExpressionError,
  ToolingExecError,
} from "@lando/sdk/errors";
import {
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  DependencyEnvironmentJob,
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
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StreamFrameSink,
} from "@lando/sdk/services";
import { Clock, DateTime, Effect, Option, Schema, Stream } from "effect";
import { type ResolvedAppTarget, planExistingApp } from "../landofile/app-resolution.ts";
import { observedAppPlan, requireOwningEngine } from "../providers/app-placement.ts";
import { SCRATCH_EXTENSION_KEY } from "../scratch-app/identity.ts";
import { resolveAppliedLogsTarget } from "./applied-state-target.ts";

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

const unknownServiceError = (requested: string, plan: AppPlan): ToolingExecError => {
  const available = Object.values(plan.services)
    .map((service) => String(service.name))
    .sort();
  const first = available[0];
  return new ToolingExecError({
    message:
      available.length === 0
        ? `logs: service ${requested} is not in the app plan.`
        : `logs: service ${requested} is not in the app plan (available: ${available.join(", ")}).`,
    tool: "app:logs",
    remediation:
      first === undefined
        ? "Add a service to the Landofile before running lando logs --service."
        : `Example: lando logs --service ${first}`,
  });
};

/** The requested services in plan order, or every service when none is requested. */
export const selectLogServices = (
  plan: AppPlan,
  requested: ReadonlyArray<string> = [],
): Effect.Effect<ReadonlyArray<ServicePlan>, ToolingExecError> => {
  const services = Object.values(plan.services);
  if (requested.length === 0) return Effect.succeed(services);
  const missing = requested.find((name) => !services.some((service) => String(service.name) === name));
  if (missing !== undefined) return Effect.fail(unknownServiceError(missing, plan));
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

const servicesForPlan = Effect.fnUntraced(function* (
  plan: AppPlan,
  options: LogsAppOptions,
  recorded: AppPlan = plan,
): Effect.fn.Return<
  { readonly services: ReadonlyArray<ServicePlan>; readonly provider: RuntimeProviderShape },
  SdkLogsAppError,
  RuntimeProviderRegistry
> {
  if ("service" in options) {
    return yield* Effect.fail(
      new ToolingExecError({
        message: "logs: the singular service option is no longer supported.",
        tool: "app:logs",
        remediation: 'Pass { services: [ServiceName.make("web")] } instead of { service: "web" }.',
      }),
    );
  }
  const registry = yield* RuntimeProviderRegistry;
  const provider = yield* registry.select(plan);
  yield* requireOwningEngine(
    provider,
    Object.hasOwn(plan.extensions, SCRATCH_EXTENSION_KEY)
      ? "scratch"
      : plan.id === "global"
        ? "global"
        : "user",
    [recorded],
  );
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

  const services = yield* selectLogServices(plan, options.services);
  yield* validateSource(options.source, services, provider.capabilities.serviceLogSources);
  return {
    services: services.filter(
      (service) =>
        options.source === undefined ||
        options.source === RESERVED_LOG_SOURCE_ID ||
        (service.logSources ?? []).some((source) => String(source.id) === options.source),
    ),
    provider,
  };
});

/**
 * A generated dependency-environment job can run before any apply that includes it is recorded.
 * For a requested service the applied plan lacks, the desired plan of the same app supplies it
 * when it is such a job; every other service keeps its applied plan.
 */
const withUnappliedJobs = Effect.fnUntraced(function* (
  plan: AppPlan,
  requested: ReadonlyArray<ServiceName>,
  desired: Effect.Effect<AppPlan | undefined, never, LogsAppServices>,
): Effect.fn.Return<AppPlan, never, LogsAppServices> {
  const unapplied = requested.filter((name) => !Object.hasOwn(plan.services, name));
  if (unapplied.length === 0) return plan;
  const candidate = yield* desired;
  if (candidate?.id !== plan.id || candidate.root !== plan.root || candidate.provider !== plan.provider) {
    return plan;
  }
  const jobs = unapplied.flatMap((name) => {
    const service = candidate.services[name];
    return service !== undefined &&
      (Schema.is(DependencyEnvironmentJob)(service.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]) ||
        Schema.is(BuildPrepareJob)(service.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY]))
      ? [[name, service] as const]
      : [];
  });
  return jobs.length === 0 ? plan : { ...plan, services: { ...plan.services, ...Object.fromEntries(jobs) } };
});

const resolvePlanServices = Effect.fnUntraced(function* (
  options: LogsAppOptions,
  target: ResolvedAppTarget | undefined,
): Effect.fn.Return<
  {
    readonly plan: AppPlan;
    readonly services: ReadonlyArray<ServicePlan>;
    readonly provider: RuntimeProviderShape;
  },
  LogsAppError,
  LogsAppServices
> {
  const resolution = target === undefined ? yield* resolveAppliedLogsTarget : undefined;
  const observedTarget = resolution?.target;
  // Logs read containers the app already has, so a capability withheld for new creates never stops them.
  const initialPlan = observedTarget?.plan ?? target?.plan ?? (yield* planExistingApp).plan;
  const recorded =
    observedTarget !== undefined || (resolution?.exact === true && resolution.root === initialPlan.root)
      ? initialPlan
      : yield* observedAppPlan(initialPlan);
  const desired =
    observedTarget === undefined
      ? Effect.succeed(initialPlan)
      : planExistingApp.pipe(
          Effect.map((target) => target.plan),
          Effect.catch(() => Effect.succeed(undefined)),
        );
  const plan =
    target === undefined ? yield* withUnappliedJobs(recorded, options.services ?? [], desired) : recorded;
  const { services, provider } = yield* servicesForPlan(plan, options, recorded);
  return { plan, services, provider };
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
  plan: AppPlan,
  services: ReadonlyArray<ServicePlan>,
  provider: RuntimeProviderShape,
  logOptions: LogOptions,
  requestedSource: string | undefined,
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError, never> {
  const perService = yield* Effect.forEach(services, (service) =>
    provider
      .logs(
        { app: plan.id, service: service.name, plan },
        logOptionsForService(logOptions, service, provider.capabilities.serviceLogSources, requestedSource),
      )
      .pipe(Stream.runCollect),
  );

  const lines: LogsAppLine[] = [];
  for (const chunk of perService) {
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

  return { app: plan.name, lines };
});

const drainLogFollow = Effect.fnUntraced(function* (
  plan: AppPlan,
  services: ReadonlyArray<ServicePlan>,
  provider: RuntimeProviderShape,
  logOptions: LogOptions,
  requestedSource: string | undefined,
  options: Pick<FollowLogsAppOptions, "signal" | "timestamps">,
): Effect.fn.Return<LogsAppResult, SdkLogsAppError> {
  const sink = yield* Effect.serviceOption(StreamFrameSink);
  const lines: LogsAppLine[] = [];
  const streams = services.map((service) =>
    provider.logs(
      { app: plan.id, service: service.name, plan },
      logOptionsForService(logOptions, service, provider.capabilities.serviceLogSources, requestedSource),
    ),
  );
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
  return { app: plan.name, ...(Option.isSome(sink) ? {} : { lines }) };
});

const collectLogsForPlan = Effect.fnUntraced(function* (
  plan: AppPlan,
  options: LogsAppOptions,
  follow: boolean,
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError, RuntimeProviderRegistry> {
  const since = yield* validateSince(options.since);
  const { services, provider } = yield* servicesForPlan(plan, options);
  return yield* collectLogLines(
    plan,
    services,
    provider,
    logOptionsFor(options, follow, since),
    options.source,
  );
});

export const logsForPlan = Effect.fn("AppOperation.logsForPlan")(function* (
  plan: AppPlan,
  options: LogsAppOptions = {},
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError, RuntimeProviderRegistry> {
  return yield* collectLogsForPlan(plan, options, false);
});

export const followLogsForPlan = Effect.fn("AppOperation.followLogsForPlan")(function* (
  plan: AppPlan,
  options: FollowLogsAppOptions = {},
): Effect.fn.Return<LogsAppResult, SdkLogsAppError, RuntimeProviderRegistry> {
  const since = yield* validateSince(options.since);
  const { services, provider } = yield* servicesForPlan(plan, options);
  return yield* drainLogFollow(
    plan,
    services,
    provider,
    logOptionsFor(options, true, since),
    options.source,
    options,
  );
});

export const logsApp = Effect.fn("AppOperation.logs")(function* (
  options: LogsAppOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<CollectedLogsAppResult, LogsAppError, LogsAppServices> {
  const since = yield* validateSince(options.since);
  const { plan, services, provider } = yield* resolvePlanServices(options, target);
  return yield* collectLogLines(
    plan,
    services,
    provider,
    logOptionsFor(options, options.follow ?? false, since),
    options.source,
  );
});

export const logsAppForTarget = Effect.fn("AppOperation.logsForTarget")(function* (
  options: LogsAppOptions | undefined,
  target: ResolvedAppTarget,
): Effect.fn.Return<CollectedLogsAppResult, SdkLogsAppError, RuntimeProviderRegistry> {
  // The handle carries the desired plan, which names no engine; judge the record it resolves to.
  const plan = yield* observedAppPlan(target.plan);
  return yield* collectLogsForPlan(plan, options ?? {}, options?.follow ?? false);
});

export const followLogsApp = Effect.fn("AppOperation.followLogs")(function* (
  options: FollowLogsAppOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<LogsAppResult, LogsAppError, LogsAppServices> {
  const since = yield* validateSince(options.since);
  const { plan, services, provider } = yield* resolvePlanServices(options, target);
  return yield* drainLogFollow(
    plan,
    services,
    provider,
    logOptionsFor(options, true, since),
    options.source,
    options,
  );
});
