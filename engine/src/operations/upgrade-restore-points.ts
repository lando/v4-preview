import { isProducedArtifact, sourceImagePull } from "@lando/container-runtime/image-ensure";
import { annotateFailureContext } from "@lando/sdk/command-result";
import type {
  EventError,
  ServiceDataMigrationError,
  ServiceDataVersionError,
  ServiceRestorePointError,
} from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type AppPlan,
  type AppPlanBase,
  type ServiceDataVersion,
  type ServiceName,
  type ServicePlan,
  type SnapshotHandle,
  type SnapshotId,
  stampDataVersionImage,
} from "@lando/sdk/schema";
import {
  DataMover,
  type EnvironmentValueResolverSession,
  EventService,
  type ProviderError,
  StateStore,
} from "@lando/sdk/services";
import { makeTaskTree, runWithTaskTree } from "@lando/sdk/task-progress";
import { databaseMigrationUnsettled, settleDatabaseMigration } from "@lando/state-store/database-migration";
import { DateTime, Effect, Exit, Option } from "effect";
import { mergeFailure, runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import type { ReturningServices } from "../lifecycle/interrupted-restores.ts";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { OperationImagesRef } from "../services/operation-images.ts";
import { findSourceImage, isPinned } from "../services/source-artifact.ts";
import {
  type MigratingUpgrade,
  isMigrating,
  migrateDatabase,
  movedDataNotice,
  prepareOldImage,
  requireNoMigrationHelper,
  requireWholeVolume,
} from "./data-migration.ts";
import type { OldImage } from "./data-migration-image.ts";
import type { UnverifiedDataVersion, assessDataVersions } from "./data-version-admission.ts";
import {
  type DataUpgrade,
  type OfflineDataVersionCheck,
  awaitsImage,
  dataMount,
  withContracts,
} from "./data-version-types.ts";
import { resolveOfflineDataVersions } from "./offline-data-version-check.ts";
import { decideOfflineVolumeCapture } from "./upgrade-offline-capture.ts";
import { upgradeRestorePointNotice, warnDatabaseVersionUnverified } from "./upgrade-restore-remediation.ts";
import {
  type CaptureContext,
  type CaptureDecision,
  type UndoCapture,
  VolumeReplacedError,
  captureError,
} from "./upgrade-snapshot-write.ts";
import { UpgradeTeardown } from "./upgrade-teardown-boundary.ts";
import { decideContainerCapture } from "./upgrade-volume-capture.ts";

type UpgradeError =
  | EventError
  | ServiceDataMigrationError
  | ServiceDataVersionError
  | ServiceRestorePointError
  | ProviderError;

/** Stops what must stop and saves restore points, for every upgrade not yet prepared. */
export type PrepareUpgrade = Effect.Effect<void, UpgradeError, EventService>;

/** Judges images that admission could not acquire, now that they are here. */
export type JudgeAcquired = (
  acquired: ReadonlyMap<ServiceName, ServiceDataVersion>,
) => Effect.Effect<void, UpgradeError, EventService>;

/** Judges the images Lando built for a plan, each once. */
export type JudgeBuilt = (plan: AppPlanBase) => Effect.Effect<void, UpgradeError, EventService>;

type OpenDataError =
  | UpgradeError
  | Effect.Error<ReturnType<EnvironmentValueResolverSession["resolveEnvironment"]>>
  | Effect.Error<ReturnType<EnvironmentValueResolverSession["resolveSecretFiles"]>>;

/** The last step before a provider opens the data of the services in one apply. */
export type OpenData<E = OpenDataError> = (
  plan: AppPlan,
  session: EnvironmentValueResolverSession,
) => Effect.Effect<
  {
    /**
     * Contracts stamped with images judged since admission, which the apply must record and enforce.
     * Only for services this apply or an earlier one starts.
     */
    readonly contracts: ReadonlyMap<ServiceName, ServiceDataVersion>;
    /** The apply opened the data. */
    readonly opened: Effect.Effect<void>;
  },
  E
>;

export type DataVersionTransition = Pick<DataUpgrade, "service" | "label" | "from" | "to"> & {
  readonly restorePoint: SnapshotId | undefined;
};

const withService = (plan: AppPlanBase, services: readonly ServicePlan[]): AppPlanBase => ({
  ...plan,
  services: Object.fromEntries(services.map((service) => [service.name, service])),
});

export const withUpgradeRestorePoints =
  (input: {
    readonly plan: AppPlanBase;
    readonly desiredPlan: AppPlanBase;
    readonly provider: PreparedRuntimeProvider;
    readonly upgrades: readonly DataUpgrade[];
    readonly offlineChecks: readonly OfflineDataVersionCheck[];
    readonly unverified: readonly UnverifiedDataVersion[];
    /** The operation stops the services before it applies them, as restart and rebuild do. */
    readonly stopsFirst: boolean;
    readonly assess: (
      plan: AppPlanBase,
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof assessDataVersions>>,
      Effect.Error<ReturnType<typeof assessDataVersions>>
    >;
    /** Stores this activation deletes, whose data nothing has to open. */
    readonly discardedStores: ReadonlySet<string>;
    readonly noSnapshot: boolean | undefined;
    readonly returning: ReturningServices;
  }) =>
  <A, E, R>(
    body: (preparation: {
      readonly prepareUpgrade: PrepareUpgrade;
      readonly judgeAcquired: JudgeAcquired;
      readonly judgeBuilt: JudgeBuilt;
      readonly openData: OpenData;
      /** The transitions that apply, from capture's final decisions once it has run. */
      readonly changes: () => readonly DataVersionTransition[];
      /** Admitted upgrades across running containers and offline volume checks; absent locked volumes are dropped. */
      readonly upgrades: readonly DataUpgrade[];
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.fn("AppActivation.withUpgradeRestorePoints")(function* () {
      const { provider, noSnapshot, returning, discardedStores } = input;
      const unverified = new Set<ServiceName>();
      const warnedUnverified = new Set<ServiceName>();
      /** Services whose running container gave no version. Their data is read again once they stopped. */
      const unread = new Set<ServiceName>();
      const stateStore = yield* StateStore;
      const events = yield* EventService;
      const dataMover = Option.getOrUndefined(yield* Effect.serviceOption(DataMover));
      const copy = noSnapshot !== true;
      const mover = copy ? dataMover : undefined;
      const notice = (body: string) =>
        DateTime.now.pipe(
          Effect.flatMap((timestamp) => events.publish(MessageInfoEvent.make({ body, timestamp }))),
        );
      const announce = (body: string) => notice(body).pipe(Effect.ignore);
      const handles = new Map<ServiceName, SnapshotHandle>();
      const discarded = new Set<SnapshotId>();
      const contracts = new Map<ServiceName, ServiceDataVersion>();
      const proven: CaptureContext["proven"] = new Map();
      const moves: CaptureContext["moves"] = new Map();
      const undos = new Map<ServiceName, UndoCapture>();
      /** With every contract judged so far, because a late image changes what its service opens. */
      const context = (): CaptureContext => ({
        plan: withContracts(input.plan, contracts),
        desiredPlan: withContracts(input.desiredPlan, contracts),
        provider,
        stateStore,
        returning,
        mover,
        addUndo: (service, undo) => {
          if (!undos.has(service)) undos.set(service, undo);
        },
        handles,
        discarded,
        warnedUnverified,
        proven,
        moves,
      });
      const applicable = new Map<ServiceName, DataUpgrade>();
      const oldImages = new Map<ServiceName, OldImage>();
      const pending = new Set<ServiceName>();

      /** Takes on newly found upgrades. Nothing has stopped for them yet. */
      const register = Effect.fnUntraced(function* (
        running: readonly DataUpgrade[],
        checks: readonly OfflineDataVersionCheck[],
      ) {
        const found: DataUpgrade[] = [];
        // Only an explicit absence under the held lock suppresses upgrade handling: a missing
        // locator, a failed observation, or a provider that cannot locate keeps today's behavior.
        for (const upgrade of running) {
          const locator = yield* coordinatedVolume(upgrade.appliedPlan ?? input.plan, upgrade.store);
          if (locator?.presence !== "absent") found.push(upgrade);
        }
        found.push(
          ...(yield* resolveOfflineDataVersions({
            plan: context().plan,
            provider,
            stateStore,
            returning,
            checks,
            noSnapshot,
            warnedUnverified,
          })),
        );
        // One per service. An upgrade of a volume Lando proved beats one only an applied plan records.
        const chosen = new Map<ServiceName, DataUpgrade>();
        for (const upgrade of found) {
          const current = chosen.get(upgrade.service);
          if (
            current === undefined ||
            (current.admittedGeneration === undefined && upgrade.admittedGeneration !== undefined)
          )
            chosen.set(upgrade.service, upgrade);
        }
        for (const upgrade of chosen.values()) {
          if (isMigrating(upgrade)) {
            yield* requireWholeVolume(context(), upgrade);
            if (dataMover === undefined)
              return yield* captureError(input.plan.name, upgrade, {
                reason: "data-mover-unavailable",
                problem: "the data mover is unavailable.",
                remediation: "Retry with the normal Lando runtime bootstrap.",
              });
            oldImages.set(
              upgrade.service,
              yield* prepareOldImage(context(), upgrade, upgrade.from, announce),
            );
          }
          applicable.set(upgrade.service, upgrade);
          pending.add(upgrade.service);
        }
      });
      const settleUnverified = Effect.fnUntraced(function* (
        services: readonly UnverifiedDataVersion[],
        final: boolean,
      ) {
        for (const { service, reason } of services) {
          if (!final) unread.add(service);
          else
            yield* warnDatabaseVersionUnverified({
              service,
              reason,
              savesRestorePoint: false,
              warned: warnedUnverified,
            });
        }
      });
      yield* settleUnverified(input.unverified, !input.stopsFirst);
      yield* register(input.upgrades, input.offlineChecks);
      const upgrades: readonly DataUpgrade[] = [...applicable.values()];
      const changes = () =>
        [...applicable.values()].map(({ service, label, from, to }) => ({
          service,
          label,
          from,
          to,
          restorePoint: handles.get(service)?.id,
        }));

      const decide = (
        upgrade: DataUpgrade,
      ): Effect.Effect<CaptureDecision | undefined, UpgradeError, EventService> => {
        const decision =
          upgrade.kind === "container"
            ? decideContainerCapture(context(), upgrade)
            : decideOfflineVolumeCapture(context(), upgrade);
        // Moving the data needs the same proof whether or not a copy is saved first.
        if (isMigrating(upgrade) || mover !== undefined) return decision;
        // Without a copy to protect, only incompatible data or another volume stops the change.
        return decision.pipe(
          Effect.catchTag("ServiceRestorePointError", (error) =>
            error instanceof VolumeReplacedError
              ? Effect.fail(error)
              : warnDatabaseVersionUnverified({
                  service: upgrade.service,
                  reason: "its data could not be read right before the change",
                  savesRestorePoint: false,
                  warned: warnedUnverified,
                }).pipe(Effect.as(undefined)),
          ),
        );
      };
      const capture = Effect.fnUntraced(function* (upgrades: readonly DataUpgrade[]) {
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
          // A point saved before an event step changed the image still holds: the data stayed stopped.
          if (!handles.has(upgrade.service)) ready.push(decision);
        }
        if (mover === undefined) {
          if (copy)
            for (const { service } of upgrades)
              if (applicable.has(service))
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
      const prepareUpgrade = Effect.suspend(() => {
        const next = [...applicable.values()].filter(({ service }) => pending.delete(service));
        if (next.length === 0) return Effect.void;
        return capture(next).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              Effect.forEach(
                next.flatMap(({ service }) => applicable.get(service) ?? []),
                ({ service, label, from, to }) =>
                  notice(`Moving ${service} from ${label} ${from} to ${to} on its existing data.`),
                { discard: true },
              ),
            ),
          ),
        );
      });

      /** `final` when nothing looks at the data again before the apply opens it. */
      const judge = Effect.fnUntraced(function* (services: readonly ServicePlan[], final: boolean) {
        const { dataUpgrades, offlineChecks, unverified } = yield* input.assess(
          withService(input.plan, services),
        );
        for (const { name } of services) unread.delete(name);
        yield* settleUnverified(unverified, final);
        yield* register(dataUpgrades, offlineChecks);
      });
      const judgeAcquired: JudgeAcquired = Effect.fnUntraced(function* (acquired) {
        if (acquired.size === 0) return;
        for (const [name, contract] of acquired) contracts.set(name, contract);
        yield* judge(
          Object.values(context().plan.services).filter(({ name }) => acquired.has(name)),
          false,
        );
      });

      const readsVersion = provider.capabilities.artifactPull;
      /** Services whose contract states the image they run, not one it is built from. */
      const readImages = new Set<ServiceName>();
      /**
       * Reads an image that only now exists: Lando built it, or it was downloaded late. An unchanged
       * build is read too, because its name says what went in, not what a rebuild made of it. An event
       * step can put another image under any name that is not a digest, which is judged again. When it only
       * removed the name, the image that admission judged stands.
       */
      const readBuilt = Effect.fnUntraced(function* (service: ServicePlan, final: boolean) {
        const { artifact, name } = service;
        const contract = contracts.get(name) ?? service.dataVersion;
        if (contract === undefined || artifact?.kind !== "ref") return;
        const awaited = awaitsImage({ ...service, dataVersion: contract });
        const admitted = !awaited && !isProducedArtifact(service);
        const stepsRan = ((yield* OperationImagesRef)?.eventSteps.ran ?? 0) > 0;
        if (admitted && (isPinned(service) || !stepsRan)) return;
        const image = yield* admitted
          ? findSourceImage(provider, service, artifact)
          : provider.pullArtifact(sourceImagePull(service, artifact.ref, "never"));
        if (image === undefined) return;
        const stamped = stampDataVersionImage(contract, image);
        if ((admitted || readImages.has(name)) && contract.series?.imageId === stamped.series?.imageId)
          return;
        contracts.set(name, stamped);
        readImages.add(name);
        if (stamped.series?.image !== undefined && stamped.series.image === contract.series?.image) return;
        const mount = dataMount(service, contract.target);
        if (mount === undefined || discardedStores.has(mount.store)) return;
        // An upgrade to the version of the earlier image no longer applies.
        applicable.delete(name);
        pending.delete(name);
        oldImages.delete(name);
        yield* judge([{ ...service, dataVersion: stamped }], final);
      });
      const readImagesOf = Effect.fnUntraced(function* (plan: AppPlanBase, final: boolean) {
        if (!readsVersion) return;
        for (const service of Object.values(plan.services))
          if (service.dataVersion?.series !== undefined) yield* readBuilt(service, final);
      });
      const judgeBuilt: JudgeBuilt = (plan) => readImagesOf(plan, false);

      const migrate = Effect.fnUntraced(function* (
        moving: readonly { readonly service: ServicePlan; readonly upgrade: MigratingUpgrade }[],
      ) {
        if (moving.length === 0 || dataMover === undefined) return;
        yield* notice(
          "You can press Ctrl-C while Lando copies the data. It stays unchanged until Lando switches to the finished copy.",
        );
        const tree = makeTaskTree(events, {
          parentId: `data-migration:${input.plan.id}`,
          label: `Move database data for ${input.plan.name}`,
          children: moving.map(({ upgrade: { service, label, to } }) => ({
            id: service,
            label: `Move ${service} to ${label} ${to}`,
          })),
          prefixChildIds: true,
        });
        yield* runWithTaskTree(
          tree,
          (progress) =>
            Effect.gen(function* () {
              for (const { service, upgrade } of moving) {
                yield* progress.startTask(service.name);
                yield* migrateDatabase(context(), {
                  upgrade,
                  service,
                  oldImage: oldImages.get(service.name),
                  mover: dataMover,
                  announce,
                  progress,
                });
                yield* progress.completeTask(service.name);
              }
            }),
          {
            success: () => "Database data moved",
            failure: "Moving the database data failed",
            interrupt: "Moving the database data interrupted",
          },
        );
      });

      /** Services whose apply has begun. The record of any other still describes the image it last ran. */
      const reached = new Set<ServiceName>();
      const openData: OpenData = Effect.fnUntraced(
        function* (plan, session) {
          const versioned = Object.values(plan.services).filter((service) => service.dataVersion?.series);
          for (const { name } of versioned) reached.add(name);
          const contractsReached = () => new Map([...contracts].filter(([name]) => reached.has(name)));
          if (versioned.length === 0) return { contracts: contractsReached(), opened: Effect.void };
          yield* readImagesOf(plan, true);
          // Another applied plan can have settled the upgrade already, with its restore point saved.
          const again = Object.values(withContracts(plan, contracts).services).filter(
            ({ name }) => unread.has(name) && !applicable.has(name),
          );
          if (again.length > 0) yield* judge(again, true);
          yield* prepareUpgrade;
          const stamped = Object.values(withContracts(plan, contracts).services);
          const moving = stamped.flatMap((service) => {
            const upgrade = applicable.get(service.name);
            return upgrade !== undefined && isMigrating(upgrade) && !moves.has(service.name)
              ? [{ service, upgrade }]
              : [];
          });
          // A missing secret would fail the apply anyway, and must do so before the data moves.
          if (moving.length > 0)
            for (const service of Object.values(plan.services)) {
              yield* session.resolveEnvironment(service.environment);
              yield* session.resolveSecretFiles(plan, service);
            }
          const unsettled = [];
          for (const service of stamped) {
            const contract = service.dataVersion;
            if (contract?.series === undefined) continue;
            const mount = dataMount(service, contract.target);
            if (mount === undefined || discardedStores.has(mount.store)) continue;
            const recorded = yield* databaseMigrationUnsettled(stateStore, mount.store);
            if (recorded) yield* requireNoMigrationHelper(provider, plan, service.name, mount.store);
            if (recorded || moving.some((move) => move.service === service)) unsettled.push(mount.store);
          }
          yield* migrate(moving);
          const opened = Effect.forEach(
            unsettled,
            (store) =>
              coordinatedVolume(plan, store).pipe(
                Effect.flatMap((locator) =>
                  locator === undefined ? Effect.void : settleDatabaseMigration(stateStore, locator),
                ),
              ),
            { discard: true },
          ).pipe(
            // A record that stays costs one more version read on the next start.
            Effect.catch((cause) =>
              Effect.logWarning("Could not clear the record of a finished data change.", cause),
            ),
          );
          return { contracts: contractsReached(), opened };
        },
        Effect.provideService(EventService, events),
      );

      const activation = Effect.suspend(() =>
        body({ prepareUpgrade, judgeAcquired, judgeBuilt, openData, changes, upgrades }),
      );
      const settle = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(restore(activation));
          if (Exit.isSuccess(exit)) return exit.value;
          const cleanup = yield* Effect.exit(
            runAllAndMergeFailures(
              [...undos].toReversed().map(([service, undo]) =>
                Effect.gen(function* () {
                  const move = moves.get(service);
                  const message =
                    move === undefined
                      ? yield* undo
                      : movedDataNotice(move.upgrade, move.phase, handles.get(service)?.id);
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
      const result = yield* settle;
      for (const [name, { id }] of handles) {
        const service = context().desiredPlan.services[name];
        const upgrade = applicable.get(name);
        if (service === undefined || upgrade === undefined) continue;
        const { label, from } = upgrade;
        const applied = upgrade.appliedPlan?.services[name];
        yield* notice(
          yield* upgradeRestorePointNotice({
            id,
            service,
            label,
            from,
            applied,
            verified: !unverified.has(name),
          }),
        );
      }
      return result;
    });
