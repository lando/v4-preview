import { PROVIDER_LABEL } from "@lando/container-runtime/labels";
import { type AdoptionReceipt, adoptionReceiptsFromSummary } from "@lando/container-runtime/native-ownership";
import {
  type AbsolutePath,
  type AppPlanBase,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  type UnreadableAppliedState,
  type VolumeInfo,
} from "@lando/sdk/schema";
import {
  type PathsService,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { TeardownProvider } from "../providers/app-placement.ts";
import { appliedStateIssueError } from "./applied-state-issue.ts";
import { currentDataRoot, localAppliedRecord, scopeRuntimeSnapshot } from "./data-root-scope.ts";
import { providerInventoryFailure, unobservedRuntimeError } from "./poweroff-failures.ts";

export interface InventoryIssueRecord {
  readonly kind: "user" | "scratch";
  readonly appId: string;
  readonly appRoot: string;
  readonly providerId: string;
  readonly error: unknown;
}

export interface AppliedStateNewerVersionRecord {
  readonly providerId: ProviderId;
  readonly issue: Extract<UnreadableAppliedState, { readonly reason: "newer-version" }>;
  readonly error: ReturnType<typeof appliedStateIssueError>;
}

export interface ProviderAppliedStateReadError {
  readonly providerId: ProviderId;
  readonly issue?: UnreadableAppliedState;
  readonly error: unknown;
}

export interface HostInventory {
  readonly dataRoot: string | undefined;
  readonly providerIds: ReadonlyArray<ProviderId>;
  readonly snapshots: ReadonlyArray<ProviderRuntimeSnapshot>;
  readonly appliedPlans: ReadonlyArray<AppPlanBase>;
  readonly confirmedProviderIds: ReadonlyArray<ProviderId>;
  readonly idleProviderIds: ReadonlyArray<ProviderId>;
  readonly newerVersionIssues: ReadonlyArray<AppliedStateNewerVersionRecord>;
  readonly appliedStateErrors: ReadonlyArray<ProviderAppliedStateReadError>;
  readonly ownershipErrors: ReadonlyMap<ProviderId, unknown>;
  /** Providers with recorded holdings whose runtime could not be observed. */
  readonly unobservedHoldingsFailures: ReadonlyArray<InventoryIssueRecord>;
  /** Providers that could not say whether they hold recorded resources. */
  readonly recordedOwnershipFailures: ReadonlyArray<InventoryIssueRecord>;
  readonly dataRootError: unknown | undefined;
  readonly listError: unknown | undefined;
}

const planRoot = (plan: AppPlanBase): AbsolutePath => plan.identity?.appRoot ?? plan.root;

const collectReceiptRoots = (snapshot: ProviderRuntimeSnapshot): ReadonlySet<AbsolutePath> => {
  const roots = new Set<AbsolutePath>();
  for (const service of snapshot.services) {
    if (service.appRoot !== undefined && service.labels?.[LANDO_DATA_ROOT_LABEL] === undefined) {
      roots.add(service.appRoot);
    }
  }
  for (const volume of snapshot.volumes) {
    if (volume.identity?.ownerRoot !== undefined && volume.labels?.[LANDO_DATA_ROOT_LABEL] === undefined) {
      roots.add(volume.identity.ownerRoot);
    }
  }
  return roots;
};

const dedupeAppliedPlans = (plans: ReadonlyArray<AppPlanBase>): ReadonlyArray<AppPlanBase> => {
  const seen = new Set<string>();
  const unique: AppPlanBase[] = [];
  for (const plan of plans) {
    const key = `${String(plan.provider)}\0${String(plan.id)}\0${planRoot(plan)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(plan);
  }
  return unique;
};

/**
 * Shared read-only host inventory observation across every installed
 * `RuntimeProviderRegistry` provider. Performs at most one status/runtime
 * probe per provider when the provider exposes `runtimeStatus`.
 */
export const observeHostInventory = Effect.fnUntraced(function* (
  options: {
    readonly retryCommand?: string;
    readonly journalProviders?: ReadonlySet<string>;
    readonly providerId?: ProviderId;
  } = {},
): Effect.fn.Return<HostInventory, never, RuntimeProviderRegistry | PathsService> {
  const registry = yield* RuntimeProviderRegistry;
  const retryCommand = options.retryCommand ?? "lando list";
  const journalProviders = options.journalProviders;

  const listResult = yield* registry.list.pipe(Effect.result);
  const providerIds = Result.isSuccess(listResult)
    ? listResult.success.filter((id) => options.providerId === undefined || id === options.providerId)
    : [];
  const listError = Result.isFailure(listResult) ? listResult.failure : undefined;

  const rawSnapshots: ProviderRuntimeSnapshot[] = [];
  const persistedPlans: AppPlanBase[] = [];
  const observedProviders = new Set<ProviderId>();
  const idleProviders = new Set<ProviderId>();
  const newerVersionIssues: AppliedStateNewerVersionRecord[] = [];
  const appliedStateErrors: ProviderAppliedStateReadError[] = [];
  const unobservedHoldingsFailures: InventoryIssueRecord[] = [];
  const recordedOwnershipFailures: InventoryIssueRecord[] = [];

  const providerObservations = yield* Effect.forEach(
    providerIds,
    Effect.fnUntraced(function* (id) {
      const providerAppliedStateErrors: ProviderAppliedStateReadError[] = [];
      const providerNewerVersionIssues: AppliedStateNewerVersionRecord[] = [];
      const providerPersistedPlans: AppPlanBase[] = [];
      const providerUnobservedFailures: InventoryIssueRecord[] = [];

      const state = yield* registry.appliedStateInventory(id).pipe(Effect.result);
      if (Result.isFailure(state)) {
        providerAppliedStateErrors.push({ providerId: id, error: state.failure });
      } else {
        providerPersistedPlans.push(...state.success.plans);
        for (const issue of state.success.unreadable) {
          const error = appliedStateIssueError(id, issue, retryCommand);
          if (issue.reason === "newer-version") {
            providerNewerVersionIssues.push({ providerId: id, issue, error });
          } else {
            providerAppliedStateErrors.push({ providerId: id, issue, error });
          }
        }
      }

      const ownership =
        registry.hasRecordedOwnership === undefined
          ? undefined
          : yield* registry.hasRecordedOwnership(id).pipe(Effect.result);
      const ownershipFailure =
        ownership !== undefined && Result.isFailure(ownership)
          ? providerInventoryFailure(String(id), ownership.failure)
          : undefined;

      const hasRecordedHoldings =
        (journalProviders?.has(String(id)) ?? false) ||
        Result.isFailure(state) ||
        state.success.plans.length > 0 ||
        state.success.unreadable.length > 0 ||
        (ownership !== undefined && (Result.isFailure(ownership) || ownership.success));

      const makeOutcome = (overrides?: {
        readonly snapshots?: ReadonlyArray<ProviderRuntimeSnapshot>;
        readonly observedRuntime?: boolean;
        readonly idleRuntime?: boolean;
      }) => ({
        appliedStateErrors: providerAppliedStateErrors,
        newerVersionIssues: providerNewerVersionIssues,
        persistedPlans: providerPersistedPlans,
        unobservedHoldingsFailures: providerUnobservedFailures,
        ownershipFailure,
        snapshots: overrides?.snapshots ?? ([] as ReadonlyArray<ProviderRuntimeSnapshot>),
        observedRuntime: overrides?.observedRuntime ?? false,
        idleRuntime: overrides?.idleRuntime ?? false,
      });

      const observed = yield* (registry.observeRuntime ?? Effect.succeed([])).pipe(
        Effect.provideService(TeardownProvider, id),
        Effect.result,
      );
      if (Result.isFailure(observed) && hasRecordedHoldings) {
        providerUnobservedFailures.push(providerInventoryFailure(String(id), observed.failure));
        return makeOutcome();
      }

      if (Result.isSuccess(observed)) {
        const providerSnapshots = observed.success.filter((snapshot) => snapshot.providerId === id);
        if (providerSnapshots.some((snapshot) => snapshot.runtimeObservation.state === "running")) {
          return makeOutcome({ snapshots: providerSnapshots, observedRuntime: true });
        }
        if (providerSnapshots.some((snapshot) => snapshot.runtimeObservation.state === "idle")) {
          return makeOutcome({ snapshots: providerSnapshots, idleRuntime: true });
        }
        const unavailableSnapshot = providerSnapshots.find(
          (snapshot) => snapshot.runtimeObservation.state === "unavailable",
        );
        if (unavailableSnapshot !== undefined) {
          if (hasRecordedHoldings) {
            const failure =
              unavailableSnapshot.runtimeObservation.state === "unavailable" &&
              unavailableSnapshot.runtimeObservation.error !== undefined
                ? unavailableSnapshot.runtimeObservation.error
                : unobservedRuntimeError(id, retryCommand);
            providerUnobservedFailures.push(providerInventoryFailure(String(id), failure));
          }
          return makeOutcome({ snapshots: providerSnapshots });
        }

        const status = yield* registry.select(id).pipe(
          Effect.flatMap((provider) => provider.getStatus),
          Effect.result,
        );
        if (Result.isFailure(status)) {
          if (hasRecordedHoldings)
            providerUnobservedFailures.push(providerInventoryFailure(String(id), status.failure));
          return makeOutcome({ snapshots: providerSnapshots });
        }
        if (status.success.state === "idle") {
          return makeOutcome({ snapshots: providerSnapshots, idleRuntime: true });
        }
        if (hasRecordedHoldings) {
          providerUnobservedFailures.push(
            providerInventoryFailure(String(id), unobservedRuntimeError(id, retryCommand)),
          );
        }
        return makeOutcome({ snapshots: providerSnapshots });
      }

      const status = yield* registry.select(id).pipe(
        Effect.flatMap((provider) => provider.getStatus),
        Effect.result,
      );
      if (Result.isFailure(status)) {
        if (hasRecordedHoldings)
          providerUnobservedFailures.push(providerInventoryFailure(String(id), status.failure));
        return makeOutcome();
      }
      if (status.success.state === "idle") {
        return makeOutcome({ idleRuntime: true });
      }
      providerUnobservedFailures.push(providerInventoryFailure(String(id), observed.failure));
      return makeOutcome();
    }),
    { concurrency: "unbounded" },
  );

  for (const [index, id] of providerIds.entries()) {
    const observation = providerObservations[index];
    if (observation === undefined) continue;
    appliedStateErrors.push(...observation.appliedStateErrors);
    newerVersionIssues.push(...observation.newerVersionIssues);
    persistedPlans.push(...observation.persistedPlans);
    rawSnapshots.push(...observation.snapshots);
    unobservedHoldingsFailures.push(...observation.unobservedHoldingsFailures);
    if (observation.ownershipFailure !== undefined)
      recordedOwnershipFailures.push(observation.ownershipFailure);
    if (observation.observedRuntime) observedProviders.add(id);
    if (observation.idleRuntime) idleProviders.add(id);
  }

  const scope = yield* Effect.result(currentDataRoot);
  const dataRoot = Result.isSuccess(scope) ? scope.success : undefined;
  const ownershipErrors = new Map<ProviderId, unknown>();

  const scopedSnapshots =
    dataRoot === undefined
      ? []
      : yield* Effect.forEach(
          rawSnapshots,
          (snapshot) =>
            Effect.gen(function* () {
              const roots = collectReceiptRoots(snapshot);
              const receipts: AdoptionReceipt[] = [];
              let firstError: { readonly hasError: boolean; readonly error?: unknown } = { hasError: false };
              for (const root of roots) {
                const summary = yield* (
                  registry.resourceOwnership?.(snapshot.providerId, root) ?? Effect.succeed(undefined)
                ).pipe(
                  Effect.catch((error) => {
                    if (!firstError.hasError) firstError = { hasError: true, error };
                    return Effect.succeed(undefined);
                  }),
                );
                if (summary !== undefined) receipts.push(...adoptionReceiptsFromSummary(summary));
              }
              return {
                snapshot: scopeRuntimeSnapshot(snapshot, dataRoot, receipts),
                ...(firstError.hasError
                  ? { ownershipError: { providerId: snapshot.providerId, error: firstError.error } }
                  : {}),
              };
            }),
          { concurrency: "unbounded" },
        );

  const snapshots: ProviderRuntimeSnapshot[] = [];
  for (const entry of scopedSnapshots) {
    snapshots.push(entry.snapshot);
    if (entry.ownershipError !== undefined && !ownershipErrors.has(entry.ownershipError.providerId)) {
      ownershipErrors.set(entry.ownershipError.providerId, entry.ownershipError.error);
    }
  }

  const localPersistedPlans =
    dataRoot === undefined ? [] : persistedPlans.filter((plan) => localAppliedRecord(plan, dataRoot));
  const appliedPlans = dedupeAppliedPlans([
    ...localPersistedPlans,
    ...snapshots.flatMap((snapshot) => snapshot.appliedPlans),
  ]);

  const hasScopedEvidence = (id: ProviderId) => dataRoot !== undefined && !ownershipErrors.has(id);

  return {
    dataRoot,
    providerIds,
    snapshots,
    appliedPlans,
    confirmedProviderIds: [...observedProviders].filter(hasScopedEvidence),
    idleProviderIds: [...idleProviders].filter((id) => !observedProviders.has(id) && hasScopedEvidence(id)),
    newerVersionIssues,
    appliedStateErrors,
    ownershipErrors,
    unobservedHoldingsFailures,
    recordedOwnershipFailures,
    dataRootError: Result.isFailure(scope) ? scope.failure : undefined,
    listError,
  };
});

/**
 * Deduplicates service rows reported by multiple providers sharing one container daemon
 * (identical `containerId`), preferring the provider that owns the app's applied plan
 * and otherwise matching `dev.lando.provider`.
 */
export const deduplicateObservedServices = (
  snapshots: readonly ProviderRuntimeSnapshot[],
  appliedPlans: readonly AppPlanBase[],
): ReadonlyArray<ServiceRuntimeInfo> => {
  const planned = new Set(
    appliedPlans.map((plan) => `${String(plan.provider)}\0${String(plan.id)}\0${planRoot(plan)}`),
  );
  const serviceMatchesPlan = (service: ServiceRuntimeInfo) =>
    service.appRoot !== undefined &&
    planned.has(`${String(service.providerId)}\0${String(service.app)}\0${service.appRoot}`);

  const unkeyed: ServiceRuntimeInfo[] = [];
  const byContainerId = new Map<string, ServiceRuntimeInfo[]>();
  for (const snapshot of snapshots) {
    for (const service of snapshot.services) {
      if (service.containerId === undefined) {
        unkeyed.push(service);
        continue;
      }
      const group = byContainerId.get(service.containerId);
      if (group === undefined) byContainerId.set(service.containerId, [service]);
      else group.push(service);
    }
  }

  const deduped = [...byContainerId.values()].flatMap((group) => {
    const planOwner = group.find(serviceMatchesPlan);
    if (planOwner !== undefined) return [planOwner];
    const labelOwner = group.find(
      (service) => service.labels?.[PROVIDER_LABEL] === String(service.providerId),
    );
    if (labelOwner !== undefined) return [labelOwner];
    const first = group[0];
    return first === undefined ? [] : [first];
  });

  return [...unkeyed, ...deduped];
};

export const serviceEffectiveProviderId = (
  service: ServiceRuntimeInfo,
  appliedPlans: readonly AppPlanBase[],
): ProviderId => {
  const planOwner = appliedPlans.some(
    (plan) =>
      plan.provider === service.providerId &&
      plan.id === service.app &&
      service.appRoot !== undefined &&
      planRoot(plan) === service.appRoot,
  );
  if (planOwner) return service.providerId;
  const labelProvider = service.labels?.[PROVIDER_LABEL];
  return labelProvider !== undefined && labelProvider.length > 0
    ? ProviderId.make(labelProvider)
    : service.providerId;
};

export const volumeEffectiveProviderId = (volume: VolumeInfo, fallbackProviderId: ProviderId): ProviderId => {
  const labelProvider = volume.labels?.[PROVIDER_LABEL];
  return labelProvider !== undefined && labelProvider.length > 0
    ? ProviderId.make(labelProvider)
    : fallbackProviderId;
};
