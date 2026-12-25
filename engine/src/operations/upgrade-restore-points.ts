import { annotateFailureContext } from "@lando/sdk/command-result";
import type {
  EventError,
  ServiceDataVersionError,
  ServiceRestorePointError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import type { AppPlanBase, ServiceName, SnapshotHandle, SnapshotId } from "@lando/sdk/schema";
import { DataMover, EventService, StateStore } from "@lando/sdk/services";
import { makeTaskTree, runWithTaskTree } from "@lando/sdk/task-progress";
import { DateTime, Effect, Exit, Option } from "effect";
import { mergeFailure, runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import type { ReturningServices } from "../lifecycle/interrupted-restores.ts";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { registerBuildRedaction } from "../services/build-redaction.ts";
import { withPrefetchedSourceArtifacts } from "../services/source-artifact.ts";
import type { DataUpgrade, OfflineDataVersionCheck } from "./data-version-types.ts";
import { resolveOfflineDataVersions } from "./offline-data-version-check.ts";
import { decideOfflineVolumeCapture } from "./upgrade-offline-capture.ts";
import { restoreCommand, warnDatabaseVersionUnverified } from "./upgrade-restore-remediation.ts";
import { type CaptureContext, type CaptureDecision, VolumeReplacedError } from "./upgrade-snapshot-write.ts";
import { UpgradeTeardown } from "./upgrade-teardown-boundary.ts";
import { decideContainerCapture } from "./upgrade-volume-capture.ts";

export type PrepareUpgrade = Effect.Effect<
  void,
  EventError | ServiceDataVersionError | ServiceRestorePointError | VolumeOperationError,
  EventService
>;

export type DataVersionTransition = Pick<DataUpgrade, "service" | "label" | "from" | "to"> & {
  readonly restorePoint: SnapshotId | undefined;
};

export const withUpgradeRestorePoints =
  (input: {
    readonly plan: AppPlanBase;
    readonly desiredPlan: AppPlanBase;
    readonly provider: PreparedRuntimeProvider;
    readonly upgrades: readonly DataUpgrade[];
    readonly offlineChecks: readonly OfflineDataVersionCheck[];
    readonly noSnapshot: boolean | undefined;
    readonly refresh: boolean;
    readonly returning: ReturningServices;
  }) =>
  <A, E, R>(
    body: (preparation: {
      readonly prepareUpgrade: PrepareUpgrade;
      /** The transitions that apply, from capture's final decisions once it has run. */
      readonly changes: () => readonly DataVersionTransition[];
      /** Admitted upgrades across running containers and offline volume checks; absent locked volumes are dropped. */
      readonly upgrades: readonly DataUpgrade[];
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.fn("AppActivation.withUpgradeRestorePoints")(function* () {
      const unverified = new Set<ServiceName>();
      const warnedUnverified = new Set<ServiceName>();
      // Only an explicit absence under the held lock suppresses upgrade handling: a missing
      // locator, a failed observation, or a provider that cannot locate keeps today's behavior.
      const absentStores = new Set<string>();
      for (const upgrade of input.upgrades) {
        const locator = yield* coordinatedVolume(upgrade.appliedPlan ?? input.plan, upgrade.store);
        if (locator?.presence === "absent") absentStores.add(upgrade.store);
      }
      const runningUpgrades = input.upgrades.filter(({ store }) => !absentStores.has(store));
      const stateStore = yield* StateStore;
      const offlineUpgrades = yield* resolveOfflineDataVersions({
        plan: input.plan,
        provider: input.provider,
        stateStore,
        returning: input.returning,
        checks: input.offlineChecks,
        warnedUnverified,
      });
      // One per service. An upgrade of a volume Lando proved beats one only an applied plan records.
      const chosen = new Map<ServiceName, DataUpgrade>();
      for (const upgrade of [...runningUpgrades, ...offlineUpgrades]) {
        const current = chosen.get(upgrade.service);
        if (
          current === undefined ||
          (current.admittedGeneration === undefined && upgrade.admittedGeneration !== undefined)
        )
          chosen.set(upgrade.service, upgrade);
      }
      const upgrades: readonly DataUpgrade[] = [...chosen.values()];
      const handles = new Map<ServiceName, SnapshotHandle>();
      const applicable = new Map(upgrades.map((upgrade) => [upgrade.service, upgrade]));
      const changes = () =>
        [...applicable.values()].map(({ service, label, from, to }) => ({
          service,
          label,
          from,
          to,
          restorePoint: handles.get(service)?.id,
        }));
      if (upgrades.length === 0) return yield* body({ prepareUpgrade: Effect.void, changes, upgrades });
      const copy = input.noSnapshot !== true;
      const mover = copy ? Option.getOrUndefined(yield* Effect.serviceOption(DataMover)) : undefined;
      const events = yield* EventService;
      const notice = (body: string) =>
        DateTime.now.pipe(
          Effect.flatMap((timestamp) => events.publish(MessageInfoEvent.make({ body, timestamp }))),
        );
      const discarded = new Set<SnapshotId>();
      const context: CaptureContext = {
        plan: input.plan,
        desiredPlan: input.desiredPlan,
        provider: input.provider,
        stateStore,
        returning: input.returning,
        mover,
        undos: [],
        handles,
        discarded,
        warnedUnverified,
      };
      const decide = (
        upgrade: DataUpgrade,
      ): Effect.Effect<
        CaptureDecision | undefined,
        EventError | ServiceDataVersionError | ServiceRestorePointError | VolumeOperationError,
        EventService
      > => {
        const decision =
          upgrade.kind === "container"
            ? decideContainerCapture(context, upgrade)
            : decideOfflineVolumeCapture(context, upgrade);
        if (mover !== undefined) return decision;
        // Without a copy to protect, only incompatible data or another volume stops the change.
        return decision.pipe(
          Effect.catchTag("ServiceRestorePointError", (error) =>
            error instanceof VolumeReplacedError
              ? Effect.fail(error)
              : warnDatabaseVersionUnverified(
                  upgrade.service,
                  "its data could not be read right before the change",
                  warnedUnverified,
                ).pipe(Effect.as(undefined)),
          ),
        );
      };
      const capture = Effect.gen(function* () {
        const ready: Array<Extract<CaptureDecision, { readonly kind: "upgrade" }>> = [];
        for (const upgrade of upgrades) {
          const decision = yield* decide(upgrade);
          if (decision === undefined) continue;
          if (decision.kind === "no-upgrade") {
            applicable.delete(upgrade.service);
            continue;
          }
          applicable.set(upgrade.service, decision.upgrade);
          if (!decision.verified) unverified.add(upgrade.service);
          ready.push(decision);
        }
        if (mover === undefined) {
          if (copy)
            for (const service of applicable.keys())
              yield* notice(`No restore point was saved for ${service}: the data mover is unavailable.`);
          return;
        }
        if (ready.length === 0) return;
        yield* notice(
          "The database stays offline while Lando copies its data. Allow free disk space about the size of its volume.",
        );
        const tree = makeTaskTree(events, {
          parentId: `upgrade-restore-point:${input.plan.id}`,
          label: `Save database upgrade restore points for ${input.plan.name}`,
          children: ready.map(({ upgrade }) => ({ id: upgrade.service, label: `Save ${upgrade.service}` })),
          prefixChildIds: true,
        });
        yield* runWithTaskTree(
          tree,
          (active) =>
            Effect.gen(function* () {
              for (const { upgrade, write } of ready) {
                const { service, label, to } = upgrade;
                yield* notice(`Saving a restore point of ${service} before moving to ${label} ${to}…`);
                yield* active.startTask(service);
                const handle = yield* write(mover);
                yield* notice(`Saved restore point ${handle.id} for ${service}.`);
                yield* active.completeTask(service);
              }
            }),
          {
            success: () => "Database restore points saved",
            failure: "Database restore point capture failed",
            interrupt: "Database restore point capture interrupted",
          },
        );
      });
      const prepareUpgrade = yield* Effect.cached(capture);
      const activation = Effect.suspend(() => body({ prepareUpgrade, changes, upgrades }));
      const settle = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(restore(activation));
          if (Exit.isSuccess(exit)) return exit.value;
          const cleanup = yield* Effect.exit(
            runAllAndMergeFailures(
              context.undos.toReversed().map((undo) =>
                Effect.gen(function* () {
                  const message = yield* undo;
                  if (message !== undefined) yield* notice(message).pipe(Effect.ignoreCause);
                }),
              ),
            ),
          );
          const cause = Exit.isFailure(cleanup)
            ? mergeFailure(exit.cause, cleanup.cause, "rollback")
            : exit.cause;
          const retained = [...handles.values()].flatMap(({ id }) => (discarded.has(id) ? [] : [id]));
          return yield* Effect.failCause(
            handles.size === 0
              ? cause
              : annotateFailureContext(cause, {
                  ...(retained.length === 0 ? {} : { restorePointIds: retained }),
                  ...(discarded.size === 0 ? {} : { discardedRestorePointIds: [...discarded] }),
                }),
          );
        }),
      ).pipe(Effect.provideService(UpgradeTeardown, new Set()));
      const result = input.provider.capabilities.artifactPull
        ? yield* withPrefetchedSourceArtifacts(
            {
              provider: input.provider,
              services: Object.values(input.plan.services).filter(({ name }) =>
                upgrades.some(({ service }) => service === name),
              ),
              options: {
                refresh: input.refresh,
                events,
                stateStore,
                redactor: (yield* registerBuildRedaction(input.plan)).redactor,
              },
            },
            settle,
          )
        : yield* settle;
      for (const [service, { id }] of handles) {
        yield* notice(
          unverified.has(service)
            ? `Restore point ${id} is available for ${service}, but its data series could not be verified. Check the series independently before using \`${restoreCommand(id, service)} --any-series\`.`
            : `Restore point ${id} is available for ${service}. To roll back, set the original database version, run \`${restoreCommand(id, service)}\`, then run \`lando start\`.`,
        );
      }
      return result;
    });
