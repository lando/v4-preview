import {
  type LoadGlobalPlanServices,
  type LoadObservedGlobalPlanError,
  loadGlobalPlan,
  loadObservedGlobalPlan,
} from "@lando/engine/global-app/catalog";
import {
  type FollowLogsAppOptions,
  type LogsAppOptions,
  type LogsAppResult,
  followLogsForPlan,
  logsForPlan,
  validateSince,
  withUnappliedServices,
} from "@lando/engine/operations/logs";
import type { LogsAppError } from "@lando/sdk/app";
import type { ComposeKeyRejectedError, LandofileLoadExpressionError } from "@lando/sdk/errors";
import type { RuntimeProviderRegistry, StreamFrameSink } from "@lando/sdk/services";
import { Effect } from "effect";

export { renderLogsAppResult as renderGlobalLogsResult } from "../logs";

export type GlobalLogsResult = LogsAppResult;
export type GlobalLogsError =
  | ComposeKeyRejectedError
  | LogsAppError
  | LoadObservedGlobalPlanError
  | LandofileLoadExpressionError;
export type GlobalLogsServices = LoadGlobalPlanServices | RuntimeProviderRegistry;

/** The observed global plan plus any requested service a failed start added; undefined before install. */
const loadLogsPlan = Effect.fnUntraced(function* (options: LogsAppOptions) {
  const loaded = yield* loadObservedGlobalPlan();
  if (!loaded.materialized) return undefined;
  const desired = loadGlobalPlan({ purpose: "existing", services: options.services ?? [] }).pipe(
    Effect.map((desired) => (desired.materialized ? desired.plan : undefined)),
    Effect.catch(() => Effect.succeed(undefined)),
  );
  return yield* withUnappliedServices(loaded.plan, options.services ?? [], desired);
});

export const globalLogs = Effect.fn("GlobalLogs.logs")(function* (
  options: LogsAppOptions = {},
): Effect.fn.Return<GlobalLogsResult, GlobalLogsError, GlobalLogsServices> {
  const plan = yield* loadLogsPlan(options);
  if (plan === undefined) {
    yield* validateSince(options.since);
    return { app: "global", lines: [] };
  }
  return yield* logsForPlan(plan, options);
});

export const followGlobalLogs = Effect.fn("GlobalLogs.follow")(function* (
  options: FollowLogsAppOptions = {},
): Effect.fn.Return<GlobalLogsResult, GlobalLogsError, GlobalLogsServices | StreamFrameSink> {
  const plan = yield* loadLogsPlan(options);
  if (plan === undefined) {
    yield* validateSince(options.since);
    return { app: "global", lines: [] };
  }
  return yield* followLogsForPlan(plan, options);
});
