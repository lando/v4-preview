import { readdir } from "node:fs/promises";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type AppliedStateVersionError,
  ProviderUnavailableError,
  StateStoreError,
  isErrnoCode,
} from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  type AppId,
  type AppPlanBase,
  type AppliedAppPlan,
  type AppliedStateInventory,
  ProviderId,
  type UnreadableAppliedState,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  type PruneAppliedPlanOutcome,
  type PruneAppliedPlanTarget,
  StateStore,
} from "@lando/sdk/services";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Option, Result } from "effect";

import { AppliedPlan, AppliedPlans, requireMigrated } from "./applied-state-codec.ts";
import {
  APPLIED_PLAN_NAMESPACE,
  appliedPlanInventoryFromReads,
  appliedPlansDir,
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

const bundledPlanLayouts = [
  { providerId: "docker", layout: "per-app" },
  { providerId: "lando", layout: "per-app" },
  { providerId: "podman", layout: "record" },
] as const;

/** Disabled providers cannot answer through the registry, but their plans still protect private copies. */
export const unlistedAppliedPlanProvider = Effect.fnUntraced(function* (
  providers: ReadonlyArray<ProviderId>,
  paths: { readonly pluginStateDir: (plugin: string) => string },
) {
  for (const { providerId: id, layout } of bundledPlanLayouts) {
    if (providers.includes(ProviderId.make(id))) continue;
    const directory = paths.pluginStateDir(`@lando/provider-${id}`);
    const recorded =
      layout === "per-app"
        ? yield* Effect.tryPromise({
            try: async () =>
              (await readdir(appliedPlansDir(directory))).some((name) => name.endsWith(".json")),
            catch: (cause) => cause,
          }).pipe(Effect.catch((cause) => Effect.succeed(!isErrnoCode(cause, "ENOENT"))))
        : yield* Effect.gen(function* () {
            const access = yield* PrivateFileAccessService;
            const store = makePluginStateStore(yield* StateStore, AbsolutePath.make(directory), access);
            const inventory = yield* makeAppliedPlanStore({ providerId: id, layout })
              .listAppliedPlans(store)
              .pipe(Effect.result);
            return (
              Result.isFailure(inventory) ||
              inventory.success.plans.length > 0 ||
              inventory.success.unreadable.length > 0
            );
          }).pipe(Effect.provide(DiskStateStore.layer), Effect.provide(PrivateFileAccessService.layer));
    if (recorded) return id;
  }
  return undefined;
});

export const inventoryProtectsApp = (entry: UnreadableAppliedState, appId: string): boolean =>
  entry.appId === undefined || entry.appId === appId;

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

interface AppliedPlanOperations {
  readonly inspectAppliedPlan: (stateStore: PluginStateStore, appId: AppId) => Effect.Effect<AppliedPlanRead>;
  readonly loadAppliedPlanStrict: (
    stateStore: PluginStateStore,
    appId: AppId,
  ) => Effect.Effect<AppliedAppPlan | undefined, AppliedPlanStoreError>;
  readonly persistAppliedPlan: (
    stateStore: PluginStateStore,
    plan: AppPlanBase,
  ) => Effect.Effect<string, AppliedPlanStoreError>;
  readonly removeAppliedPlan: (
    stateStore: PluginStateStore,
    appId: AppId,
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
    scope?: { readonly appId: AppId },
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
  const mutationError = (operation: "persist" | "remove", cause: StateStoreError, appId?: AppId) => {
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
        appId === undefined || record ? APPLIED_PLANS_KEY : `${APPLIED_PLAN_NAMESPACE}/${appId}.json`,
      ),
      ...(appId === undefined ? {} : { appId }),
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
    appId: AppId,
  ): Effect.Effect<PruneAppliedPlanOutcome, StateStoreError> => {
    const record = options.layout === "record";
    const root = record ? "apps" : "plan";
    const fallbackPath =
      cause.path ?? (record ? APPLIED_PLANS_KEY : `${APPLIED_PLAN_NAMESPACE}/${appId}.json`);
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
    const open = (stateStore: PluginStateStore, appId: AppId) =>
      stateStore.open({
        namespace: APPLIED_PLAN_NAMESPACE,
        key: `${appId}.json`,
        schema: AppliedPlan,
        version: APPLIED_STATE_VERSION,
        codec: "json",
        mode: 0o600,
        lock: "advisory",
        onCorrupt: "fail",
        onVersionMismatch: (raw, version) =>
          planWrites.migrated(requireMigrated(migrateAppliedPlanWithCoordinate(raw, version), version)),
      });
    const inspectAppliedPlan = (stateStore: PluginStateStore, appId: AppId): Effect.Effect<AppliedPlanRead> =>
      inspectAppliedPlanBucket(open(stateStore, appId), `${APPLIED_PLAN_NAMESPACE}/${appId}.json`);
    const loadAppliedPlanStrict = (stateStore: PluginStateStore, appId: AppId) =>
      inspectAppliedPlan(stateStore, appId).pipe(
        Effect.flatMap((read) => {
          switch (read.status) {
            case "missing":
              return Effect.succeed(undefined);
            case "readable":
              return Effect.succeed(read.plan);
            case "unreadable":
            case "newer-version":
              return Effect.fail(appliedStateInspectError({ ...options, read, appId }));
            default: {
              const exhaustive: never = read;
              return exhaustive;
            }
          }
        }),
      );
    const list = (stateStore: PluginStateStore, stateDir: string, scope?: { readonly appId: AppId }) =>
      scope === undefined
        ? listAppliedPlanInventory(
            stateDir,
            (appId) => inspectAppliedPlan(stateStore, appId),
            (cause) => error("list", cause),
          )
        : inspectAppliedPlan(stateStore, scope.appId).pipe(
            Effect.map((read) => appliedPlanInventoryFromReads([{ appId: scope.appId, read }])),
          );
    return {
      inspectAppliedPlan,
      loadAppliedPlanStrict,
      listAppliedPlans: list,
      persistAppliedPlan: (stateStore, plan) =>
        open(stateStore, plan.id).pipe(
          Effect.flatMap((bucket) =>
            recordAppliedPlan(plan).pipe(
              Effect.flatMap((applied) =>
                bucket.mutate((current) =>
                  Effect.succeed(
                    planWrites.unchanged(current, applied)
                      ? { _tag: "Keep" as const, result: bucket.path }
                      : { _tag: "Set" as const, value: applied, result: bucket.path },
                  ),
                ),
              ),
            ),
          ),
          mapFailures((cause) => mutationError("persist", cause, plan.id)),
        ),
      removeAppliedPlan: (stateStore, appId) =>
        open(stateStore, appId).pipe(
          Effect.flatMap((bucket) => bucket.remove),
          mapFailures((cause) => mutationError("remove", cause, appId)),
        ),
      pruneAppliedPlan: (stateStore, target) =>
        open(stateStore, target.appId).pipe(
          Effect.flatMap((bucket) =>
            bucket.mutate<boolean>((plan) => {
              if (
                plan === null ||
                plan.id !== target.appId ||
                (plan.identity?.appRoot ?? plan.root) !== target.appRoot
              ) {
                return Effect.succeed({ _tag: "Keep", result: false });
              }
              return Effect.succeed({ _tag: "Remove", result: true });
            }),
          ),
          Effect.map(
            (removed): PruneAppliedPlanOutcome => (removed ? { status: "removed" } : { status: "kept" }),
          ),
          Effect.catchTag("StateStoreError", (cause) => protectOrFail(cause, target.appId)),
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
  const readRecord = (stateStore: PluginStateStore, appId?: AppId) =>
    inspectRecord(stateStore).pipe(
      Effect.flatMap((read) => {
        switch (read.status) {
          case "unreadable":
          case "newer-version":
            return Effect.fail(
              appliedStateInspectError({
                ...options,
                read,
                ...(appId === undefined ? {} : { appId }),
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
  const loadAppliedPlanStrict = (stateStore: PluginStateStore, appId: AppId) =>
    readRecord(stateStore, appId).pipe(Effect.map((plans) => plans?.[appId]));
  return {
    loadAppliedPlanStrict,
    inspectAppliedPlan: (stateStore, appId) =>
      inspectRecord(stateStore).pipe(
        Effect.map((read): AppliedPlanRead => {
          switch (read.status) {
            case "unreadable":
            case "newer-version":
              return read;
            case "readable": {
              const plan = read.plans?.[appId];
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
                const next = { ...(current ?? {}), [plan.id]: applied };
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
    removeAppliedPlan: (stateStore, appId) =>
      open(stateStore).pipe(
        Effect.flatMap((bucket) =>
          bucket.mutate((current) => {
            if (current === null || !Object.hasOwn(current, appId)) {
              return Effect.succeed({ _tag: "Keep", result: undefined });
            }
            const { [appId]: _removed, ...remaining } = current;
            return Effect.succeed({ _tag: "Set", value: remaining, result: undefined });
          }),
        ),
        mapFailures((cause) => mutationError("remove", cause)),
      ),
    pruneAppliedPlan: (stateStore, target) =>
      open(stateStore).pipe(
        Effect.flatMap((bucket) =>
          bucket.mutate<boolean>((current) => {
            const entry =
              current === null || !Object.hasOwn(current, target.appId) ? undefined : current[target.appId];
            if (
              current === null ||
              entry === undefined ||
              entry.id !== target.appId ||
              (entry.identity?.appRoot ?? entry.root) !== target.appRoot
            ) {
              return Effect.succeed({ _tag: "Keep", result: false });
            }
            const { [target.appId]: _removed, ...remaining } = current;
            return Effect.succeed({ _tag: "Set", value: remaining, result: true });
          }),
        ),
        Effect.map(
          (removed): PruneAppliedPlanOutcome => (removed ? { status: "removed" } : { status: "kept" }),
        ),
        Effect.catchTag("StateStoreError", (cause) => protectOrFail(cause, target.appId)),
      ),
  };
}
