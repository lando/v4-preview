import { SCRATCH_LABEL } from "@lando/container-runtime/labels";
import { AppResolveError, ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import {
  GlobalAppService,
  type ProviderRuntimeSnapshot,
  ScratchAppService,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { globalObserveProviderId } from "../global-app/placement.ts";
import { matchesAppPlanIdentity } from "../providers/app-plan-identity.ts";
import { readAcceleratedStartInventory } from "./accelerated-start-inventory.ts";
import { digest } from "./accelerated-start-record.ts";
import { appRootIdentityKey } from "./app-root-identity.ts";
import { type InventoryIssueRecord, observeHostInventory } from "./host-inventory.ts";
import { providerInventoryFailure } from "./poweroff-failures.ts";

type InventoryFailure = {
  readonly kind: "user" | "scratch";
  readonly appId: string;
  readonly appRoot: string;
  readonly providerId: string;
  readonly error: unknown;
};
type UserTarget = {
  readonly providerId: ProviderId;
  readonly appRoot: AbsolutePath;
  readonly appId: AppId;
};
/** One provider's view of a running app, with the containers it reported for that app. */
type ObservedUserTarget = UserTarget & { readonly containers: Set<string> };
type ScratchTarget = {
  readonly id: string;
  readonly appRoot: AbsolutePath;
  readonly providerId: ProviderId;
  /** When it was registered; absent for a container whose registry entry is gone. */
  readonly created?: string;
};
type JournalRecord = Effect.Success<ReturnType<typeof readAcceleratedStartInventory>>["records"][number];

const QUIESCENT_SERVICE_STATUSES: ReadonlySet<ServiceRuntimeInfo["status"]> = new Set([
  "absent",
  "exited",
  "dead",
]);

const userTargetKey = (providerId: ProviderId, appRoot: AbsolutePath): string =>
  `${String(providerId)}\0${appRoot}`;

/**
 * Providers that reach the same engine report the same containers, so every observed app is one
 * target, named by the provider that holds its applied plan. Without a common container the views
 * are different realizations of the same app root on different engines, and both must be stopped.
 */
const mergeDuplicateObservations = (
  observed: ReadonlyArray<ObservedUserTarget>,
  ownsPlan: (target: UserTarget) => boolean,
): ReadonlyArray<ObservedUserTarget> => {
  const byApp = new Map<string, ObservedUserTarget[]>();
  for (const target of observed) {
    const key = `${String(target.appId)}\0${target.appRoot}`;
    const group = byApp.get(key);
    if (group === undefined) byApp.set(key, [target]);
    else group.push(target);
  }
  const sameRuntime = (left: ObservedUserTarget, right: ObservedUserTarget) =>
    left.providerId !== right.providerId &&
    [...left.containers].some((container) => right.containers.has(container));
  return [...byApp.values()].flatMap((group) => {
    const clusters: ObservedUserTarget[][] = [];
    for (const target of group) {
      const cluster = clusters.find((members) => members.some((member) => sameRuntime(member, target)));
      if (cluster === undefined) clusters.push([target]);
      else cluster.push(target);
    }
    return clusters.flatMap((cluster) => {
      const owner = cluster.find((member) => ownsPlan(member)) ?? cluster[0];
      return owner === undefined ? [] : [owner];
    });
  });
};

export const deriveRunningTargets = (
  snapshots: readonly ProviderRuntimeSnapshot[],
  journalRecords: readonly JournalRecord[],
) => {
  const failures: InventoryFailure[] = [];
  const observed = new Map<string, ObservedUserTarget>();
  const scratchObserved = new Map<string, ScratchTarget>();
  for (const snapshot of snapshots) {
    for (const service of snapshot.services) {
      if (service.app === "global") continue;
      if (QUIESCENT_SERVICE_STATUSES.has(service.status)) continue;
      if (service.labels?.[SCRATCH_LABEL] === "TRUE") {
        scratchObserved.set(String(service.app), {
          id: String(service.app),
          appRoot: service.appRoot ?? AbsolutePath.make(""),
          providerId: service.providerId,
        });
        continue;
      }
      if (service.appRoot === undefined) {
        failures.push({
          kind: "user",
          appId: String(service.app),
          appRoot: "",
          providerId: String(service.providerId),
          error: new AppResolveError({
            reason: "missing-root",
            detail: "container-root",
            message: `The container for ${service.app}/${service.service} has no proven app root.`,
            remediation:
              "Restore the container's app-root label or remove it through its owning provider, then retry `lando poweroff`.",
          }),
        });
        continue;
      }
      const key = userTargetKey(service.providerId, service.appRoot);
      const existing = observed.get(key);
      if (existing === undefined)
        observed.set(key, {
          providerId: service.providerId,
          appRoot: service.appRoot,
          appId: service.app,
          containers: new Set(service.containerId === undefined ? [] : [service.containerId]),
        });
      else if (service.containerId !== undefined) existing.containers.add(service.containerId);
    }
  }

  const plannedApps = new Set(
    snapshots.flatMap((snapshot) =>
      snapshot.appliedPlans.map(
        (plan) => `${String(plan.provider)}\0${String(plan.id)}\0${plan.identity?.appRoot ?? plan.root}`,
      ),
    ),
  );
  const userTargets = new Map<string, UserTarget>();
  for (const target of mergeDuplicateObservations([...observed.values()], (candidate) =>
    plannedApps.has(`${String(candidate.providerId)}\0${String(candidate.appId)}\0${candidate.appRoot}`),
  ))
    userTargets.set(userTargetKey(target.providerId, target.appRoot), {
      providerId: target.providerId,
      appRoot: target.appRoot,
      appId: target.appId,
    });

  for (const journal of journalRecords) {
    if (journal.appId === "global") continue;
    const ref = {
      kind: "user" as const,
      id: AppId.make(journal.appId),
      root: AbsolutePath.make(journal.appRoot),
    };
    // The filename binds app kind and root; scratch journals never contribute a user target.
    if (!journal.path.endsWith(`${digest(appRootIdentityKey(ref, journal.appRoot))}.json`)) continue;
    const providerId = ProviderId.make(journal.providerId);
    const key = userTargetKey(providerId, ref.root);
    if (!userTargets.has(key)) userTargets.set(key, { providerId, appRoot: ref.root, appId: ref.id });
  }
  return { userTargets, scratchObserved, failures };
};

const readScratchTargets = Effect.fnUntraced(function* (scratchObserved: ReadonlyMap<string, ScratchTarget>) {
  const scratches = yield* ScratchAppService;
  const scratchList = yield* scratches.list().pipe(Effect.result);
  const scratchTargets = new Map(scratchObserved);
  const failures: InventoryFailure[] = [];
  if (Result.isSuccess(scratchList)) {
    for (const summary of scratchList.success) {
      scratchTargets.set(summary.id, {
        ...(scratchTargets.get(summary.id) ?? {
          id: summary.id,
          appRoot: summary.app.root,
          providerId: ProviderId.make("lando"),
        }),
        created: summary.created,
      });
    }
  } else {
    failures.push({
      kind: "scratch",
      appId: "scratch",
      appRoot: "",
      providerId: "lando",
      error: scratchList.failure,
    });
  }
  return { scratchTargets, failures };
});

const resolveGlobalStopTarget = Effect.fnUntraced(function* (snapshots: readonly ProviderRuntimeSnapshot[]) {
  const providerId = yield* globalObserveProviderId;
  const selected = snapshots.filter((snapshot) => snapshot.providerId === providerId);
  const observedRoots = selected.flatMap(({ services }) =>
    services.flatMap((service) =>
      service.app === "global" &&
      service.providerId === providerId &&
      service.labels?.[SCRATCH_LABEL] !== "TRUE" &&
      service.appRoot !== undefined
        ? [service.appRoot]
        : [],
    ),
  );
  const roots = [
    ...new Set(
      observedRoots.length > 0
        ? observedRoots
        : selected.flatMap(({ appliedPlans }) =>
            appliedPlans.flatMap((plan) =>
              plan.id === "global" &&
              plan.provider === providerId &&
              matchesAppPlanIdentity(plan, { kind: "global", id: "global" })
                ? [plan.root]
                : [],
            ),
          ),
    ),
  ].sort();
  if (roots.length > 1) {
    return yield* new AppResolveError({
      reason: "ambiguous",
      detail: "provider-resources",
      message: `The global app on ${providerId} has multiple discovered roots: ${roots.join(", ")}.`,
      remediation: "Resolve the conflicting global app roots on the provider, then retry `lando poweroff`.",
    });
  }
  const root = roots[0];
  if (root !== undefined) return { root, providerId };
  const app = yield* GlobalAppService;
  return { root: (yield* app.paths).root, providerId };
});

export const readRunningInventory = Effect.fnUntraced(function* () {
  const journalRead = yield* readAcceleratedStartInventory(false).pipe(Effect.result);
  const journalRecords = Result.isSuccess(journalRead) ? journalRead.success.records : [];
  const inventory = yield* observeHostInventory({
    retryCommand: "lando poweroff",
    journalProviders: new Set(journalRecords.map((journal) => journal.providerId)),
  });

  const failures: InventoryIssueRecord[] = [];
  if (inventory.listError !== undefined) {
    failures.push(providerInventoryFailure("providers", inventory.listError));
  }
  for (const item of inventory.appliedStateErrors) {
    failures.push(providerInventoryFailure(String(item.providerId), item.error));
  }
  for (const item of inventory.newerVersionIssues) {
    failures.push(providerInventoryFailure(String(item.providerId), item.error));
  }
  failures.push(...inventory.recordedOwnershipFailures, ...inventory.unobservedHoldingsFailures);
  if (Result.isFailure(journalRead)) failures.push(providerInventoryFailure("journals", journalRead.failure));
  else {
    for (const unreadable of journalRead.success.unreadable)
      failures.push({
        kind: "user",
        appId: unreadable.path,
        appRoot: "",
        providerId: "journals",
        error: new ProviderUnavailableError({
          providerId: "journals",
          operation: "accelerated-start-journal",
          message: `The accelerated-start journal ${unreadable.path} could not be read (${unreadable._tag}): ${unreadable.message}`,
          remediation: unreadable.remediation,
        }),
      });
  }
  if (inventory.dataRootError !== undefined) {
    failures.push(providerInventoryFailure("data-root", inventory.dataRootError));
  }
  for (const [providerId, error] of inventory.ownershipErrors) {
    failures.push(providerInventoryFailure(providerId, error));
  }

  const targets = deriveRunningTargets(inventory.snapshots, journalRecords);
  return {
    userTargets: targets.userTargets,
    failures: [...failures, ...targets.failures],
    resolveGlobalTarget: resolveGlobalStopTarget(inventory.snapshots),
    // User stop hooks can change the scratch list before poweroff reaches that phase.
    readScratch: readScratchTargets(targets.scratchObserved),
  };
});
