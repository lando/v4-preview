import { hasExactVolumeTeardown } from "@lando/container-runtime/provider-assembly";
import { ensureConsistentRoot } from "@lando/landofile/service";
import { AppResolveError, FileSyncStartError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type AppPlanBase,
  type ContainerBringDownReceipt,
  type OwnedResourcesCleanupResult,
  type ServiceShutdownObservation,
  type VolumeRemovalCounts,
  addVolumeRemovalCounts,
  noVolumesRemoved,
  planDataId,
} from "@lando/sdk/schema";
import { EventService, FileSyncEngine, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { quoteYamlScalar } from "@lando/sdk/yaml";
import { DateTime, Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { leavesContainers } from "../lifecycle/app-records.ts";
import { cachePolicyForTeardown, withPlanVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { readJournal } from "./accelerated-start-journal.ts";
import { prepareDestroyFileSync } from "./destroy-file-sync.ts";
import { cleanupAppWorkers } from "./destroy-provider.ts";
import {
  acquireFileSyncEngine,
  requireFileSyncProvider,
  validateDesiredFileSyncEngine,
} from "./file-sync-acquire.ts";
import { fileSyncBundle } from "./file-sync-bundle.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";
import { markStartMutation } from "./start-incomplete-notice.ts";
import { servicesTakenDown, withContainerReceipts } from "./stop-receipts.ts";
import { markUpgradeTeardown } from "./upgrade-teardown-boundary.ts";

export type RetirementReceipt = {
  readonly appIds: readonly string[];
  readonly servicesRemoved: readonly string[];
  readonly containers?: readonly ContainerBringDownReceipt[];
  readonly volumesRemoved: VolumeRemovalCounts;
  readonly skipped?: OwnedResourcesCleanupResult["skipped"];
  readonly shutdownObservations?: readonly ServiceShutdownObservation[];
};

export const validateSelectedRename = (
  target: ResolvedAppTarget,
  superseded: readonly AppPlanBase[],
  selected: boolean,
) =>
  selected && superseded.length > 0
    ? Effect.fail(
        new AppResolveError({
          reason: "mismatch",
          detail: "applied-state",
          message: `App folder ${target.root} has an earlier name: ${superseded.map((plan) => plan.name).join(", ")}. Selected services cannot reconcile a rename.`,
          remediation: "Run `lando start` or whole-app `lando rebuild` first.",
        }),
      )
    : Effect.void;

/** A rename cannot retire an app whose accelerated start is unfinished. Only reads. */
export const refuseUnfinishedRename = Effect.fnUntraced(function* (
  app: ResolvedAppTarget["app"],
  superseded: readonly AppPlanBase[],
) {
  if (superseded.length === 0) return;
  // Read the root-keyed record without validating it against the desired name's plan.
  const { pending, path } = yield* readJournal(app);
  if (pending === null || pending.phase === "completed") return;
  const recorded = superseded.find((plan) => plan.id === pending.appId);
  return yield* new FileSyncStartError({
    engineId: pending.engineId,
    message: `App ${pending.appId} has an unfinished accelerated start in ${pending.appRoot}; rename cannot retire its realization.`,
    remediation: `${recorded === undefined ? `Restore the original authored name of app id ${pending.appId}` : `Restore name: ${quoteYamlScalar(recorded.name)}`} and its recorded provider and mount settings, then run \`lando start\` in ${pending.appRoot} to finish the recorded app before renaming. Journal: \`${path}\`.`,
    cause: {
      appId: pending.appId,
      appRoot: pending.appRoot,
      ...(recorded === undefined ? {} : { appName: recorded.name }),
    },
  });
});

/** Runs under the root mutation lock, before acquiring any desired-plan volume locks. */
export const prepareSupersededRealizations = Effect.fn("AppOperation.prepareSupersededRealizations")(
  function* (
    target: ResolvedAppTarget,
    superseded: readonly AppPlanBase[],
    execution: {
      readonly provider: RuntimeProviderShape;
      readonly selectedServices?: boolean;
      readonly volumes?: boolean;
      readonly purgeCaches?: boolean;
      readonly narration?: "launch" | "teardown";
    },
  ) {
    if (superseded.length === 0) return Effect.succeed<RetirementReceipt | undefined>(undefined);
    yield* validateSelectedRename(target, superseded, execution.selectedServices === true);
    yield* refuseUnfinishedRename(target.app, superseded);
    const { provider } = execution;
    yield* validateDesiredFileSyncEngine(target.plan);
    yield* requireFileSyncProvider(yield* fileSyncBundle(target.plan), provider);
    const stateStore = yield* StateStore;
    const events = yield* EventService;
    const prepared = yield* Effect.forEach(
      superseded,
      Effect.fnUntraced(function* (old) {
        const app = { kind: "user" as const, id: old.id, root: old.root };
        const inspected =
          provider.inspectAppliedFileSync === undefined
            ? undefined
            : yield* provider.inspectAppliedFileSync(old);
        const prepare = prepareDestroyFileSync(
          { phase: "applied", app, root: old.root, plan: old },
          provider,
        );
        const disposal =
          inspected?.status === "accelerated"
            ? yield* prepare.pipe(
                Effect.provideService(FileSyncEngine, yield* acquireFileSyncEngine(inspected.engineId)),
              )
            : yield* prepare;
        return { old, app, disposal };
      }),
    );
    const context = yield* Effect.context<
      | Effect.Services<Effect.Success<ReturnType<typeof prepareDestroyFileSync>>["dispose" | "forget"]>
      | Effect.Services<ReturnType<typeof cleanupAppWorkers>>
    >();
    return Effect.gen(function* () {
      yield* ensureConsistentRoot(String(target.root));
      yield* markStartMutation(target.plan);
      const servicesRemoved = new Set<string>();
      let volumesRemoved: VolumeRemovalCounts = { ...noVolumesRemoved };
      const observations: Array<readonly ServiceShutdownObservation[] | undefined> = [];
      const receipts: Array<readonly ContainerBringDownReceipt[] | undefined> = [];
      const skipped: NonNullable<OwnedResourcesCleanupResult["skipped"]>[number][] = [];
      for (const { old, app, disposal } of prepared) {
        const body = Effect.gen(function* () {
          const retainedWriters = yield* disposal.quiesceRetained;
          observations.push(retainedWriters.shutdownObservations);
          receipts.push(retainedWriters.containers);
          for (const service of servicesTakenDown(retainedWriters.containers)) servicesRemoved.add(service);
          const quiesced = yield* disposal.dispose;
          observations.push(quiesced.shutdownObservations);
          receipts.push(quiesced.containers);
          yield* markUpgradeTeardown(old.id);
          yield* cleanupAppWorkers(app, "retire");
          const outcome = yield* provider.bringDown(
            { app: old.id, plan: old },
            {
              containers: "remove",
              volumes: execution.volumes === true,
              purgeCaches: execution.purgeCaches === true,
              removeState: true,
            },
          );
          observations.push(outcome.shutdownObservations);
          if ("containers" in outcome) receipts.push(outcome.containers);
          switch (outcome.kind) {
            case "removed":
              skipped.push(...(outcome.skipped ?? []));
              for (const service of Object.values(old.services).reverse()) servicesRemoved.add(service.name);
              volumesRemoved = addVolumeRemovalCounts(volumesRemoved, outcome.volumesRemoved);
              break;
            case "stopped":
            case "no-op":
              break;
            default: {
              const unreachable: never = outcome;
              return unreachable;
            }
          }
          yield* disposal.complete;
          if (outcome.kind !== "removed" || !leavesContainers(outcome.skipped)) yield* disposal.forget;
          const carriesData = planDataId(old) === planDataId(target.plan);
          const retained = carriesData
            ? []
            : old.stores
                .filter((store) => store.kind === "data" && store.scope !== "global")
                .map((store) => store.name);
          yield* events.publish(
            MessageInfoEvent.make({
              body:
                execution.narration === "teardown"
                  ? `Retired ${old.name}: ${outcome.kind === "removed" ? "removed its containers and networks" : "no runtime resources remained"}; ${outcome.kind === "removed" && outcome.volumesRemoved.data > 0 ? "removed its named data volumes" : "kept its named data volumes"}${outcome.kind === "removed" && outcome.volumesRemoved.cache > 0 ? " and removed its cache volumes" : ""}.`
                  : carriesData
                    ? `${old.name} is now ${target.plan.name}: removed the containers and networks of ${old.name}. Its data carries over to ${target.plan.name}.`
                    : `${old.name} is now ${target.plan.name}: removed the containers and networks of ${old.name} and kept its named volumes: ${retained.length === 0 ? "none" : retained.join(", ")}.`,
              timestamp: DateTime.nowUnsafe(),
            }),
          );
        });
        if (hasExactVolumeTeardown(provider) && (execution.volumes || execution.purgeCaches)) {
          yield* body.pipe(Effect.provideService(StateStore, stateStore));
        } else {
          yield* withPlanVolumeCoordination({
            plan: old,
            provider,
            stateStore,
            cachePolicy: cachePolicyForTeardown(execution),
            body: () => body,
          });
        }
      }
      return withShutdownObservations(
        withContainerReceipts(
          {
            appIds: superseded.map((plan) => plan.id),
            servicesRemoved: [...servicesRemoved],
            volumesRemoved,
            ...(skipped.length === 0 ? {} : { skipped }),
          },
          ...receipts,
        ),
        ...observations,
      ) satisfies RetirementReceipt;
    }).pipe(Effect.provide(context));
  },
);

export const retireSupersededRealizations = Effect.fn("AppOperation.retireSupersededRealizations")(
  (...args: Parameters<typeof prepareSupersededRealizations>) =>
    prepareSupersededRealizations(...args).pipe(Effect.flatten),
);
