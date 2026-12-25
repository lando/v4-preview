import { sameRealpath } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { FileSyncStartError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { fileSyncDisposalCommitted } from "@lando/sdk/schema";
import { EventService, FileSyncEngine, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { withLaunchVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { readPendingAcceleratedStart } from "./accelerated-start-journal.ts";
import { prepareDestroyFileSync } from "./destroy-file-sync.ts";
import {
  acquireFileSyncEngine,
  acquirePlannedFileSyncEngine,
  requireFileSyncProvider,
} from "./file-sync-acquire.ts";
import { fileSyncBundle } from "./file-sync-bundle.ts";
import { fileSyncPriorIsCompatibleWithDesired, hasCompleteFileSyncCoverage } from "./file-sync-plan.ts";
import { markStartMutation } from "./start-incomplete-notice.ts";
import type { PrepareUpgrade } from "./upgrade-restore-points.ts";

/** Called under the app lock, before drain invalidation, hooks, or replacement intent. */
export const rotateChangedFileSync = Effect.fn("AppOperation.rotateChangedFileSync")(function* (
  target: ResolvedAppTarget,
  provider: PreparedRuntimeProvider,
  beforeRotate: PrepareUpgrade = Effect.void,
) {
  const desired = yield* fileSyncBundle(target.plan);
  // An interrupted replacement must resume its recorded identity, never supersede it.
  if ((yield* readPendingAcceleratedStart(target.app)) !== null) return;
  const registry = yield* RuntimeProviderRegistry;
  yield* requireFileSyncProvider(desired, provider);
  if (provider.inspectAppliedFileSync === undefined) return;
  const prior = yield* provider.inspectAppliedFileSync(target.plan);
  if (prior.status !== "accelerated") return;

  // Required mode/exclusion support for the desired plan before any rotation or hooks.
  if (desired.kind === "accelerated") {
    yield* acquirePlannedFileSyncEngine(target.plan);
  }

  // Matching specs alone must not skip an engine switch; zero desired sessions always rotate.
  // Extra desired sessions on services that had no prior session are expansion, not a settings change.
  const desiredMatchesPrior =
    desired.kind === "accelerated" &&
    desired.id === prior.engineId &&
    fileSyncPriorIsCompatibleWithDesired(target.plan, prior.sessions);

  // Drain/dispose always use the recorded applied engine, never the desired selection.
  const oldEngine = yield* acquireFileSyncEngine(prior.engineId).pipe(
    mapFailures(
      (cause) =>
        new FileSyncStartError({
          engineId: prior.engineId,
          message: "The saved accelerated app requires its original available file sync engine.",
          remediation:
            "Restore the recorded file sync engine and repair its sessions, then run the same command again.",
          cause,
        }),
    ),
  );
  const lifecycle = oldEngine.appLifecycle;
  const phase = lifecycle === undefined ? undefined : yield* lifecycle.disposalPhase(target.app);
  if ((phase === undefined || !fileSyncDisposalCommitted(phase)) && desiredMatchesPrior) return;

  // Never clean targets using a desired/selected-service plan: users and ownership are old-plan data.
  const appRoot = target.plan.identity?.appRoot ?? target.root;
  const old = yield* registry.resolveAppliedPlan(appRoot, target.app, "exact");
  if (
    old === undefined ||
    old.id !== target.plan.id ||
    old.provider !== target.plan.provider ||
    !sameRealpath(old.identity?.appRoot ?? old.root, appRoot) ||
    !hasCompleteFileSyncCoverage(old) ||
    !hasCompleteFileSyncCoverage(old, prior.sessions)
  )
    return yield* Effect.fail(
      new FileSyncStartError({
        engineId: prior.engineId,
        message: "The full applied file sync plan could not be verified for session rotation.",
        remediation: "Restore the original provider and applied app state, then run the same command again.",
      }),
    );
  const oldProvider = provider;
  const oldBundle = yield* fileSyncBundle(old);
  if (oldBundle.kind !== "accelerated" || oldBundle.id !== prior.engineId)
    return yield* Effect.fail(
      new FileSyncStartError({
        engineId: prior.engineId,
        message: "The applied engine identity disagrees with the full recorded plan.",
        remediation: "Restore the original applied plan, then run the same command again.",
      }),
    );
  const oldTarget: ResolvedAppTarget = { phase: "applied", plan: old, app: target.app, root: old.root };
  const disposal = yield* prepareDestroyFileSync(oldTarget, oldProvider).pipe(
    Effect.provideService(FileSyncEngine, oldEngine),
  );
  const events = yield* EventService;
  const stateStore = yield* StateStore;
  yield* withLaunchVolumeCoordination({
    plan: old,
    // The new settings may add a volume another app owns; refuse it before replacing anything.
    additionalPlans: [target.plan],
    provider: oldProvider,
    stateStore,
    body: Effect.fnUntraced(function* () {
      yield* events.publish(
        MessageInfoEvent.make({
          body:
            desired.kind === "ordinary"
              ? `File sync settings for ${old.name} changed. Lando is returning pending edits to your project before switching to direct mounts.`
              : `File sync settings for ${old.name} changed. Lando is flushing the current sync sessions and recreating them.`,
          timestamp: DateTime.nowUnsafe(),
        }),
      );
      yield* beforeRotate;
      yield* markStartMutation(old);
      yield* disposal.quiesceRetained;
      yield* disposal.dispose;
      // The completed disposal marker survives a failure here. Retry retires state without restarting writers.
      yield* oldProvider.bringDown(
        { app: old.id, plan: old },
        {
          containers: "remove",
          volumes: false,
          purgeCaches: false,
          removeState: true,
        },
      );
      yield* disposal.complete;
    }),
  }).pipe(Effect.provideService(FileSyncEngine, oldEngine));
});
