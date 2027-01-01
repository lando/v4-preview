import { PlanfulVolumeCoverage, hasExactVolumeTeardown } from "@lando/container-runtime/provider-assembly";
import type { DestroyAppError, DestroyAppResult } from "@lando/sdk/app";
import { PostStopEvent, PreStopEvent } from "@lando/sdk/events";
import {
  type AppRef,
  type ContainerBringDownReceipt,
  type OwnedResourcesCleanupResult,
  type ServiceShutdownObservation,
  type VolumeRemovalCounts,
  addVolumeRemovalCounts,
  appIdentityKey,
  noVolumesRemoved,
  planDataId,
  volumesRemovedAny,
} from "@lando/sdk/schema";
import { EventService, FileSystem, RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { DateTime, Effect, Exit } from "effect";
import { hasAdmissionFailure } from "../execution/admission.ts";
import {
  type AppRecordRetirementScope,
  leavesContainers,
  retireAppRecords,
} from "../lifecycle/app-records.ts";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { routeOwnerFromPlan, routeOwnerFromRoot } from "../lifecycle/route-owner.ts";
import { withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import { askAboutEventSteps } from "../project-approval/plan-exposure.ts";
import { TeardownProvider } from "../providers/app-placement.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { removeAppBuildOutput } from "../services/build-transcript-cleanup.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { clearAppDataIdentityWhenComplete } from "./data-identity-clear.ts";
import { completesDestroy, preDestroyEvent, publishDestroyCompletion } from "./destroy-events.ts";
import { prepareDestroyFileSync } from "./destroy-file-sync.ts";
import type { TeardownPlan } from "./destroy-plan.ts";
import { withDestroyProgress } from "./destroy-progress.ts";
import {
  cleanupDestroyWorkers,
  destroyPlannedProvider,
  destroyRoutesTaskDeclared,
  destroyWorkerOwners,
  withdrawDestroyRoutes,
} from "./destroy-provider.ts";
import { removeTeardownSnapshots } from "./destroy-snapshots.ts";
import {
  confirmDestroyWithoutSteps,
  destroyRemovesData,
  landofileEventsGap,
  unavailableTeardownStepsGap,
} from "./destroy-steps.ts";
import {
  publishAndRunAppEvent,
  publishAndRunPostAppEvent,
  runAppEvent,
  runAppInitEvents,
  skipEphemeralSteps,
  unavailableTeardownSteps,
} from "./events.ts";
import { tearDownOrphans } from "./orphan-teardown.ts";
import { ownedCleanupChanged, prepareOwnedResourceCleanupFrom } from "./owned-resource-teardown.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";
import { servicesTakenDown, withContainerReceipts } from "./stop-receipts.ts";

const unchanged = (app: string): DestroyAppResult => ({
  app,
  outcome: "unchanged",
  servicesDestroyed: [],
  dataVolumesRemoved: false,
  cacheVolumesRemoved: false,
  snapshotsRemoved: 0,
});

export const executeLockedTeardown = Effect.fnUntraced(function* (plan: TeardownPlan) {
  const owner =
    plan.target === undefined ? BuildOwner.root(plan.root) : BuildOwner.fromPlan(plan.target.plan);
  const scopedProvider = yield* TeardownProvider;
  const buildProviderId = String(
    plan.target?.plan.provider ?? plan.applied?.plan.provider ?? scopedProvider ?? "lando",
  );
  // An app started through another spelling of a missing folder recorded its builds under that one.
  const otherSpellings =
    owner.kind === "scratch" ? [] : plan.recordRoots.filter((root) => root !== plan.root);
  const buildOwners = [owner, ...otherSpellings.map((root) => BuildOwner.root(root))];
  const removeBuildOutput = Effect.forEach(buildOwners, (entry) =>
    removeAppBuildOutput(entry, buildProviderId, scopedProvider, {
      images: plan.options.purgeCaches === true ? "remove" : "release",
    }),
  ).pipe(
    Effect.map((cleanups) => ({
      removed: cleanups.reduce((total, { removed }) => total + removed, 0),
      released: cleanups.reduce((total, { released }) => total + released, 0),
      inUse: [...new Map(cleanups.flatMap(({ inUse }) => inUse).map((image) => [image.ref, image])).values()],
    })),
  );
  const reportedRunDirectories: string[] = [];
  const recordScope: AppRecordRetirementScope =
    scopedProvider === undefined
      ? { kind: "app", roots: plan.recordRoots, reportedRunDirectories }
      : { kind: "provider", providerId: scopedProvider };
  const evidence = plan.evidence;
  const ownsUserData = plan.refs.length === 0 || plan.refs.some((ref) => ref.kind === "user");
  if (evidence === undefined) {
    if (plan.byRoot === "recorded") yield* withdrawOwnerRoutes(routeOwnerFromRoot(plan.name, plan.root));
    // Early no-evidence path: clear only when --volumes and data volumes already absent.
    const identityCleared =
      ownsUserData &&
      (yield* clearAppDataIdentityWhenComplete({
        root: plan.root,
        volumesRequested: plan.options.volumes === true,
      }));
    const builtImages = yield* removeBuildOutput;
    // A start that failed after certificate or private-mount preparation leaves only host-side records.
    const recordsRemoved = yield* retireAppRecords(appIdentityKey("owner", plan.root), recordScope);
    return {
      ...unchanged(plan.name),
      ...(identityCleared || recordsRemoved ? { outcome: "destroyed" as const } : {}),
      builtImages,
    };
  }
  const registry = yield* RuntimeProviderRegistry;
  const target = plan.target;
  const provider = target === undefined ? undefined : yield* registry.select(target.plan);
  // `--root` refuses when the folder exists, so a refusal for a user root names whichever form
  // reaches this root now.
  const fileSystem = yield* Effect.serviceOption(FileSystem);
  const rootExists =
    fileSystem._tag === "Some"
      ? yield* fileSystem.value.exists(plan.root).pipe(Effect.catch(() => Effect.succeed(true)))
      : undefined;
  // An explicit provider turns "cleanup" into a decision about every engine's records for this app.
  const cleanup = yield* prepareOwnedResourceCleanupFrom(
    plan.inventory,
    plan.root,
    {
      volumes: plan.options.volumes === true,
      purgeCaches: plan.options.purgeCaches === true,
      // An app that goes for good cannot come back for the shared caches it used, so drop its claim on them.
      releaseCaches: rootExists === false || plan.byRoot === "recorded",
    },
    {
      ...(rootExists === undefined ? {} : { rootExists }),
      ...(plan.options.providerId === undefined ? {} : { forgetForeign: true }),
    },
  );
  for (const group of plan.groups) yield* registry.select(group.providerId);
  const fileSync =
    target === undefined || provider === undefined || plan.missingStart !== undefined
      ? undefined
      : yield* prepareDestroyFileSync(target, provider, plan.applied?.plan);
  const events = yield* EventService;
  const proxy = yield* Effect.serviceOption(RouterService);
  const applied = evidence === "applied" ? plan.applied : undefined;
  const hooks = plan.authored;
  const authored = hooks?.plan;
  const teardownEvents =
    applied !== undefined && authored !== undefined && fileSync?.resumed !== true
      ? { app: applied.app, plan: authored }
      : undefined;
  const preDestroy = (app: AppRef) => preDestroyEvent(app, evidence);
  const preStop = (app: AppRef) => PreStopEvent.make({ scope: "app", app, timestamp: DateTime.nowUnsafe() });
  if (plan.options.yes !== true && destroyRemovesData(plan.options)) {
    yield* confirmDestroyWithoutSteps(landofileEventsGap(hooks));
    if (teardownEvents !== undefined) {
      const { app, plan: eventPlan } = teardownEvents;
      const unavailable = [
        ...(yield* unavailableTeardownSteps(eventPlan, "pre-destroy", preDestroy(app))),
        ...(yield* unavailableTeardownSteps(eventPlan, "pre-stop", preStop(app))),
      ];
      yield* confirmDestroyWithoutSteps(unavailableTeardownStepsGap(unavailable));
    }
  }
  if (authored !== undefined) {
    const init = fileSync?.resumed !== true;
    yield* askAboutEventSteps(authored, [
      ...(init ? (["pre-init", "post-init"] as const) : []),
      ...(teardownEvents === undefined ? [] : (["pre-destroy", "pre-stop", "post-stop"] as const)),
      ...(plan.refs.some((app) => completesDestroy(authored, app)) ? (["post-destroy"] as const) : []),
    ]);
    if (init) yield* runAppInitEvents(authored);
  }
  for (const app of plan.refs) {
    yield* events.publish(preDestroy(app));
  }
  // Destroy brings the app down like stop does, so it runs the stop events inside its own.
  if (teardownEvents !== undefined) {
    yield* runAppEvent(teardownEvents.plan, "pre-destroy", preDestroy(teardownEvents.app));
    yield* publishAndRunAppEvent(teardownEvents.plan, "pre-stop", preStop(teardownEvents.app));
  }
  const hasProvider = target !== undefined || plan.groups.length > 0 || plan.inventory.length > 0;
  const workerOwners = destroyWorkerOwners(plan);
  const targetWorkers = workerOwners.filter(
    (owner) => owner.id === target?.app.id && owner.root === target.app.root,
  );
  const additionalWorkers = workerOwners.filter((owner) => !targetWorkers.includes(owner));
  // Steps can change an owner purge, but a GC approval never covers newly created backups.
  const purge =
    plan.recovery !== undefined || teardownEvents === undefined || plan.refreshSnapshotPurge === undefined
      ? plan
      : yield* plan.refreshSnapshotPurge;
  const purgesSnapshots =
    plan.recovery !== undefined || purge.snapshots.length > 0 || purge.leftoverRoots.length > 0;
  // A failure is raised once the app's post-stop steps have run.
  let buildOutput: Exit.Exit<
    Effect.Success<typeof removeBuildOutput>,
    Effect.Error<typeof removeBuildOutput>
  > = Exit.die("Build output was not removed");
  const result = yield* withDestroyProgress({
    events,
    plan: { id: plan.refs[0]?.id ?? plan.root, name: plan.name },
    children: {
      fileSync: fileSync?.applicable === true,
      snapshots: purgesSnapshots,
      provider: hasProvider,
      hostProxy: workerOwners.length > 0,
      proxy: destroyRoutesTaskDeclared(plan, proxy),
    },
    outcome: (result: { readonly outcome: NonNullable<DestroyAppResult["outcome"]> }) => result.outcome,
    work: Effect.fnUntraced(function* (tree) {
      yield* plan.missingStart?.terminate ?? Effect.void;
      const retired = yield* plan.retire ?? Effect.succeed(undefined);
      const targetRetired = target !== undefined && retired?.appIds.includes(target.app.id) === true;
      if (fileSync?.applicable === true) yield* tree.startTask("file-sync");
      const retained =
        fileSync === undefined || targetRetired
          ? undefined
          : yield* fileSync.quiesceRetained.pipe(Effect.tapError(() => tree.failTask("file-sync")));
      const { snapshotsRemoved, leftoversRemoved } = purgesSnapshots
        ? yield* removeTeardownSnapshots(purge, tree)
        : { snapshotsRemoved: 0, leftoversRemoved: false };
      const quiesced =
        fileSync === undefined || targetRetired
          ? undefined
          : yield* fileSync.dispose.pipe(Effect.tapError(() => tree.failTask("file-sync")));
      if (fileSync?.applicable === true) yield* tree.completeTask("file-sync");
      const services = new Set<string>(retired?.servicesRemoved);
      for (const service of servicesTakenDown(retained?.containers)) services.add(service);
      const receiptSources: Array<readonly ContainerBringDownReceipt[] | undefined> = [
        retired?.containers,
        retained?.containers,
        quiesced?.containers,
      ];
      const observationSources: Array<readonly ServiceShutdownObservation[] | undefined> = [
        retired?.shutdownObservations,
        retained?.shutdownObservations,
        quiesced?.shutdownObservations,
      ];
      let volumesRemoved: VolumeRemovalCounts = retired?.volumesRemoved ?? noVolumesRemoved;
      let changed = retired !== undefined || services.size > 0 || snapshotsRemoved > 0 || leftoversRemoved;
      // The orphan sweep and the owned-resource cleanup can both leave the same resource in place.
      const skippedByResource = new Map<
        string,
        NonNullable<OwnedResourcesCleanupResult["skipped"]>[number]
      >();
      const recordSkipped = (entries: NonNullable<OwnedResourcesCleanupResult["skipped"]> = []): void => {
        for (const entry of entries) {
          const key = JSON.stringify([entry.appId, entry.kind, entry.resource]);
          if (!skippedByResource.has(key)) skippedByResource.set(key, entry);
        }
      };
      recordSkipped(retired?.skipped);
      const ownedCleanup = cleanup.pipe(
        Effect.provideService(
          PlanfulVolumeCoverage,
          target !== undefined && provider !== undefined && hasExactVolumeTeardown(provider) && !targetRetired
            ? { provider: target.plan.provider, app: planDataId(target.plan) }
            : undefined,
        ),
        Effect.tap((removed) =>
          Effect.sync(() => {
            recordSkipped(removed.skipped);
          }),
        ),
      );
      if (hasProvider) {
        const retireTarget = cleanupDestroyWorkers(targetWorkers, tree);
        yield* tree.startTask("provider");
        const remove = Effect.gen(function* () {
          if (target !== undefined && provider !== undefined && !targetRetired) {
            const { outcome, containers, shutdownObservations } = yield* destroyPlannedProvider(
              { ...plan, target },
              provider,
            );
            receiptSources.push(containers);
            observationSources.push(shutdownObservations);
            switch (outcome.kind) {
              case "removed":
                recordSkipped(outcome.skipped);
                for (const service of Object.values(target.plan.services).reverse())
                  services.add(String(service.name));
                volumesRemoved = addVolumeRemovalCounts(volumesRemoved, outcome.volumesRemoved);
                changed = true;
                break;
              case "stopped":
              case "no-op":
                break;
              default: {
                const unreachable: never = outcome;
                return unreachable;
              }
            }
            for (const service of servicesTakenDown(containers)) {
              changed = true;
              services.add(service);
            }
          }
          if (plan.groups.length > 0) {
            const removed = yield* tearDownOrphans({
              root: plan.root,
              groups: plan.groups,
              options: {
                volumes: plan.options.volumes === true,
                purgeCaches: plan.options.purgeCaches === true,
              },
              ownedCleanup,
            });
            observationSources.push(removed.shutdownObservations);
            receiptSources.push(removed.containers);
            recordSkipped(removed.skipped);
            for (const service of removed.services) services.add(service);
            volumesRemoved = addVolumeRemovalCounts(volumesRemoved, removed.volumesRemoved);
            changed ||=
              removed.services.length > 0 ||
              volumesRemovedAny(removed.volumesRemoved) ||
              removed.ownedChanged;
          } else {
            const removed = yield* ownedCleanup;
            for (const service of removed.servicesRemoved) services.add(service);
            volumesRemoved = addVolumeRemovalCounts(volumesRemoved, removed.volumesRemoved);
            changed ||= ownedCleanupChanged(removed);
          }
          yield* tree.completeTask("provider");
        }).pipe(
          Effect.tapError(() => tree.failTask("provider")),
          Effect.onInterrupt(() => retireTarget),
        );
        yield* runAllAndMergeFailures<
          DestroyAppError,
          | Effect.Services<typeof retireTarget>
          | Effect.Services<ReturnType<typeof withdrawDestroyRoutes>>
          | RuntimeProviderRegistry
        >([
          remove,
          retireTarget.pipe(
            Effect.tap((retired) =>
              Effect.sync(() => {
                changed ||= retired.changed;
                reportedRunDirectories.push(...retired.reportedRunDirectories);
              }),
            ),
            Effect.asVoid,
          ),
          withdrawDestroyRoutes(plan, tree),
        ]);
      } else {
        yield* withdrawDestroyRoutes(plan, tree);
      }
      if (fileSync !== undefined && !targetRetired) yield* fileSync.complete;
      if (plan.missingStart !== undefined) {
        const missing = yield* plan.missingStart.removeTargets;
        volumesRemoved = addVolumeRemovalCounts(volumesRemoved, missing.volumesRemoved);
        recordSkipped(missing.skipped);
        // A changed target was left in place. Keep its journal as ownership evidence.
        if (missing.skipped.length === 0) yield* plan.missingStart.complete;
        const kept = plan.missingStart.kept;
        if (kept !== undefined)
          yield* publishCommandWarnings([
            {
              code: "LANDO_FILE_SYNC_COPIES_KEPT",
              message: `The file sync copies of ${plan.root} were kept, because Lando cannot delete them on this provider yet (${kept.providerId}).`,
              remediation: "`lando apps:gc` keeps listing them.",
              context: {
                path: plan.root,
                provider: kept.providerId,
                volumes: kept.targets.map(({ volumeName }) => volumeName).join(", "),
              },
            },
          ]);
        changed = true;
      }
      if (plan.followUpOrphans) {
        const remaining = yield* registry.resolveTeardownEvidence(plan.root);
        if (remaining.kind === "orphans") {
          // Leftovers under another data id never match the frozen set, so their data volumes go here.
          // Every cache-class volume is a global cache the frozen set already purged or kept as in use.
          const exact = provider !== undefined && hasExactVolumeTeardown(provider);
          const removed = yield* tearDownOrphans({
            root: plan.root,
            groups: remaining.groups,
            options: {
              volumes: plan.options.volumes === true,
              purgeCaches: !exact && plan.options.purgeCaches === true,
            },
          });
          observationSources.push(removed.shutdownObservations);
          receiptSources.push(removed.containers);
          recordSkipped(removed.skipped);
          for (const service of removed.services) services.add(service);
          volumesRemoved = addVolumeRemovalCounts(volumesRemoved, removed.volumesRemoved);
          changed ||=
            removed.ownedChanged || removed.services.length > 0 || volumesRemovedAny(removed.volumesRemoved);
        }
      }
      const workersRetired = yield* cleanupDestroyWorkers(
        hasProvider ? additionalWorkers : workerOwners,
        hasProvider && targetWorkers.length > 0 ? undefined : tree,
      );
      changed ||= workersRetired.changed;
      reportedRunDirectories.push(...workersRetired.reportedRunDirectories);
      const skipped = [...skippedByResource.values()];
      // The volume receipt counts removals, not proof that no owned volumes remain.
      if (ownsUserData) {
        const identityCleared = yield* clearAppDataIdentityWhenComplete({
          root: plan.root,
          volumesRequested: plan.options.volumes === true,
          ...(skipped.length === 0 ? {} : { skipped }),
        });
        changed ||= identityCleared;
      }
      buildOutput = yield* Effect.exit(removeBuildOutput);
      // A failed teardown never gets here.
      if (!leavesContainers(skipped) && Exit.isSuccess(buildOutput)) {
        const recordsRemoved = yield* retireAppRecords(
          target === undefined
            ? appIdentityKey("owner", plan.root)
            : routeOwnerFromPlan(target.plan).ownerKey,
          recordScope,
        );
        changed ||= recordsRemoved;
        if (fileSync !== undefined) yield* fileSync.forget;
      }
      return withShutdownObservations(
        withContainerReceipts(
          {
            app: plan.name,
            outcome: changed ? ("destroyed" as const) : ("unchanged" as const),
            servicesDestroyed: [...services],
            dataVolumesRemoved: volumesRemoved.data > 0,
            cacheVolumesRemoved: volumesRemoved.cache > 0,
            snapshotsRemoved,
            ...(skipped.length === 0 ? {} : { skipped }),
          },
          ...receiptSources.filter((receipts) => receipts !== undefined && receipts.length > 0),
        ),
        ...observationSources,
      );
    }),
  });
  const runPostStop = Effect.fnUntraced(function* ({
    plan: appPlan,
    app,
  }: NonNullable<typeof teardownEvents>) {
    const event = PostStopEvent.make({ scope: "app", app, timestamp: DateTime.nowUnsafe() });
    return yield* publishAndRunPostAppEvent(
      yield* skipEphemeralSteps(appPlan, "post-stop", event),
      "post-stop",
      event,
    );
  });
  // The app is already gone, so a crash in post-stop does not keep post-destroy from running.
  const postStop = yield* Effect.exit(
    teardownEvents === undefined ? Effect.succeed(undefined) : runPostStop(teardownEvents),
  );
  if (Exit.hasInterrupts(postStop)) yield* postStop;
  // Plugins still receive completion, but a refused post-stop forbids further authored steps.
  const completionPlan =
    Exit.isFailure(postStop) && hasAdmissionFailure(postStop.cause)
      ? { refs: plan.refs, evidence, authored: undefined }
      : { ...plan, evidence };
  const postDestroy = Exit.isSuccess(buildOutput)
    ? yield* Effect.exit(publishDestroyCompletion(completionPlan, result))
    : Exit.succeed(undefined);
  yield* runAllAndMergeFailures<DestroyAppError, never>([
    Exit.asVoid(postStop),
    Exit.asVoid(buildOutput),
    Exit.asVoid(postDestroy),
  ]);
  const failedPostStop = yield* postStop;
  const builtImages = yield* buildOutput;
  const completion = yield* postDestroy;
  const [firstFailure, ...laterFailures] = [failedPostStop, completion].flatMap((outcome) =>
    outcome?.status === "failed" ? [outcome] : [],
  );
  const landofileEvents =
    firstFailure === undefined
      ? completion
      : {
          ...firstFailure,
          ...(laterFailures.length === 0
            ? {}
            : {
                additionalFailures: laterFailures.map(({ event, stepFailure }) => ({ event, stepFailure })),
              }),
        };
  return { ...result, builtImages, ...(landofileEvents === undefined ? {} : { landofileEvents }) };
});
