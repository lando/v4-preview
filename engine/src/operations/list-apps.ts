import { access } from "node:fs/promises";
import { makeLandoPaths, makeLandoPathsFromRoots } from "@lando/paths";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import {
  type AppLockTimeoutError,
  CacheError,
  LandoCommandError,
  type StateStoreError,
  causeMessage,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type LandoCommandWarning,
  ProviderId,
  type UnreadableAppliedState,
} from "@lando/sdk/schema";
import {
  ConfigService,
  type FileSystem,
  HostEnvironment,
  type LandoPaths,
  PathsService,
  type PruneAppliedPlanOutcome,
  RuntimeCwd,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Option, Schema, type Scope } from "effect";
import { cliRuntimeOptions } from "../runtime/cli-options.ts";
import { RuntimeLayerFactory } from "../runtime/runtime-layer-factory.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { GlobalConfigSnapshot } from "../services/config.ts";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { observeHostInventory } from "./host-inventory.ts";
import {
  type AppsListEntry,
  type OwnedAppResource,
  appsListIdentity,
  mergeAppsListEntries,
  projectInventoryEntries,
} from "./list-apps-entries.ts";
import { pruneLegacyAppliedPlanState, readLegacyAppliedPlans } from "./list-apps-legacy-prune.ts";
import { AppsListPathResolver, filterAppsByPath } from "./list-apps-path-filter.ts";

export type { AppsListEntry } from "./list-apps-entries.ts";
export { appliedPlansDirectory } from "./list-apps-entries.ts";

export const APPS_LIST_STATUSES = ["active", "stopped", "unknown"] as const;
export type AppsListStatus = (typeof APPS_LIST_STATUSES)[number];

export const AppsListEntrySchema = Schema.Struct({
  appId: Schema.String,
  appName: Schema.String,
  providerId: Schema.String,
  appRoot: Schema.String,
  services: Schema.Array(Schema.String),
  status: Schema.Literals([...APPS_LIST_STATUSES]),
  stale: Schema.optionalKey(Schema.Boolean),
  scratch: Schema.optionalKey(Schema.Boolean),
});

export const AppsListPruneFailureSchema = Schema.Struct({
  reason: Schema.Literal("newer-version"),
  providerId: Schema.String,
  path: Schema.String,
  appId: Schema.optionalKey(Schema.String),
  storedVersion: Schema.Int,
  supportedVersion: Schema.Int,
  writtenBy: Schema.optionalKey(Schema.String),
  message: Schema.String,
  remediation: Schema.String,
});

export type AppsListPruneFailure = typeof AppsListPruneFailureSchema.Type;

export const AppsListInventoryFailureSchema = Schema.Struct({
  providerId: Schema.String,
  operation: Schema.String,
  message: Schema.String,
  remediation: Schema.String,
  path: Schema.optionalKey(Schema.String),
  appId: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export type AppsListInventoryFailure = typeof AppsListInventoryFailureSchema.Type;

export const AppsListResultSchema = Schema.Struct({
  apps: Schema.Array(AppsListEntrySchema),
  pruned: Schema.optionalKey(Schema.Array(AppsListEntrySchema)),
  pruneFailures: Schema.optionalKey(Schema.Array(AppsListPruneFailureSchema)),
  appliedStateIssues: Schema.optionalKey(Schema.Array(AppsListPruneFailureSchema)),
  inventoryFailures: Schema.optionalKey(Schema.Array(AppsListInventoryFailureSchema)),
});

export interface ListServicesOptions {
  readonly path?: string;
  readonly status?: ReadonlyArray<AppsListStatus>;
  readonly format?: "json" | "table";
  readonly userDataRoot?: string;
  readonly userCacheRoot?: string;
  readonly prune?: boolean;
  readonly pruneLimit?: number;
  readonly includeScratch?: boolean;
}

export type ListServicesResult = typeof AppsListResultSchema.Type;

interface CurrentPruneEvidence {
  readonly confirmedProviderIds: ReadonlySet<string>;
  readonly ownedResources: ReadonlyArray<OwnedAppResource>;
}

interface PruneCandidateInput {
  readonly registry: Context.Service.Shape<typeof RuntimeProviderRegistry>;
  readonly observeCurrent: () => Effect.Effect<CurrentPruneEvidence>;
  readonly entry: AppsListEntry;
  readonly paths: LandoPaths;
}

type PruneCandidate<E, R> = (input: PruneCandidateInput) => Effect.Effect<PruneAppliedPlanOutcome, E, R>;

const toListCommandError = (cause: unknown): CacheError | LandoCommandError =>
  cause instanceof CacheError || cause instanceof LandoCommandError
    ? cause
    : new LandoCommandError({
        commandId: "apps:list",
        message: causeMessage(cause),
        remediation:
          causeRemediation(cause) ?? "Run `lando doctor` and repair the failing provider, then retry.",
        cause,
      });

const toInventoryFailure = (
  providerId: string,
  error: unknown,
  issue?: UnreadableAppliedState,
): AppsListInventoryFailure => ({
  providerId,
  operation:
    error !== null && typeof error === "object" && "operation" in error && typeof error.operation === "string"
      ? error.operation
      : "applied-state.list",
  message: causeMessage(error),
  remediation:
    causeRemediation(error) ??
    "Restore readable provider state or repair provider access, then retry `lando list`.",
  ...(issue?.path === undefined ? {} : { path: issue.path }),
  ...(issue?.appId === undefined ? {} : { appId: issue.appId }),
  ...(issue?.reason === undefined ? {} : { reason: issue.reason }),
});

const toPruneFailure = (
  failure: Extract<PruneAppliedPlanOutcome, { readonly status: "protected" }>["failure"],
): AppsListPruneFailure => ({
  reason: failure.reason,
  providerId: String(failure.providerId),
  path: failure.path,
  ...(failure.appId === undefined ? {} : { appId: String(failure.appId) }),
  storedVersion: failure.storedVersion,
  supportedVersion: failure.supportedVersion,
  ...(failure.writtenBy === undefined ? {} : { writtenBy: failure.writtenBy }),
  message: failure.message,
  remediation: failure.remediation,
});

const resolveListRegistry = Effect.fnUntraced(function* (
  options: ListServicesOptions,
  env: Readonly<Record<string, string | undefined>>,
): Effect.fn.Return<
  Context.Service.Shape<typeof RuntimeProviderRegistry>,
  CacheError | LandoCommandError,
  Scope.Scope
> {
  const provided = yield* Effect.serviceOption(RuntimeProviderRegistry);
  if (Option.isSome(provided)) return provided.value;

  const factory = yield* Effect.serviceOption(RuntimeLayerFactory);
  if (Option.isNone(factory) || factory.value.makeProviderInventory === undefined) {
    return yield* Effect.fail(
      new LandoCommandError({
        commandId: "apps:list",
        message: "No RuntimeProviderRegistry or provider inventory factory is available.",
        remediation:
          "Run `lando list` through the Lando CLI runtime or provide RuntimeProviderRegistry / RuntimeLayerFactory.",
      }),
    );
  }
  const existingSnapshot = yield* Effect.serviceOption(GlobalConfigSnapshot);
  const overridesRoot = options.userDataRoot !== undefined || options.userCacheRoot !== undefined;
  const hostSources = Option.isSome(existingSnapshot) ? existingSnapshot.value.inputs.sources : undefined;
  const hostConfig = Option.isSome(existingSnapshot) ? existingSnapshot.value.inputs.host : undefined;
  const mergedHostConfig =
    hostConfig === undefined && !overridesRoot
      ? undefined
      : {
          ...hostConfig,
          ...(options.userDataRoot === undefined ? {} : { userDataRoot: options.userDataRoot }),
          ...(options.userCacheRoot === undefined ? {} : { userCacheRoot: options.userCacheRoot }),
        };
  const inventoryOptions = cliRuntimeOptions(
    {
      bootstrap: "plugins",
      telemetry: false,
      plugins: { policy: "discovery" },
      ...(hostSources === undefined ? {} : { configSources: hostSources }),
      ...(mergedHostConfig === undefined ? {} : { config: mergedHostConfig }),
    },
    env,
  );
  const inventoryLayer = factory.value.makeProviderInventory(
    inventoryOptions,
    overridesRoot ? undefined : Option.getOrUndefined(existingSnapshot),
  );
  const built = yield* Layer.build(inventoryLayer).pipe(
    Effect.provideService(HostEnvironment, env),
    mapFailures(toListCommandError),
  );
  return Context.get(built, RuntimeProviderRegistry);
});

const isOwnedResourceMatch = (entry: AppsListEntry, resource: OwnedAppResource): boolean =>
  (resource.providerId === undefined || resource.providerId === entry.providerId) &&
  resource.appId === entry.appId &&
  (resource.appRoot === undefined || resource.appRoot === entry.appRoot);

const listAppsInternal = Effect.fnUntraced(function* <E, R>(
  options: ListServicesOptions,
  pruneCandidate?: PruneCandidate<E, R>,
): Effect.fn.Return<ListServicesResult, CacheError | E | LandoCommandError, ConfigService | RuntimeCwd | R> {
  const configService = yield* ConfigService;
  const scopedEnv = (yield* resolveScopedHostEnv()) ?? {};
  const existingPaths = yield* Effect.serviceOption(PathsService);
  const userDataRoot = options.userDataRoot ?? (yield* configService.get("userDataRoot"));
  if (userDataRoot === undefined) return { apps: [] };

  const overridesRoot = options.userDataRoot !== undefined || options.userCacheRoot !== undefined;
  const resolvedPaths =
    !overridesRoot && Option.isSome(existingPaths)
      ? existingPaths.value
      : Option.isSome(existingPaths)
        ? makeLandoPathsFromRoots(
            {
              ...existingPaths.value.roots,
              userDataRoot,
              ...(options.userCacheRoot === undefined ? {} : { userCacheRoot: options.userCacheRoot }),
            },
            existingPaths.value.platform,
          )
        : makeLandoPaths({
            userDataRoot,
            ...(options.userCacheRoot === undefined ? {} : { userCacheRoot: options.userCacheRoot }),
            env: scopedEnv,
          });

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const registry = yield* resolveListRegistry(options, scopedEnv);
      const observe = observeHostInventory({ retryCommand: "lando list" }).pipe(
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provideService(PathsService, resolvedPaths),
        Effect.provideService(HostEnvironment, scopedEnv),
      );
      const inventory = yield* observe;

      const ownershipWarnings = new Map<string, LandoCommandWarning>();
      for (const [providerId, error] of inventory.ownershipErrors) {
        ownershipWarnings.set(providerId, {
          code: "LANDO_OWNERSHIP_INVENTORY_UNREADABLE",
          message: `Provider ${providerId}: ${causeMessage(error)}`,
          remediation:
            "Check the provider plugin state permissions or restore the ownership inventory from a trusted backup, then rerun `lando list`.",
          context: { providerId },
        });
      }

      const appliedStateIssues: AppsListPruneFailure[] = inventory.newerVersionIssues.map(
        ({ providerId, issue, error }) => ({
          reason: "newer-version",
          providerId: String(providerId),
          path: issue.path,
          ...(issue.appId === undefined ? {} : { appId: issue.appId }),
          storedVersion: issue.storedVersion,
          supportedVersion: issue.supportedVersion,
          ...(issue.writtenBy === undefined ? {} : { writtenBy: issue.writtenBy }),
          message: error.message,
          remediation: error.remediation,
        }),
      );

      const inventoryFailures: AppsListInventoryFailure[] = [];
      if (inventory.listError !== undefined) {
        inventoryFailures.push(toInventoryFailure("providers", inventory.listError));
      }
      if (inventory.dataRootError !== undefined) {
        inventoryFailures.push(toInventoryFailure("data-root", inventory.dataRootError));
      }
      for (const item of inventory.appliedStateErrors) {
        inventoryFailures.push(toInventoryFailure(String(item.providerId), item.error, item.issue));
      }

      const { persisted, running, stopped, ownedResources } = projectInventoryEntries(inventory);
      const legacyPersisted = yield* Effect.promise(() => readLegacyAppliedPlans(userDataRoot));
      const confirmedProviderIds = new Set(inventory.confirmedProviderIds.map(String));
      const idleProviderIds = new Set(inventory.idleProviderIds.map(String));
      const merged = mergeAppsListEntries([...persisted, ...legacyPersisted, ...running, ...stopped]);
      const runningIdentities = new Set(running.map(appsListIdentity));

      const appProviderIds = new Set(merged.map((app) => app.providerId));
      const unobservedWarnings = new Map<string, LandoCommandWarning>();
      for (const { providerId, error } of inventory.unobservedHoldingsFailures) {
        if (!appProviderIds.has(String(providerId))) continue;
        unobservedWarnings.set(String(providerId), {
          code: "LANDO_PROVIDER_NOT_OBSERVED",
          message: `Provider ${providerId}: ${causeMessage(error)}`,
          remediation: "Run `lando doctor` to check the provider, then rerun `lando list`.",
          context: { providerId: String(providerId) },
        });
      }

      const apps = yield* Effect.promise(() =>
        Promise.all(
          merged.map(async (app): Promise<typeof AppsListEntrySchema.Type> => {
            const status = runningIdentities.has(appsListIdentity(app))
              ? "active"
              : confirmedProviderIds.has(app.providerId) || idleProviderIds.has(app.providerId)
                ? "stopped"
                : "unknown";
            const entry = { ...app, status } satisfies typeof AppsListEntrySchema.Type;
            if (app.appRoot === "") return entry;
            try {
              await access(app.appRoot);
              return entry;
            } catch {
              return { ...entry, stale: true as const };
            }
          }),
        ),
      );

      const pruned: Array<typeof AppsListEntrySchema.Type> = [];
      const pruneFailures: AppsListPruneFailure[] = [];
      const failureKey = (failure: AppsListPruneFailure): string =>
        `${failure.providerId}\0${failure.path}\0${failure.appId ?? ""}\0${failure.storedVersion}`;
      const seenFailures = new Set<string>();
      const pushFailure = (failure: AppsListPruneFailure): void => {
        const key = failureKey(failure);
        if (seenFailures.has(key)) return;
        seenFailures.add(key);
        pruneFailures.push(failure);
      };

      if (options.prune === true && confirmedProviderIds.size > 0 && pruneCandidate !== undefined) {
        const observeCurrent = () =>
          observe.pipe(
            Effect.map(
              (current): CurrentPruneEvidence => ({
                confirmedProviderIds: new Set(current.confirmedProviderIds.map(String)),
                ownedResources: projectInventoryEntries(current).ownedResources,
              }),
            ),
          );
        const candidates = apps
          .filter(
            (entry) =>
              entry.stale === true &&
              confirmedProviderIds.has(entry.providerId) &&
              !ownedResources.some((resource) => isOwnedResourceMatch(entry, resource)),
          )
          .slice(0, options.pruneLimit ?? 100);
        for (const entry of candidates) {
          const outcome = yield* pruneCandidate({
            registry,
            observeCurrent,
            entry,
            paths: resolvedPaths,
          });
          switch (outcome.status) {
            case "removed":
              pruned.push(entry);
              break;
            case "protected":
              pushFailure(toPruneFailure(outcome.failure));
              break;
            case "kept":
              break;
            default: {
              const _exhaustive: never = outcome;
              void _exhaustive;
            }
          }
        }
      }

      const listed = options.includeScratch === true ? apps : apps.filter((app) => app.scratch !== true);
      const pathFilter = options.path;
      const pathMatched =
        pathFilter === undefined
          ? listed
          : yield* filterAppsByPath(listed, pathFilter, yield* RuntimeCwd, scopedEnv).pipe(
              Effect.provide(AppsListPathResolver.layer),
            );
      const statusFilter = options.status;
      const filtered = pathMatched.filter((app) => {
        if (statusFilter !== undefined && !statusFilter.includes(app.status)) return false;
        return true;
      });
      // Same-named apps at different roots get a stable order instead of filesystem read order.
      filtered.sort(
        (a, b) =>
          a.appName.localeCompare(b.appName) ||
          a.appRoot.localeCompare(b.appRoot) ||
          a.providerId.localeCompare(b.providerId),
      );
      const visible =
        pruneCandidate === undefined ? filtered : filtered.filter((entry) => !pruned.includes(entry));
      yield* publishCommandWarnings([...ownershipWarnings.values(), ...unobservedWarnings.values()]);
      return {
        apps: visible,
        ...(appliedStateIssues.length === 0 ? {} : { appliedStateIssues }),
        ...(inventoryFailures.length === 0 ? {} : { inventoryFailures }),
        ...(pruneCandidate === undefined
          ? {}
          : {
              pruned,
              ...(pruneFailures.length === 0 ? {} : { pruneFailures }),
            }),
      };
    }),
  );
});

/** List discovered Lando apps across installed providers without mutating stored state. */
export const listApps = Effect.fn("AppsList.listApps")(
  (
    options: ListServicesOptions = {},
  ): Effect.Effect<ListServicesResult, CacheError | LandoCommandError, ConfigService | RuntimeCwd> =>
    listAppsInternal<never, never>(options),
);

/** List discovered Lando apps and prune stale missing-root records whose providers confirm absence. */
export const listAppsWithPrune = Effect.fn("AppsList.listAppsWithPrune")(function* (
  options: ListServicesOptions = {},
): Effect.fn.Return<
  ListServicesResult,
  AppLockTimeoutError | CacheError | LandoCommandError | StateStoreError,
  ConfigService | FileSystem | PrivateFileAccessService | StateStore | RuntimeCwd
> {
  const privateFileAccess = yield* PrivateFileAccessService;
  const stateStore = yield* StateStore;
  return yield* listAppsInternal({ ...options, prune: true }, ({ registry, observeCurrent, entry, paths }) =>
    withAppMutationLock(
      {
        id: entry.appId,
        root: entry.appRoot,
        kind: entry.scratch === true ? "scratch" : entry.appId === "global" ? "global" : "user",
      },
      Effect.gen(function* () {
        const current = yield* observeCurrent();
        if (
          !current.confirmedProviderIds.has(entry.providerId) ||
          current.ownedResources.some((resource) => isOwnedResourceMatch(entry, resource))
        ) {
          return { status: "kept" as const };
        }
        const rootGone = yield* Effect.promise(async () => {
          try {
            await access(entry.appRoot);
            return false;
          } catch {
            return true;
          }
        });
        if (!rootGone) return { status: "kept" as const };
        const modernOutcome = yield* (
          registry.pruneAppliedPlan?.(ProviderId.make(entry.providerId), {
            appId: AppId.make(entry.appId),
            appRoot: AbsolutePath.make(entry.appRoot),
          }) ?? Effect.succeed({ status: "kept" as const })
        ).pipe(
          mapFailures((error) => (error._tag === "StateStoreError" ? error : toListCommandError(error))),
        );
        return yield* pruneLegacyAppliedPlanState(paths, stateStore, entry, modernOutcome);
      }),
    ).pipe(
      Effect.provideService(PathsService, paths),
      Effect.provideService(PrivateFileAccessService, privateFileAccess),
    ),
  );
});
