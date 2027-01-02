import { rm } from "node:fs/promises";
import { join } from "node:path";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import {
  causeRemediation,
  failureOutcomeFromCause,
  mapDefectCause,
  mapFailures,
  mergeFailure,
  withDeadline,
} from "@lando/sdk/command-result";
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { AppPlacementError, ScratchAppError } from "@lando/sdk/errors";
import {
  PostDestroyEvent,
  PostScratchDestroyEvent,
  PostScratchGcEvent,
  PostScratchStopEvent,
  PostStopEvent,
  PreDestroyEvent,
  PreScratchDestroyEvent,
  PreScratchGcEvent,
  PreScratchStopEvent,
  PreStopEvent,
} from "@lando/sdk/events";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type DestroyAppOutcome,
  type EngineIdentity,
} from "@lando/sdk/schema";
import {
  DataMover,
  EventService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, DateTime, Effect, Option, Result } from "effect";
import { hasAdmissionFailure, isAdmissionError } from "../execution/admission.ts";
import { leavesContainers, retireAppRecords } from "../lifecycle/app-records.ts";
import { settleOrdinaryFailure } from "../lifecycle/failure-compensation.ts";
import { routeOwnerFromPlan, routeOwnerFromRoot, routeOwnerFromScratch } from "../lifecycle/route-owner.ts";
import {
  type RouteWithdrawalMode,
  reconcileDestroyedOwnerNetworks,
  withdrawOwnerRoutes,
} from "../lifecycle/route-withdrawal.ts";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import { withDestroyProgress } from "../operations/destroy-progress.ts";
import { removeSnapshots, scratchOwnedSnapshots } from "../operations/destroy-snapshots.ts";
import { hasActiveStep } from "../operations/event-step-availability.ts";
import { runAppEvent, skipEphemeralSteps, warnAppEventFailure } from "../operations/events.ts";
import {
  forgetUnverifiedAppliedRecord,
  requireRetirableStorage,
} from "../operations/forget-applied-record.ts";
import { unknownStorageRetirement } from "../operations/ownership-retirement.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { prepareTeardownOwners } from "../providers/runtime-observation.ts";
import { warnBuildOutputCleanupFailure } from "../services/build-output-cleanup-warning.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { clearAppBuildResults } from "../services/build-results.ts";
import { removeAppBuildOutput } from "../services/build-transcript-cleanup.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { InlineScratchInvocation } from "../services/event-command-executor.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import type { EventRuntimeError } from "../tooling/event-errors.ts";
import { decodeScratchExtension } from "./identity.ts";
import {
  cleanupScratchOwnedState,
  prepareExplicitAppliedScratchInventory,
  prepareScratchInventory,
} from "./owned-cleanup.ts";
import { ScratchRegistry } from "./registry.ts";
import { ScratchResourceScanner, type SkippedScratchResource, scratchProviderUnverified } from "./scanner.ts";
import { resolveScratchTeardown } from "./teardown-evidence.ts";

export interface ScratchReapInput {
  readonly id: string;
  readonly instanceRoot: AbsolutePath;
  readonly keepVolumes?: boolean;
  readonly skipHooks?: boolean;
  readonly plan?: AppPlan;
  readonly materializationOnly?: boolean;
  readonly reason?: PreScratchDestroyEvent["reason"];
}

export interface ScratchReapResult {
  readonly finalized: boolean;
  readonly skipped: ReadonlyArray<SkippedScratchResource>;
}

/** What a provider left in place that keeps the scratch app, so a retry still finds its records. */
const blockingSkips = (skipped: ReadonlyArray<SkippedScratchResource> | undefined) =>
  (skipped ?? []).filter(
    (entry) =>
      leavesContainers([entry]) ||
      entry.reason === "volume changed after enumeration" ||
      entry.reason === scratchProviderUnverified,
  );

type ScratchTeardownEvent = PreDestroyEvent | PreStopEvent | PostStopEvent | PostDestroyEvent;
const CLEANUP_HOOK_TIMEOUT = "30 seconds";

const runScratchTeardownEvent = Effect.fnUntraced(function* (
  plan: AppPlan,
  event: ScratchTeardownEvent,
  inline: boolean,
) {
  const executable = event._tag === "post-stop" ? yield* skipEphemeralSteps(plan, event._tag, event) : plan;
  const run = runAppEvent(executable, event._tag, event);
  yield* (inline ? run.pipe(Effect.provideService(InlineScratchInvocation, plan)) : run).pipe(
    settleOrdinaryFailure,
    Effect.flatMap((outcome) =>
      Result.isFailure(outcome) ? warnAppEventFailure(plan, event._tag, outcome.failure) : Effect.void,
    ),
  );
});

export const makeScratchReaper = Effect.gen(function* () {
  const events = yield* EventService;
  const registry = yield* ScratchRegistry;
  const providers = yield* RuntimeProviderRegistry;
  const scanner = yield* ScratchResourceScanner;
  const mover = yield* DataMover;
  const router = yield* RouterService;
  const paths = yield* Effect.serviceOption(PathsService);
  const stateStore = yield* StateStore;
  const privateFileAccess = yield* PrivateFileAccessService;
  return Effect.fn("ScratchApp.reap")(
    function* (input: ScratchReapInput) {
      const entry = yield* registry.get(input.id);
      const reason = input.reason ?? "acquire-failure";
      if (reason === "acquire-failure" && entry === undefined)
        return { finalized: false, skipped: [] } satisfies ScratchReapResult;
      // The managed root as plans, inventories, and route owners record it, even once it is gone.
      const managedRoot = AbsolutePath.make(
        yield* canonicalMissingAppRoot(join(String(input.instanceRoot), "root")),
      );
      // The desired cache may miss after a frame bump; recover the matching applied plan
      // before planless orphan cleanup so snapshots and provider teardown still own the app.
      // Before mark-running, a cwd fork's registry still names its managed instance, not the
      // source root where apply would leave its receipt and inventory.
      const cachedCwdPlan =
        entry?.isolate === "cwd" &&
        input.plan !== undefined &&
        decodeScratchExtension(input.plan)?.id === input.id
          ? input.plan
          : undefined;
      const lookupRoot =
        cachedCwdPlan === undefined
          ? entry?.layout === "legacy" || entry?.isolate === "cwd"
            ? AbsolutePath.make(entry.rootPath)
            : managedRoot
          : (cachedCwdPlan.identity?.appRoot ?? cachedCwdPlan.root);
      const { plan, recorded, ownership, inventoryOnly } = input.materializationOnly
        ? { plan: undefined, recorded: undefined, ownership: [], inventoryOnly: false }
        : yield* resolveScratchTeardown({
            id: input.id,
            lookupRoot,
            ...(input.plan === undefined ? {} : { plan: input.plan }),
          }).pipe(Effect.provideService(RuntimeProviderRegistry, providers));
      const app = {
        kind: "scratch" as const,
        id: input.id,
        root: plan?.root ?? lookupRoot,
      };
      const keepVolumes = input.keepVolumes === true;
      const scratchProviderId = String(plan?.provider ?? "lando");
      const payload = {
        scope: "scratch" as const,
        app,
        reason,
        ...(plan === undefined ? {} : { plan }),
        ...(entry === undefined
          ? {}
          : { source: entry.source, isolate: entry.isolate, detached: entry.detached }),
        ...(entry?.shareGlobalStorage === undefined ? {} : { shareGlobalStorage: entry.shareGlobalStorage }),
        retainedArtifacts: {
          volumes: keepVolumes,
          snapshots: keepVolumes
            ? ("kept" as const)
            : recorded === undefined
              ? ("unknown-owner" as const)
              : ("none" as const),
        },
      };
      const provider = recorded === undefined ? undefined : yield* providers.select(recorded);
      if (reason === "explicit" && provider !== undefined && provider.id !== recorded?.provider)
        return yield* unknownStorageRetirement(scratchProviderId);
      let eventPlan: AppPlan | undefined;
      let recordOnly = false;
      let retirementCurrent: EngineIdentity | undefined;
      if (provider !== undefined) {
        let placement = yield* Effect.result(
          requireOwningEngine(provider, "scratch", [recorded], "before-preparation"),
        );
        if (
          Result.isSuccess(placement) &&
          recorded?.provider === provider.id &&
          provider.readEngineIdentity !== undefined &&
          isPodmanStorageIdentity(recorded.engineIdentity)
        ) {
          yield* prepareTeardownOwners([provider]);
          placement = yield* Effect.result(requireOwningEngine(provider, "scratch", [recorded]));
        }
        if (Result.isFailure(placement)) {
          if (reason !== "explicit") return yield* placement.failure;
          recordOnly =
            provider.readEngineIdentity !== undefined || isPodmanStorageIdentity(recorded?.engineIdentity);
          if (recordOnly && recorded !== undefined)
            retirementCurrent = yield* requireRetirableStorage(recorded, provider);
          yield* publishCommandWarnings(
            [
              {
                code: "LANDO_SCRATCH_RESOURCES_MAY_REMAIN",
                message: `${placement.failure.message} Resources may remain on the recorded engine.`,
                remediation: "Reconnect to it and run `lando scratch:gc --prune` to remove verified orphans.",
                context: { scratch: input.id },
              },
            ],
            { events },
          );
        } else {
          // Only the managed desired plan carries executable hooks; only the receipt proves placement.
          const desired = input.plan;
          if (
            desired?.root === managedRoot &&
            desired.root === recorded?.root &&
            desired.provider === recorded?.provider &&
            decodeScratchExtension(desired)?.id === input.id
          )
            eventPlan = desired;
        }
      }
      const evidence =
        recorded !== undefined && entry?.status !== "acquiring"
          ? ("applied" as const)
          : inventoryOnly
            ? ("inventory" as const)
            : ("orphans" as const);
      if (plan !== undefined) yield* registerPlanRedaction(plan);
      if (reason === "gc")
        yield* events.publish(PreScratchGcEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }));
      yield* events.publish(PreScratchDestroyEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }));
      let skipHooks = input.skipHooks;
      let hookFailures: Cause.Cause<EventRuntimeError> = Cause.empty;
      const inline = entry?.source.kind === "config";
      const runHook = (event: ScratchTeardownEvent) => {
        if (skipHooks) return Effect.void;
        if (eventPlan === undefined || !hasActiveStep(eventPlan, event._tag)) return Effect.void;
        const run = runScratchTeardownEvent(eventPlan, event, inline);
        const bounded =
          reason === "explicit"
            ? run
            : withDeadline(
                // Compensation and release are uninterruptible. The authored command needs its own deadline.
                run.pipe(Effect.interruptible),
                CLEANUP_HOOK_TIMEOUT,
              ).pipe(
                Effect.flatMap((result) =>
                  result._tag === "Completed"
                    ? Effect.void
                    : publishCommandWarnings(
                        [
                          {
                            code: "LANDO_SCRATCH_TEARDOWN_STEP_TIMEOUT",
                            message: `Scratch app ${input.id}: ${event._tag} did not finish within ${CLEANUP_HOOK_TIMEOUT}.`,
                            remediation: "Fix the event step to finish promptly.",
                            context: { scratch: input.id, event: event._tag },
                          },
                        ],
                        { events },
                      ),
                ),
              );
        return bounded.pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              skipHooks = hasAdmissionFailure(cause);
              const primary = failureOutcomeFromCause(cause);
              const failure = mapDefectCause(cause, (defect, role) =>
                role === undefined &&
                primary.kind === "typed" &&
                primary.source === "elected" &&
                primary.error === defect &&
                isAdmissionError(defect)
                  ? defect
                  : `Scratch app ${input.id}: ${event._tag} crashed.`,
              );
              hookFailures =
                hookFailures.reasons.length === 0 ? failure : mergeFailure(hookFailures, failure, "cleanup");
            }),
          ),
        );
      };
      const reap = yield* Effect.gen(function* () {
        const cleanup = { keepVolumes, explicit: reason === "explicit" };
        const appliedInventory =
          cleanup.explicit && recorded !== undefined && provider !== undefined
            ? yield* prepareExplicitAppliedScratchInventory({
                plan: recorded,
                provider,
                keepVolumes,
                placement: recordOnly
                  ? { kind: "retiring", current: retirementCurrent }
                  : { kind: "connected" },
              }).pipe(Effect.provideService(RuntimeProviderRegistry, providers))
            : undefined;
        const inventory =
          recorded === undefined && !input.materializationOnly
            ? yield* prepareScratchInventory({ ...cleanup, id: input.id, ownership }).pipe(
                Effect.provideService(RuntimeProviderRegistry, providers),
              )
            : undefined;
        const orphan =
          recorded === undefined && !input.materializationOnly
            ? yield* scanner.prepareScratch(input.id, keepVolumes, {
                ...(inventory === undefined
                  ? {}
                  : { recordOnlyProviders: inventory.recordOnlyProviders, storageFor: inventory.storageFor }),
                ...(plan === undefined ? {} : { root: lookupRoot }),
                reportUnowned: reason === "gc",
              })
            : undefined;
        // Without a plan, the registry layout says which owner published; with neither, try both.
        const managedOwner = routeOwnerFromRoot(input.id, managedRoot);
        const routePlan = appliedInventory === undefined ? plan : recorded;
        const routeOwners =
          routePlan !== undefined
            ? [routeOwnerFromPlan(routePlan)]
            : entry?.layout === "legacy"
              ? [routeOwnerFromScratch(input.id)]
              : entry?.layout === "managed"
                ? [managedOwner]
                : [routeOwnerFromScratch(input.id), managedOwner];
        const withdraw = (mode: RouteWithdrawalMode) =>
          withTeardownStorage(
            appliedInventory?.storage,
            Effect.forEach(routeOwners, (owner) =>
              withdrawOwnerRoutes(owner, mode).pipe(
                Effect.provideService(EventService, events),
                Effect.provideService(RouterService, router),
              ),
            ),
          );
        const bringDown = (volumes: boolean, removeState: boolean) =>
          !recordOnly && provider !== undefined && recorded !== undefined
            ? withTeardownStorage(
                appliedInventory?.storage,
                provider.bringDown(
                  { app: recorded.id, plan: recorded },
                  { containers: "remove", volumes, removeState },
                ),
              )
            : Effect.succeed(undefined);
        const preDestroy = PreDestroyEvent.make({ app, evidence, timestamp: DateTime.nowUnsafe() });
        // Authored destroy hooks run while containers are still available. Scratch subscribers
        // receive the usual stop bracket before the destroy notification.
        yield* runHook(preDestroy);
        // Materialization-only rollback has no provider or orphan stop operation.
        const stopsScratch =
          !recordOnly &&
          (provider !== undefined ||
            (plan === undefined ? orphan !== undefined : orphan?.hasServices === true));
        if (stopsScratch)
          yield* events.publish(PreScratchStopEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }));
        const preStop = PreStopEvent.make({ scope: "app", app, timestamp: DateTime.nowUnsafe() });
        yield* events.publish(preStop);
        yield* runHook(preStop);
        // A mixed inventory would make the provider refuse the first bring-down while its
        // receipt is kept. Withdraw before dropping the foreign groups, with no duplicate pass.
        const earlyWithdrawal =
          !recordOnly && appliedInventory?.hasForeignRetirement === true
            ? yield* appliedInventory.checkForget.pipe(Effect.andThen(withdraw("defer-networks")))
            : undefined;
        if (earlyWithdrawal !== undefined) yield* appliedInventory?.forget ?? Effect.void;
        const stopOutcome = yield* bringDown(false, false);
        const stopped =
          stopOutcome === undefined
            ? yield* orphan?.stop ?? Effect.succeed(false)
            : stopOutcome.kind === "removed";
        const postStop = PostStopEvent.make({ scope: "app", app, timestamp: DateTime.nowUnsafe() });
        yield* events.publish(postStop);
        yield* runHook(postStop);
        if (stopsScratch)
          yield* events.publish(PostScratchStopEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }));
        yield* events.publish(PreDestroyEvent.make({ app, evidence, timestamp: DateTime.nowUnsafe() }));
        const destroy = Effect.gen(function* () {
          if (input.materializationOnly)
            return { outcome: "unchanged" as const, skipped: [] as ReadonlyArray<SkippedScratchResource> };
          const snapshots =
            recordOnly || keepVolumes || recorded === undefined
              ? []
              : yield* scratchOwnedSnapshots(recorded).pipe(Effect.provideService(DataMover, mover));
          const removed = yield* removeSnapshots(snapshots).pipe(Effect.provideService(DataMover, mover));
          const bringDownOutcome = yield* bringDown(!keepVolumes, false);
          const orphanOutcome =
            bringDownOutcome === undefined
              ? yield* orphan?.destroy ?? Effect.succeed({ removed: false, skipped: [] })
              : undefined;
          const destroyed =
            bringDownOutcome !== undefined
              ? bringDownOutcome.kind === "removed"
              : (orphanOutcome?.removed ?? false);
          const skipped = blockingSkips(
            bringDownOutcome?.kind === "removed" ? bringDownOutcome.skipped : orphanOutcome?.skipped,
          );
          if (skipped.length > 0) return { outcome: "unchanged" as const, skipped };
          // Before owned cleanup, which drops the ownership record: after a failed withdrawal, that can
          // be all a retry finds this scratch by.
          const connectedInventory = recordOnly && appliedInventory !== undefined;
          const withdrawal =
            earlyWithdrawal ??
            (yield* withdraw(
              connectedInventory
                ? "defer-networks"
                : recordOnly || (inventory?.recordOnly && !stopped && !destroyed)
                  ? "routes-only"
                  : "reconcile-networks",
            ));
          const forget = Effect.gen(function* () {
            if (!recordOnly || recorded === undefined || provider === undefined) return false;
            return yield* forgetUnverifiedAppliedRecord(recorded, provider, retirementCurrent).pipe(
              Effect.provideService(RuntimeProviderRegistry, providers),
            );
          });
          // Inventory cleanup cannot use a foreign receipt. Its connected group, the registry,
          // and the workspace still anchor a retry after route withdrawal and receipt retirement.
          const forgottenBeforeCleanup = connectedInventory ? yield* forget : false;
          const left = blockingSkips(
            yield* (
              recordOnly
                ? (appliedInventory?.finish ?? Effect.succeed([]))
                : recorded !== undefined && provider !== undefined
                  ? withTeardownStorage(
                      appliedInventory?.storage,
                      cleanupScratchOwnedState({
                        ...cleanup,
                        plan: recorded,
                        provider,
                        ...(appliedInventory === undefined ? {} : { prepared: appliedInventory }),
                      }),
                    )
                  : (inventory?.finish ?? Effect.succeed([]))
            ).pipe(
              Effect.provideService(RuntimeProviderRegistry, providers),
              Effect.provideService(StateStore, stateStore),
            ),
          );
          if (left.length > 0) return { outcome: "unchanged" as const, skipped: left };
          for (const { ownerKey } of routeOwners)
            yield* retireAppRecords(ownerKey, { kind: "scratch", managedRoot }).pipe(
              Effect.provideService(EventService, events),
              Effect.provideService(StateStore, stateStore),
              Effect.provideService(PrivateFileAccessService, privateFileAccess),
              Option.isSome(paths) ? Effect.provideService(PathsService, paths.value) : (effect) => effect,
            );
          // Keep a connected receipt until its cleanup settles so a retry can still use the plan.
          const forgotten = connectedInventory ? forgottenBeforeCleanup : yield* forget;
          yield* bringDown(false, true);
          if (connectedInventory || earlyWithdrawal !== undefined)
            yield* withTeardownStorage(
              appliedInventory?.storage,
              Effect.forEach(routeOwners, (owner, index) =>
                withdrawal[index]?.kind === "withdrawn"
                  ? reconcileDestroyedOwnerNetworks(owner).pipe(Effect.provideService(RouterService, router))
                  : Effect.void,
              ),
            );
          return {
            outcome:
              stopped || destroyed || forgotten || removed > 0
                ? ("destroyed" as const)
                : ("unchanged" as const),
            skipped: [] as ReadonlyArray<SkippedScratchResource>,
          };
        });
        const destroyResult = yield* reason === "gc" || input.materializationOnly
          ? destroy
          : withDestroyProgress({
              events,
              plan: { id: app.id, name: app.id },
              children: { fileSync: false, snapshots: false, proxy: false, provider: true, hostProxy: false },
              outcome: (result: {
                readonly outcome: DestroyAppOutcome;
                readonly skipped: ReadonlyArray<SkippedScratchResource>;
              }) => result.outcome,
              work: Effect.fnUntraced(function* (tree) {
                yield* tree.startTask("provider");
                const result = yield* destroy.pipe(Effect.tapError(() => tree.failTask("provider")));
                yield* tree.completeTask("provider");
                return result;
              }),
            });
        const outcome = destroyResult.outcome;
        const finalized = destroyResult.skipped.length === 0;
        if (finalized && !input.materializationOnly) {
          // Releasing image claims can sweep the provider's build store, so record-only retirement
          // clears only local app build results.
          const buildOwner = BuildOwner.scratch(AppId.make(input.id));
          yield* Effect.gen(function* () {
            if (Option.isSome(paths) && !recordOnly && (inventory?.recordOnlyProviders.size ?? 0) === 0)
              yield* withTeardownStorage(
                appliedInventory?.storage,
                removeAppBuildOutput(buildOwner, scratchProviderId, undefined, { images: "release" }),
              ).pipe(
                Effect.provideService(PathsService, paths.value),
                Effect.provideService(StateStore, stateStore),
                Effect.provideService(RuntimeProviderRegistry, providers),
              );
            else yield* clearAppBuildResults(stateStore, buildOwner);
          }).pipe(
            Effect.catch((failure) =>
              // The composite cleanup fails before it names a directory, so identify the scratch
              // owner and give recovery guidance that does not prescribe deleting a path.
              warnBuildOutputCleanupFailure({
                providerId: scratchProviderId,
                kind: "index",
                owner: String(input.id),
                phase: "composite",
                message: failure.message,
              }),
            ),
          );
        }
        const postDestroy = PostDestroyEvent.make({
          app,
          evidence,
          outcome,
          timestamp: DateTime.nowUnsafe(),
        });
        yield* events.publish(postDestroy);
        if (finalized) {
          yield* runHook(postDestroy);
          yield* Effect.tryPromise({
            try: () => rm(input.instanceRoot, { recursive: true, force: true }),
            catch: (cause) =>
              new ScratchAppError({
                operation: "cleanup",
                message: `Unable to remove scratch root ${input.instanceRoot}.`,
                cause,
                remediation: `Remove ${input.instanceRoot} manually or fix directory permissions, then run the same command again.`,
              }),
          });
          yield* registry.remove(input.id);
        }
        return { finalized, skipped: destroyResult.skipped } satisfies ScratchReapResult;
      }).pipe(
        Effect.onError(() =>
          entry === undefined
            ? Effect.void
            : registry
                .upsert("mark-pending-cleanup", {
                  ...entry,
                  updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
                })
                .pipe(Effect.exit, Effect.asVoid),
        ),
        Effect.catchCause((cause) => Effect.failCause(mergeFailure(cause, hookFailures, "cleanup"))),
      );
      // Outside the guard: once the entry is removed, a failed post-event must not bring it back.
      yield* Effect.gen(function* () {
        yield* events.publish(PostScratchDestroyEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }));
        if (reason === "gc")
          yield* events.publish(PostScratchGcEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }));
      }).pipe(Effect.catchCause((cause) => Effect.failCause(mergeFailure(cause, hookFailures, "cleanup"))));
      if (hookFailures.reasons.length > 0) return yield* Effect.failCause(hookFailures);
      return reap;
    },
    mapFailures((cause) =>
      isAdmissionError(cause) || cause instanceof ScratchAppError
        ? cause
        : new ScratchAppError({
            operation: "destroy",
            message:
              cause instanceof AppPlacementError ? cause.message : "Unable to destroy scratch resources.",
            cause,
            remediation:
              causeRemediation(cause) ??
              "Repair the failed provider, snapshot, or route operation, then run the same command again.",
          }),
    ),
  );
});
