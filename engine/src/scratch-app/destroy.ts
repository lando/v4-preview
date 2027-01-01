import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  causeRemediation,
  failureOutcomeFromCause,
  mapDefectCause,
  mapFailures,
  mergeFailure,
  withDeadline,
} from "@lando/sdk/command-result";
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
import { AbsolutePath, AppId, type AppPlan, type DestroyAppOutcome } from "@lando/sdk/schema";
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
import { withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import { withDestroyProgress } from "../operations/destroy-progress.ts";
import { removeSnapshots, scratchOwnedSnapshots } from "../operations/destroy-snapshots.ts";
import { hasActiveStep } from "../operations/event-step-availability.ts";
import { runAppEvent, skipEphemeralSteps, warnAppEventFailure } from "../operations/events.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { warnBuildOutputCleanupFailure } from "../services/build-output-cleanup-warning.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { clearAppBuildResults } from "../services/build-results.ts";
import { removeAppBuildOutput } from "../services/build-transcript-cleanup.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { InlineScratchInvocation } from "../services/event-command-executor.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import type { EventRuntimeError } from "../tooling/event-errors.ts";
import { decodeScratchExtension } from "./identity.ts";
import { cleanupScratchInventory, cleanupScratchOwnedState } from "./owned-cleanup.ts";
import { ScratchRegistry } from "./registry.ts";
import { ScratchResourceScanner, type SkippedScratchResource } from "./scanner.ts";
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
    (entry) => leavesContainers([entry]) || entry.reason === "volume changed after enumeration",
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
      const lookupRoot = entry?.layout === "legacy" ? AbsolutePath.make(entry.rootPath) : managedRoot;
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
            : plan === undefined
              ? ("unknown-owner" as const)
              : ("none" as const),
        },
      };
      const provider = plan === undefined ? undefined : yield* providers.select(plan);
      const desired = input.plan;
      let eventPlan =
        desired?.root === managedRoot &&
        decodeScratchExtension(desired)?.id === input.id &&
        (reason !== "acquire-failure" || recorded !== undefined)
          ? desired
          : undefined;
      if (provider !== undefined) {
        const placement = yield* Effect.result(requireOwningEngine(provider, "scratch", [recorded]));
        if (Result.isFailure(placement)) {
          if (reason !== "explicit") return yield* placement.failure;
          eventPlan = undefined;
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
        }
      }
      const orphan =
        plan === undefined && !input.materializationOnly
          ? yield* scanner.prepareScratch(input.id, keepVolumes)
          : undefined;
      const evidence =
        plan !== undefined && entry?.status !== "acquiring"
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
        const preDestroy = PreDestroyEvent.make({ app, evidence, timestamp: DateTime.nowUnsafe() });
        // Authored destroy hooks run while containers are still available. Scratch subscribers
        // receive the usual stop bracket before the destroy notification.
        yield* runHook(preDestroy);
        // Materialization-only rollback has no provider or orphan stop operation.
        const stopsScratch = provider !== undefined || orphan !== undefined;
        if (stopsScratch)
          yield* events.publish(PreScratchStopEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }));
        const preStop = PreStopEvent.make({ scope: "app", app, timestamp: DateTime.nowUnsafe() });
        yield* events.publish(preStop);
        yield* runHook(preStop);
        const stopped =
          provider !== undefined && plan !== undefined
            ? (yield* provider.bringDown(
                { app: plan.id, plan },
                { containers: "remove", volumes: false, removeState: false },
              )).kind === "removed"
            : yield* orphan?.stop ?? Effect.succeed(false);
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
            keepVolumes || plan === undefined
              ? []
              : yield* scratchOwnedSnapshots(plan).pipe(Effect.provideService(DataMover, mover));
          const removed = yield* removeSnapshots(snapshots).pipe(Effect.provideService(DataMover, mover));
          const bringDownOutcome =
            provider !== undefined && plan !== undefined
              ? yield* provider.bringDown(
                  { app: plan.id, plan },
                  { containers: "remove", volumes: !keepVolumes, removeState: false },
                )
              : undefined;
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
          // Without a plan, the registry layout says which owner published; with neither, try both.
          const managedOwner = routeOwnerFromRoot(input.id, managedRoot);
          const routeOwners =
            plan !== undefined
              ? [routeOwnerFromPlan(plan)]
              : entry?.layout === "legacy"
                ? [routeOwnerFromScratch(input.id)]
                : entry?.layout === "managed"
                  ? [managedOwner]
                  : [routeOwnerFromScratch(input.id), managedOwner];
          // Before owned cleanup, which drops the ownership record: after a failed withdrawal, that can
          // be all a retry finds this scratch by.
          for (const routeOwner of routeOwners)
            yield* withdrawOwnerRoutes(routeOwner).pipe(
              Effect.provideService(EventService, events),
              Effect.provideService(RouterService, router),
            );
          const cleanup = { keepVolumes, explicit: reason === "explicit" };
          const left = blockingSkips(
            yield* (
              plan !== undefined && provider !== undefined
                ? cleanupScratchOwnedState({ ...cleanup, plan, provider })
                : cleanupScratchInventory({ ...cleanup, id: input.id, ownership })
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
          // Last: a retry after any failure above recovers the plan from this receipt.
          if (plan !== undefined && provider !== undefined)
            yield* provider.bringDown(
              { app: plan.id, plan },
              { containers: "remove", volumes: false, removeState: true },
            );
          return {
            outcome: stopped || destroyed || removed > 0 ? ("destroyed" as const) : ("unchanged" as const),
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
          // teardown succeeded: the destroyed container's build output is stale.
          const buildOwner = BuildOwner.scratch(AppId.make(input.id));
          yield* (
            Option.isSome(paths)
              ? removeAppBuildOutput(buildOwner, scratchProviderId, undefined, {
                  images: "release",
                }).pipe(
                  Effect.provideService(PathsService, paths.value),
                  Effect.provideService(StateStore, stateStore),
                  Effect.provideService(RuntimeProviderRegistry, providers),
                )
              : clearAppBuildResults(stateStore, buildOwner)
          ).pipe(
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
