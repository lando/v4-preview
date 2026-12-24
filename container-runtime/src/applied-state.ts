import { mapFailures } from "@lando/sdk/command-result";
import { type AppliedStateVersionError, ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AppCoordinate,
  type AppPlanBase,
  type AppliedAppPlan,
  type AppliedStateInventory,
  ProviderId,
  type UnreadableAppliedState,
  appliedPlanKey,
  appliedPlanRecord,
  isScratchApp,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  type PruneAppliedPlanOutcome,
  type PruneAppliedPlanTarget,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";

import { AppliedPlan, AppliedPlans, requireMigrated } from "./applied-state-codec.ts";
import {
  APPLIED_PLAN_NAMESPACE,
  appliedPlanInventoryFromReads,
  appliedPlanStorePath,
  listAppliedPlanInventory,
} from "./applied-state-inventory.ts";
import {
  APPLIED_STATE_VERSION,
  migrateAppliedPlanWithCoordinate,
  migrateAppliedPlansRecordWithCoordinate,
} from "./applied-state-migrate.ts";
import {
  APPLIED_PLANS_KEY,
  type AppliedPlanRead,
  type AppliedPlanReadFailure,
  appliedStateInspectError,
  classifyAppliedStateStoreError,
  inspectAppliedPlanBucket,
  inspectAppliedPlansRecordBucket,
  unreadableEntryFromRead,
} from "./applied-state-read.ts";
import { makeUnchangedWriteCheck } from "./unchanged-state-write.ts";

export { appliedPlanPath, appliedPlansDir } from "./applied-state-inventory.ts";
export { APPLIED_STATE_VERSION, migrateAppliedPlan } from "./applied-state-migrate.ts";
export {
  /** @public Provider declaration emit names the result of `inspectAppliedPlan` through this subpath. */
  type AppliedPlanRead,
  appliedStateInspectError,
  unreadableAppliedStateError,
} from "./applied-state-read.ts";

export type AppliedPlanStoreError = ProviderUnavailableError | AppliedStateVersionError;

export const inventoryProtectsApp = (entry: UnreadableAppliedState, app: AppCoordinate): boolean =>
  entry.appId === undefined ||
  (entry.appId === app.id && (entry.kind === undefined || (entry.kind === "scratch") === isScratchApp(app)));

export const protectedSlotError = (providerId: string, entry: UnreadableAppliedState, appId = entry.appId) =>
  appliedStateInspectError({
    providerId,
    ...(appId === undefined ? {} : { appId }),
    layout: entry.appId === undefined ? "record" : "per-app",
    read:
      entry.reason === "newer-version"
        ? { ...entry, status: "newer-version" }
        : { path: entry.path, status: "unreadable" },
  });

/**
 * Applied state records what the provider realized. Landofile events are not
 * provider state: lifecycle operations resolve them from the current Landofile,
 * so a record never carries hooks that could run stale.
 */
const recordAppliedPlan = Effect.fnUntraced(function* (plan: AppPlanBase): Effect.fn.Return<AppliedAppPlan> {
  const sanitizer = yield* Effect.serviceOption(AppPlanSanitizer);
  return Option.isSome(sanitizer) ? sanitizer.value.sanitizeForPersistence(plan) : appliedPlanRecord(plan);
});

const isPruneTarget = (plan: AppliedAppPlan, target: PruneAppliedPlanTarget): boolean =>
  appliedPlanKey(plan) === appliedPlanKey({ id: target.appId, kind: target.kind }) &&
  (plan.identity?.appRoot ?? plan.root) === target.appRoot;

interface AppliedPlanOperations {
  readonly inspectAppliedPlan: (
    stateStore: PluginStateStore,
    app: AppCoordinate,
  ) => Effect.Effect<AppliedPlanRead>;
  readonly loadAppliedPlanStrict: (
    stateStore: PluginStateStore,
    app: AppCoordinate,
  ) => Effect.Effect<AppliedAppPlan | undefined, AppliedPlanStoreError>;
  readonly persistAppliedPlan: (
    stateStore: PluginStateStore,
    plan: AppPlanBase,
  ) => Effect.Effect<string, AppliedPlanStoreError>;
  readonly removeAppliedPlan: (
    stateStore: PluginStateStore,
    app: AppCoordinate,
  ) => Effect.Effect<void, AppliedPlanStoreError>;
  readonly pruneAppliedPlan: (
    stateStore: PluginStateStore,
    target: PruneAppliedPlanTarget,
  ) => Effect.Effect<PruneAppliedPlanOutcome, StateStoreError>;
}

export interface PerAppAppliedPlanStore extends AppliedPlanOperations {
  readonly listAppliedPlans: (
    stateStore: PluginStateStore,
    stateDir: string,
    scope?: { readonly app: AppCoordinate },
  ) => Effect.Effect<AppliedStateInventory, AppliedPlanStoreError>;
}

export interface RecordAppliedPlanStore extends AppliedPlanOperations {
  readonly listAppliedPlans: (
    stateStore: PluginStateStore,
  ) => Effect.Effect<AppliedStateInventory, AppliedPlanStoreError>;
}

interface AppliedPlanStoreOptions {
  readonly providerId: "docker" | "lando" | "podman";
  readonly layout: "per-app" | "record";
}

export function makeAppliedPlanStore(options: {
  readonly providerId: "docker" | "lando" | "podman";
  readonly layout: "per-app";
}): PerAppAppliedPlanStore;
export function makeAppliedPlanStore(options: {
  readonly providerId: "docker" | "lando" | "podman";
  readonly layout: "record";
}): RecordAppliedPlanStore;
export function makeAppliedPlanStore(
  options: AppliedPlanStoreOptions,
): PerAppAppliedPlanStore | RecordAppliedPlanStore {
  const planWrites = makeUnchangedWriteCheck(AppliedPlan);
  const recordWrites = makeUnchangedWriteCheck(AppliedPlans);
  const mutationError = (operation: "persist" | "remove", cause: StateStoreError, app?: AppCoordinate) => {
    if (cause.reason !== "decode" && cause.reason !== "version" && cause.reason !== "newer-version") {
      return error(operation, cause);
    }
    const record = options.layout === "record";
    return appliedStateInspectError({
      ...options,
      operation,
      read: classifyAppliedStateStoreError(
        cause,
        record ? "apps" : "plan",
        app === undefined || record ? APPLIED_PLANS_KEY : appliedPlanStorePath(app),
      ),
      ...(app === undefined ? {} : { appId: app.id }),
      cause,
    });
  };
  const error = (operation: "list" | "persist" | "remove", cause: unknown) =>
    new ProviderUnavailableError({
      providerId: options.providerId,
      operation: `applied-state.${operation}`,
      message: `${operation === "list" ? "Unable to inspect" : operation === "persist" ? "Unable to write" : "Unable to remove"} provider-${options.providerId} applied plan state.`,
      remediation: `Check permissions for the provider-${options.providerId} plugin state directory and retry.`,
      cause,
    });

  const protectOrFail = (
    cause: StateStoreError,
    target: PruneAppliedPlanTarget,
  ): Effect.Effect<PruneAppliedPlanOutcome, StateStoreError> => {
    const record = options.layout === "record";
    const root = record ? "apps" : "plan";
    const { appId, kind } = target;
    const fallbackPath =
      cause.path ?? (record ? APPLIED_PLANS_KEY : appliedPlanStorePath({ id: appId, kind }));
    const read = classifyAppliedStateStoreError(cause, root, fallbackPath);
    if (read.status === "newer-version") {
      return Effect.succeed({
        status: "protected",
        failure: {
          reason: "newer-version",
          providerId: ProviderId.make(options.providerId),
          path: read.path,
          appId,
          storedVersion: read.storedVersion,
          supportedVersion: read.supportedVersion,
          ...(read.writtenBy === undefined ? {} : { writtenBy: read.writtenBy }),
          message: cause.message,
          remediation: cause.remediation,
        },
      });
    }
    const isCorrupt = cause.reason === "decode" || cause.reason === "version";
    if (record && isCorrupt) {
      const wrapped = appliedStateInspectError({
        providerId: options.providerId,
        layout: "record",
        operation: "remove",
        read,
        appId,
        cause,
      });
      return Effect.fail(
        new StateStoreError({
          reason: cause.reason,
          operation: cause.operation,
          path: read.path,
          remediation: wrapped.remediation,
          cause: wrapped,
        }),
      );
    }
    return Effect.fail(cause);
  };

  if (options.layout === "per-app") {
    const open = (stateStore: PluginStateStore, app: AppCoordinate) =>
      stateStore.open({
        namespace: APPLIED_PLAN_NAMESPACE,
        key: `${appliedPlanKey(app)}.json`,
        schema: AppliedPlan,
        version: APPLIED_STATE_VERSION,
        codec: "json",
        mode: 0o600,
        lock: "advisory",
        onCorrupt: "fail",
        onVersionMismatch: (raw, version) =>
          planWrites.migrated(requireMigrated(migrateAppliedPlanWithCoordinate(raw, version), version)),
      });
    // Before v26 a scratch plan was stored under its bare id, the key a user app of that name owns.
    const bareKeyApp = (app: AppCoordinate): AppCoordinate => ({ id: app.id, kind: "user" });
    // Only a user app's record was ever written to the bare file at the current version.
    const bareFailure = (read: AppliedPlanReadFailure): AppliedPlanReadFailure =>
      read.status === "unreadable" && read.detail?.foundVersion === APPLIED_STATE_VERSION
        ? { ...read, kind: "user" }
        : read;
    const inspectAppliedPlan = Effect.fnUntraced(function* (
      stateStore: PluginStateStore,
      app: AppCoordinate,
    ): Effect.fn.Return<AppliedPlanRead> {
      const inspectFile = (file: AppCoordinate) =>
        inspectAppliedPlanBucket(open(stateStore, file), appliedPlanStorePath(file));
      const read = yield* inspectFile(app);
      if (!isScratchApp(app)) {
        if (read.status === "readable") return isScratchApp(read.plan) ? { status: "missing" } : read;
        if (read.status === "missing") return read;
        // No scratch app is ever named `global`, so that file has one possible owner.
        if (app.id === "global") return { ...read, kind: "user" };
        const own = yield* inspectFile({ id: app.id, kind: "scratch" });
        return own.status === "missing" ? bareFailure(read) : { ...read, kind: "user" };
      }
      if (read.status === "readable") return isScratchApp(read.plan) ? read : { status: "missing" };
      if (read.status !== "missing") return { ...read, kind: "scratch" };
      const older = yield* inspectFile(bareKeyApp(app));
      if (older.status === "readable") return isScratchApp(older.plan) ? older : read;
      if (older.status === "missing") return read;
      const failure = bareFailure(older);
      return failure.kind === "user" ? read : failure;
    });
    /** Moves a pre-v26 scratch record out of the bare file before a user app of that name takes it. */
    const releaseBareFile = (
      stateStore: PluginStateStore,
      current: AppliedAppPlan | null,
      next: AppPlanBase,
    ) =>
      current === null || !isScratchApp(current) || isScratchApp(next)
        ? Effect.void
        : open(stateStore, current).pipe(
            Effect.flatMap((bucket) =>
              bucket.mutate((own) =>
                Effect.succeed(
                  own === null
                    ? { _tag: "Set", value: current, result: undefined }
                    : { _tag: "Keep", result: undefined },
                ),
              ),
            ),
          );
    /** Drops the pre-v26 record of a scratch app; a file that is not provably its own stays. */
    const removeBareScratchPlan = (
      stateStore: PluginStateStore,
      app: AppCoordinate,
      owns: (plan: AppliedAppPlan) => boolean = isScratchApp,
    ): Effect.Effect<boolean, StateStoreError> =>
      !isScratchApp(app)
        ? Effect.succeed(false)
        : open(stateStore, bareKeyApp(app)).pipe(
            Effect.flatMap((bucket) =>
              bucket.mutate<boolean>((plan) =>
                Effect.succeed(
                  plan !== null && owns(plan)
                    ? { _tag: "Remove", result: true }
                    : { _tag: "Keep", result: false },
                ),
              ),
            ),
            Effect.catchIf(
              ({ reason }) => reason === "decode" || reason === "version" || reason === "newer-version",
              () => Effect.succeed(false),
            ),
          );
    const loadAppliedPlanStrict = (stateStore: PluginStateStore, app: AppCoordinate) =>
      inspectAppliedPlan(stateStore, app).pipe(
        Effect.flatMap((read) => {
          switch (read.status) {
            case "missing":
              return Effect.succeed(undefined);
            case "readable":
              return Effect.succeed(read.plan);
            case "unreadable":
            case "newer-version":
              return Effect.fail(appliedStateInspectError({ ...options, read, appId: app.id }));
            default: {
              const exhaustive: never = read;
              return exhaustive;
            }
          }
        }),
      );
    const list = (stateStore: PluginStateStore, stateDir: string, scope?: { readonly app: AppCoordinate }) =>
      scope === undefined
        ? listAppliedPlanInventory(
            stateDir,
            (app) => inspectAppliedPlan(stateStore, app),
            (cause) => error("list", cause),
          )
        : inspectAppliedPlan(stateStore, scope.app).pipe(
            Effect.map((read) => appliedPlanInventoryFromReads([{ app: scope.app, read }])),
          );
    return {
      inspectAppliedPlan,
      loadAppliedPlanStrict,
      listAppliedPlans: list,
      persistAppliedPlan: (stateStore, plan) =>
        open(stateStore, plan).pipe(
          Effect.flatMap((bucket) =>
            recordAppliedPlan(plan).pipe(
              Effect.flatMap((applied) =>
                bucket.mutate((current) =>
                  releaseBareFile(stateStore, current, plan).pipe(
                    Effect.as(
                      planWrites.unchanged(current, applied)
                        ? { _tag: "Keep" as const, result: bucket.path }
                        : { _tag: "Set" as const, value: applied, result: bucket.path },
                    ),
                  ),
                ),
              ),
            ),
          ),
          Effect.tap(() => removeBareScratchPlan(stateStore, plan)),
          mapFailures((cause) => mutationError("persist", cause, plan)),
        ),
      removeAppliedPlan: (stateStore, app) =>
        inspectAppliedPlan(stateStore, app).pipe(
          Effect.flatMap(({ status }) =>
            status === "missing"
              ? Effect.void
              : open(stateStore, app).pipe(
                  Effect.flatMap((bucket) => bucket.remove),
                  Effect.andThen(removeBareScratchPlan(stateStore, app)),
                ),
          ),
          Effect.asVoid,
          mapFailures((cause) => mutationError("remove", cause, app)),
        ),
      pruneAppliedPlan: (stateStore, target) =>
        open(stateStore, { id: target.appId, kind: target.kind }).pipe(
          Effect.flatMap((bucket) =>
            bucket.mutate<boolean>((plan) => {
              if (plan === null || !isPruneTarget(plan, target)) {
                return Effect.succeed({ _tag: "Keep", result: false });
              }
              return Effect.succeed({ _tag: "Remove", result: true });
            }),
          ),
          Effect.zipWith(
            removeBareScratchPlan(stateStore, { id: target.appId, kind: target.kind }, (plan) =>
              isPruneTarget(plan, target),
            ),
            (current, older) => current || older,
          ),
          Effect.map(
            (removed): PruneAppliedPlanOutcome => (removed ? { status: "removed" } : { status: "kept" }),
          ),
          Effect.catchTag("StateStoreError", (cause) => protectOrFail(cause, target)),
        ),
    };
  }

  const open = (stateStore: PluginStateStore) =>
    stateStore.open({
      key: APPLIED_PLANS_KEY,
      schema: AppliedPlans,
      version: APPLIED_STATE_VERSION,
      codec: "json",
      mode: 0o600,
      lock: "advisory",
      onCorrupt: "fail",
      onVersionMismatch: (raw, version) =>
        recordWrites.migrated(
          requireMigrated(migrateAppliedPlansRecordWithCoordinate(raw, version), version),
        ),
    });
  const inspectRecord = (stateStore: PluginStateStore) =>
    inspectAppliedPlansRecordBucket(open(stateStore), APPLIED_PLANS_KEY);
  const readRecord = (stateStore: PluginStateStore, app?: AppCoordinate) =>
    inspectRecord(stateStore).pipe(
      Effect.flatMap((read) => {
        switch (read.status) {
          case "unreadable":
          case "newer-version":
            return Effect.fail(
              appliedStateInspectError({
                ...options,
                read,
                ...(app === undefined ? {} : { appId: app.id }),
              }),
            );
          case "readable":
            return Effect.succeed(read.plans);
          default: {
            const exhaustive: never = read;
            return exhaustive;
          }
        }
      }),
    );
  const loadAppliedPlanStrict = (stateStore: PluginStateStore, app: AppCoordinate) =>
    readRecord(stateStore, app).pipe(Effect.map((plans) => plans?.[appliedPlanKey(app)]));
  return {
    loadAppliedPlanStrict,
    inspectAppliedPlan: (stateStore, app) =>
      inspectRecord(stateStore).pipe(
        Effect.map((read): AppliedPlanRead => {
          switch (read.status) {
            case "unreadable":
            case "newer-version":
              return read;
            case "readable": {
              const plan = read.plans?.[appliedPlanKey(app)];
              return plan === undefined ? { status: "missing" } : { status: "readable", plan };
            }
            default: {
              const exhaustive: never = read;
              return exhaustive;
            }
          }
        }),
      ),
    persistAppliedPlan: (stateStore, plan) =>
      open(stateStore).pipe(
        Effect.flatMap((bucket) =>
          recordAppliedPlan(plan).pipe(
            Effect.flatMap((applied) =>
              bucket.mutate((current) => {
                const next = { ...(current ?? {}), [appliedPlanKey(plan)]: applied };
                return Effect.succeed(
                  recordWrites.unchanged(current, next)
                    ? { _tag: "Keep" as const, result: bucket.path }
                    : { _tag: "Set" as const, value: next, result: bucket.path },
                );
              }),
            ),
          ),
        ),
        mapFailures((cause) => mutationError("persist", cause)),
      ),
    listAppliedPlans: (stateStore: PluginStateStore) =>
      inspectRecord(stateStore).pipe(
        Effect.map((read): AppliedStateInventory => {
          switch (read.status) {
            case "readable":
              return { plans: Object.values(read.plans ?? {}), unreadable: [] };
            case "unreadable":
            case "newer-version":
              return { plans: [], unreadable: [unreadableEntryFromRead(read)] };
            default: {
              const exhaustive: never = read;
              return exhaustive;
            }
          }
        }),
      ),
    removeAppliedPlan: (stateStore, app) =>
      open(stateStore).pipe(
        Effect.flatMap((bucket) =>
          bucket.mutate((current) => {
            const key = appliedPlanKey(app);
            if (current === null || !Object.hasOwn(current, key)) {
              return Effect.succeed({ _tag: "Keep", result: undefined });
            }
            const { [key]: _removed, ...remaining } = current;
            return Effect.succeed({ _tag: "Set", value: remaining, result: undefined });
          }),
        ),
        mapFailures((cause) => mutationError("remove", cause)),
      ),
    pruneAppliedPlan: (stateStore, target) =>
      open(stateStore).pipe(
        Effect.flatMap((bucket) =>
          bucket.mutate<boolean>((current) => {
            const key = appliedPlanKey({ id: target.appId, kind: target.kind });
            const entry = current === null || !Object.hasOwn(current, key) ? undefined : current[key];
            if (current === null || entry === undefined || !isPruneTarget(entry, target)) {
              return Effect.succeed({ _tag: "Keep", result: false });
            }
            const { [key]: _removed, ...remaining } = current;
            return Effect.succeed({ _tag: "Set", value: remaining, result: true });
          }),
        ),
        Effect.map(
          (removed): PruneAppliedPlanOutcome => (removed ? { status: "removed" } : { status: "kept" }),
        ),
        Effect.catchTag("StateStoreError", (cause) => protectOrFail(cause, target)),
      ),
  };
}
