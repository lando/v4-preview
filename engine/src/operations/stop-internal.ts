import { mergeAppliedPlan } from "@lando/container-runtime/plan";
import type { StopAppError as SdkStopAppError, StopAppResult } from "@lando/sdk/app";
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { type EventError, FileSyncStopError } from "@lando/sdk/errors";
import {
  MessageInfoEvent,
  PostAppStopEvent,
  PostServiceStopEvent,
  PostStopEvent,
  PreAppStopEvent,
  PreServiceStopEvent,
  PreStopEvent,
} from "@lando/sdk/events";
import {
  type AbsolutePath,
  type AppPlanBase,
  type AppRef,
  type FileSyncSessionInfo,
  type ServiceShutdownObservation,
  isIdleRunStatus,
} from "@lando/sdk/schema";
import {
  type AppPlanner,
  type AppliedFileSyncInspection,
  type AppliedOrphanGroup,
  EventService,
  FileSyncEngine,
  type FileSyncEngineShape,
  type LandofileService,
  type PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type StateStore,
} from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Exit, Option } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { mapFailureErrors } from "../lifecycle/failure-compensation.ts";
import { STOP_EVENTS, askAboutEventSteps } from "../project-approval/plan-exposure.ts";
import { acceleratedStartStopError } from "./accelerated-start-disposal.ts";
import { resolvePendingAcceleratedStart } from "./accelerated-start-journal.ts";
import { recordedSessionInventory } from "./accelerated-start-resume.ts";
import { cleanupAppWorkers } from "./destroy-provider.ts";
import { publishAndRunAppEvent, publishAndRunPostAppEvent, runAppInitEvents } from "./events.ts";
import { hasStopFileSyncCoverage, readyFileSyncTargets, terminateFileSyncSessions } from "./file-sync.ts";
import { acquireFileSyncEngine } from "./file-sync-acquire.ts";
import { fileSyncBundle } from "./file-sync-bundle.ts";
import {
  retainsIdleFileSyncHistory,
  usesFileSyncStorageMarker,
  verifyFileSyncStorage,
  withFileSyncStorage,
} from "./file-sync-storage.ts";
import { type PreparedLandofileEventPlan, resolveLandofileEventPlan } from "./landofile-events.ts";
import { mergeShutdownObservations } from "./shutdown-observations.ts";
import { idleStopEventPlan, stopIdleApp } from "./stop-idle.ts";
import { stopOrphans } from "./stop-realizations.ts";
import { mergeContainerReceipts, servicesTakenDown } from "./stop-receipts.ts";
import { absentPlannedServices } from "./stop-selection.ts";
import { stopUnplannedContainers } from "./stop-unplanned.ts";
import { markUpgradeTeardown } from "./upgrade-teardown-boundary.ts";

export type { StopAppResult } from "@lando/sdk/app";

type StopAppServices =
  | AppPlanner
  | EventService
  | LandofileService
  | PathsService
  | PrivateFileAccessService
  | RuntimeProviderRegistry
  | StateStore;

const now = () => DateTime.nowUnsafe();

interface StopPlanBase {
  readonly provider: RuntimeProviderShape;
  readonly appliedFileSync: AppliedFileSyncInspection;
  readonly maybeFileSync: Option.Option<FileSyncEngineShape>;
  readonly fileSyncAvailable: boolean;
  readonly sessions: ReadonlyArray<FileSyncSessionInfo>;
  readonly syncStorage?: Effect.Success<ReturnType<typeof verifyFileSyncStorage>>;
  /**
   * With an unfinished start, the journal is judged against the desired plan, but applied
   * services the desired plan no longer names may still run, so teardown covers both.
   */
  readonly teardownPlan: AppPlanBase;
  /** Foreign app or provider groups observed at the root that this stop must stop as well. */
  readonly foreignGroups: ReadonlyArray<AppliedOrphanGroup>;
}

export type StopPlan =
  | (StopPlanBase & { readonly kind: "idle" })
  | (StopPlanBase & {
      readonly kind: "running";
      readonly absentServices: ReadonlySet<string>;
      readonly retainedWriters?: AppPlanBase;
      readonly skipPlannedStop?: true;
    });

/** Resolve applied or teardown evidence through one mapping for stop and its preflight. */
export const resolveStopEvidence = Effect.fnUntraced(function* (
  root: AbsolutePath,
  app: AppRef,
  evidence: "applied" | "teardown",
) {
  const registry = yield* RuntimeProviderRegistry;
  if (evidence === "teardown") return yield* registry.resolveTeardownEvidence(root, app);
  const plan = yield* registry.resolveAppliedPlan(root, app, "exact");
  return plan === undefined ? ({ kind: "absent" } as const) : ({ kind: "applied", plan } as const);
});

/** The applied mount state and saved bundle used by stop, including when the runtime is idle. */
export const inspectStopFileSync = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  provider: RuntimeProviderShape,
  runtimeState: StopPlan["kind"],
) {
  const { app, plan } = target;
  const bundle =
    provider.inspectAppliedFileSync === undefined || runtimeState === "idle"
      ? yield* fileSyncBundle(plan).pipe(mapFailureErrors((cause) => acceleratedStartStopError(app, cause)))
      : undefined;
  // A bound idle runtime has no writers. Use the saved sessions without probing native volumes.
  if (
    bundle !== undefined &&
    runtimeState === "idle" &&
    target.phase === "applied" &&
    isPodmanStorageIdentity(target.plan.engineIdentity)
  )
    return {
      bundle,
      appliedFileSync:
        bundle.kind === "accelerated"
          ? { status: "accelerated" as const, engineId: bundle.id, sessions: bundle.sessions }
          : { status: "ordinary" as const },
    };
  const appliedFileSync: AppliedFileSyncInspection =
    provider.inspectAppliedFileSync === undefined
      ? {
          status:
            bundle?.kind === "accelerated" && provider.prepareFileSyncTargets !== undefined
              ? "unknown"
              : "ordinary",
        }
      : yield* provider.inspectAppliedFileSync(plan);
  return { bundle, appliedFileSync };
});

/** Verify the provider's saved mount state before any app hook or writer shutdown. */
export const preflightStopApp = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  request: {
    readonly evidence: "applied" | "teardown";
    readonly observedState?: StopPlan["kind"];
    readonly missingRoot?: boolean;
  },
): Effect.fn.Return<StopPlan, SdkStopAppError, RuntimeProviderRegistry | StateStore> {
  const missingRoot = request.missingRoot === true;
  const pending = missingRoot
    ? null
    : yield* resolvePendingAcceleratedStart(target.app, target.plan).pipe(
        mapFailureErrors((cause) => acceleratedStartStopError(target.app, cause)),
      );
  const registry = yield* RuntimeProviderRegistry;
  const plan = target.plan;
  const provider = yield* registry.select(plan);
  const runtimeState = request.observedState ?? (yield* provider.getStatus).state;
  if (pending !== null) {
    // Idle stop leaves durable history and every target untouched.
    const syncStorage =
      runtimeState === "idle"
        ? undefined
        : yield* verifyFileSyncStorage(provider, { ...pending.record, source: "journal" });
    const evidence = yield* resolveStopEvidence(
      plan.identity?.appRoot ?? plan.root,
      target.app,
      request.evidence,
    );
    const applied = evidence.kind === "applied" ? evidence.plan : undefined;
    const skipPlannedStop =
      syncStorage !== undefined &&
      applied === undefined &&
      !(
        evidence.kind !== "absent" &&
        evidence.ownership?.some(
          (holding) => holding.providerId === plan.provider && holding.appIds.includes(plan.id),
        )
      );
    if (syncStorage !== undefined && provider.quiesceRetainedFileSync === undefined)
      return yield* new FileSyncStopError({
        engineId: pending.record.engineId,
        sessionRef: pending.record.appId,
        message: "The provider cannot prove retained sync writers are stopped.",
        remediation: "Restore the provider's retained file-sync support before retrying stop.",
      });
    const foreignGroups =
      evidence.kind === "orphans"
        ? evidence.groups.filter(
            (group) =>
              group.services.length > 0 && (group.appId !== plan.id || group.providerId !== plan.provider),
          )
        : [];
    const savedBundle =
      applied === undefined
        ? undefined
        : yield* fileSyncBundle(applied).pipe(
            mapFailureErrors((cause) => acceleratedStartStopError(target.app, cause)),
          );
    const prior =
      runtimeState === "idle"
        ? savedBundle?.kind === "accelerated"
          ? { status: "accelerated" as const, engineId: savedBundle.id, sessions: savedBundle.sessions }
          : undefined
        : yield* provider.inspectAppliedFileSync?.(plan) ?? Effect.succeed(undefined);
    const idleEngine =
      runtimeState === "idle" && usesFileSyncStorageMarker(provider, pending.record.engineIdentity)
        ? yield* acquireFileSyncEngine(pending.record.engineId).pipe(
            mapFailureErrors((cause) => acceleratedStartStopError(target.app, cause)),
          )
        : undefined;
    // Durable engine inventory can reconcile a preparing receipt, even though stop does not drain.
    const inventory =
      idleEngine !== undefined && retainsIdleFileSyncHistory(idleEngine)
        ? { engine: idleEngine, sessions: [], applied: [], pending: [] }
        : yield* withFileSyncStorage(
            syncStorage,
            recordedSessionInventory(target.app, pending, {
              prior,
              ...(idleEngine === undefined ? {} : { engine: idleEngine }),
            }).pipe(mapFailureErrors((cause) => acceleratedStartStopError(target.app, cause))),
          );
    const base = {
      provider,
      appliedFileSync: {
        status: "accelerated" as const,
        engineId: pending.record.engineId,
        sessions: [...inventory.applied, ...inventory.pending],
      },
      maybeFileSync: Option.some(inventory.engine),
      fileSyncAvailable: true,
      sessions: inventory.sessions,
      syncStorage,
      teardownPlan: applied === undefined ? plan : mergeAppliedPlan(applied, plan),
      foreignGroups,
    };
    return runtimeState === "idle"
      ? { ...base, kind: "idle" as const }
      : {
          ...base,
          kind: "running" as const,
          absentServices: new Set<string>(),
          retainedWriters: mergeAppliedPlan(applied, pending.plan),
          ...(skipPlannedStop ? { skipPlannedStop: true as const } : {}),
        };
  }
  const ref = target.app;
  const { bundle, appliedFileSync } = yield* inspectStopFileSync(target, provider, runtimeState);
  const recorded =
    runtimeState === "running" && appliedFileSync.status === "accelerated"
      ? target.phase === "applied"
        ? target.plan
        : usesFileSyncStorageMarker(provider)
          ? yield* registry.readAppliedPlanStrict(plan)
          : undefined
      : undefined;
  const syncStorage =
    runtimeState === "running" && appliedFileSync.status === "accelerated"
      ? yield* verifyFileSyncStorage(provider, {
          ...recorded,
          appId: ref.id,
          engineId: appliedFileSync.engineId,
          source: "applied plan",
        })
      : undefined;
  const engineId =
    appliedFileSync.status === "accelerated"
      ? appliedFileSync.engineId
      : runtimeState === "idle" && bundle?.kind === "accelerated"
        ? bundle.id
        : undefined;
  const maybeFileSync =
    engineId !== undefined
      ? yield* acquireFileSyncEngine(engineId).pipe(
          Effect.map(Option.some),
          Effect.catch(() => Effect.succeed(Option.none())),
        )
      : Option.none();
  const fileSyncAvailable = Option.isSome(maybeFileSync) && (yield* maybeFileSync.value.isAvailable);
  const sessions =
    fileSyncAvailable && Option.isSome(maybeFileSync)
      ? runtimeState === "idle" &&
        usesFileSyncStorageMarker(
          provider,
          target.phase === "applied" ? target.plan.engineIdentity : undefined,
        ) &&
        retainsIdleFileSyncHistory(maybeFileSync.value)
        ? []
        : yield* withFileSyncStorage(syncStorage, maybeFileSync.value.listSessions({ app: ref }))
      : [];
  const absentServices =
    runtimeState !== "idle" && appliedFileSync.status === "accelerated"
      ? absentPlannedServices(plan, yield* provider.list({ app: plan.id, includeUnplanned: true }))
      : new Set<string>();
  // An idle runtime runs no writer and idle stop flushes and removes nothing, so the
  // proof that guards writer shutdown does not apply; providers may not observe volumes then.
  if (
    runtimeState !== "idle" &&
    (appliedFileSync.status === "unknown" ||
      (appliedFileSync.status === "accelerated" &&
        (Option.isNone(maybeFileSync) ||
          maybeFileSync.value.id !== appliedFileSync.engineId ||
          !hasStopFileSyncCoverage(appliedFileSync.sessions, sessions, absentServices))))
  ) {
    return yield* Effect.fail(
      new FileSyncStopError({
        engineId:
          appliedFileSync.status === "accelerated"
            ? appliedFileSync.engineId
            : Option.isSome(maybeFileSync)
              ? maybeFileSync.value.id
              : "unavailable",
        sessionRef: String(sessions[0]?.ref ?? plan.id),
        message:
          appliedFileSync.status === "unknown"
            ? "Previous file sync state could not be verified; stopping may leave unsynchronized changes."
            : "An accelerated mount has no matching active file sync session.",
        remediation:
          "Inspect and repair the file sync session and provider state, then run the same command again.",
      }),
    );
  }

  const base = {
    provider,
    appliedFileSync,
    maybeFileSync,
    fileSyncAvailable,
    sessions,
    syncStorage,
    teardownPlan: plan,
    foreignGroups: [] as ReadonlyArray<AppliedOrphanGroup>,
  };
  return runtimeState === "idle"
    ? { ...base, kind: "idle" as const }
    : { ...base, kind: "running" as const, absentServices };
});

/** Execute a stop plan under the caller's app lock: runtime stop, foreign groups, and file sync. */
export const runStopPlan = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  plan: StopPlan,
  options: {
    readonly foreignRoot: AbsolutePath;
    readonly onForeignGroupsStopped?: (owners: ReadonlyArray<string>) => Effect.Effect<void, EventError>;
  },
) {
  const ref = target.app;
  const {
    provider,
    appliedFileSync,
    maybeFileSync,
    fileSyncAvailable,
    sessions,
    syncStorage,
    teardownPlan,
    foreignGroups,
  } = plan;
  yield* syncStorage?.check ?? Effect.void;
  // App workers retire only once the app's containers are proven stopped; a failed stop keeps them.
  const stopOutcome =
    plan.kind === "idle"
      ? yield* stopIdleApp(target, plan).pipe(Effect.as(undefined))
      : plan.skipPlannedStop === true
        ? undefined
        : yield* provider.bringDown({ app: teardownPlan.id, plan: teardownPlan }, { containers: "stop" });
  // Let the plan stop services in dependency order before checking for retained writers.
  const quiesceRetained = provider.quiesceRetainedFileSync;
  const retainedWriters = plan.kind === "running" ? plan.retainedWriters : undefined;
  const retained =
    retainedWriters === undefined || quiesceRetained === undefined
      ? undefined
      : yield* withFileSyncStorage(
          syncStorage,
          quiesceRetained({ plan: retainedWriters, containers: "stop" }),
        );
  yield* syncStorage?.check ?? Effect.void;
  const unplanned =
    plan.kind === "idle"
      ? undefined
      : yield* stopUnplannedContainers(teardownPlan, provider).pipe(
          Effect.tap(() => cleanupAppWorkers(ref, "stop")),
        );
  const foreignStopped =
    foreignGroups.length === 0
      ? undefined
      : yield* stopOrphans({ root: options.foreignRoot, groups: foreignGroups });
  const stoppedForeignGroups = foreignGroups.filter((group) =>
    group.services.some((service) => !isIdleRunStatus(service.status)),
  );
  if (
    stoppedForeignGroups.length > 0 &&
    foreignStopped !== undefined &&
    foreignStopped.servicesStopped.length > 0 &&
    options.onForeignGroupsStopped !== undefined
  ) {
    const owners = [...new Set(stoppedForeignGroups.map((group) => `${group.appId} (${group.providerId})`))];
    yield* options.onForeignGroupsStopped(owners);
  }
  const shutdownObservations: readonly ServiceShutdownObservation[] | undefined = mergeShutdownObservations(
    stopOutcome?.shutdownObservations,
    retained?.shutdownObservations,
    unplanned?.shutdownObservations,
    foreignStopped?.shutdownObservations,
  );
  const receipts =
    unplanned === undefined && foreignStopped === undefined
      ? undefined
      : mergeContainerReceipts(
          stopOutcome === undefined || stopOutcome.kind === "no-op" ? undefined : stopOutcome.containers,
          retained?.containers,
          unplanned?.containers,
          foreignStopped?.containers,
        );
  const servicesStopped = servicesTakenDown(receipts);

  if (plan.kind === "running" && appliedFileSync.status === "accelerated" && sessions.length > 0)
    yield* withFileSyncStorage(syncStorage, readyFileSyncTargets(provider, teardownPlan));
  if (
    appliedFileSync.status === "accelerated" &&
    Option.isSome(maybeFileSync) &&
    maybeFileSync.value.appLifecycle !== undefined
  ) {
    // An unfinished attempt may not have created any session yet; there is nothing to drain.
    if (plan.kind === "running" && sessions.length > 0)
      yield* withFileSyncStorage(syncStorage, maybeFileSync.value.appLifecycle.drain(ref));
  } else if (plan.kind === "running" && appliedFileSync.status === "accelerated") {
    yield* markUpgradeTeardown(teardownPlan.id);
    const terminate = terminateFileSyncSessions(
      ref,
      fileSyncAvailable ? sessions : undefined,
      plan.absentServices,
    );
    yield* withFileSyncStorage(
      syncStorage,
      Option.isSome(maybeFileSync)
        ? terminate.pipe(Effect.provideService(FileSyncEngine, maybeFileSync.value))
        : terminate,
    );
  }

  return {
    servicesStopped,
    ...(receipts === undefined ? {} : { containers: receipts }),
    ...(shutdownObservations === undefined ? {} : { shutdownObservations }),
    ...(foreignStopped === undefined ? {} : { foreignStopped }),
  };
});

export interface StoppedRuntime {
  readonly result: StopAppResult;
  readonly plan: AppPlanBase;
  /**
   * How the steps after the app went down ended. The caller raises a failure once it has finished its
   * own part of the stop.
   */
  readonly completion?: Exit.Exit<void, SdkStopAppError>;
  readonly checkStorage?: Effect.Effect<void, FileSyncStopError>;
}

/** Stop phase under the caller's app lock. */
export const stopAppWithPlanUnlocked = Effect.fnUntraced(function* <E>(
  target: ResolvedAppTarget,
  execution: {
    readonly runInitEvents: boolean;
    readonly eventApproval?: "checked";
    readonly prepared: StopPlan;
    readonly beforeStop?: Effect.Effect<void, E, EventService>;
    /** The Landofile event plan, when the caller resolved it to lock its volumes first. */
    readonly events?: PreparedLandofileEventPlan;
    /**
     * The target hooks and their tooling run from. It carries the desired plan when the caller
     * resolved one, so a stop never runs the event steps a provider record cannot hold.
     */
    readonly eventTarget?: ResolvedAppTarget;
  },
): Effect.fn.Return<StoppedRuntime, SdkStopAppError | E, StopAppServices> {
  const events = yield* EventService;
  const plan = target.plan;
  const ref = target.app;
  const { prepared: preflight, runInitEvents, beforeStop } = execution;
  yield* preflight.syncStorage?.check ?? Effect.void;
  const runtimeState = preflight.kind;
  const eventTarget = execution.eventTarget ?? target;
  const resolvedEvents =
    execution.events === undefined
      ? yield* resolveLandofileEventPlan(eventTarget)
      : yield* execution.events.announce.pipe(Effect.as(execution.events.resolved));
  const landofileEvents = resolvedEvents.outcome;
  const eventPlan =
    runtimeState === "idle"
      ? yield* idleStopEventPlan(resolvedEvents.plan, runInitEvents)
      : resolvedEvents.plan;

  if (runInitEvents) {
    if (execution.eventApproval !== "checked") yield* askAboutEventSteps(eventPlan, STOP_EVENTS);
    yield* runAppInitEvents(eventPlan);
  }

  yield* events.publish(
    PreAppStopEvent.make({
      eventName: "pre-app-stop",
      appRef: ref,
      providerId: plan.provider,
      timestamp: now(),
    }),
  );
  const preStop = PreStopEvent.make({ _tag: "pre-stop", scope: "app", app: ref, timestamp: now() });
  yield* publishAndRunAppEvent(eventPlan, "pre-stop", preStop);

  const teardownPlan = preflight.teardownPlan;
  const services = Object.values(teardownPlan.services).reverse();
  for (const service of services) {
    yield* events.publish(
      PreServiceStopEvent.make({
        eventName: "pre-service-stop",
        appRef: ref,
        serviceName: service.name,
        providerId: plan.provider,
        timestamp: now(),
      }),
    );
  }

  yield* beforeStop ?? Effect.void;
  const stopped = yield* runStopPlan(target, preflight, {
    foreignRoot: plan.identity?.appRoot ?? plan.root,
    onForeignGroupsStopped: Effect.fnUntraced(function* (owners) {
      const [owner, ...others] = owners;
      yield* events.publish(
        MessageInfoEvent.make({
          body:
            others.length === 0
              ? `Also stopped containers at this root that belong to ${owner}. They stay until that app is started or destroyed.`
              : `Also stopped containers at this root that belong to ${owners.join(", ")}. They stay until each app is started or destroyed.`,
          timestamp: now(),
        }),
      );
    }),
  });
  const { servicesStopped, containers: receipts, shutdownObservations } = stopped;

  const completion = yield* Effect.exit(
    Effect.gen(function* () {
      for (const service of services) {
        yield* events.publish(
          PostServiceStopEvent.make({
            eventName: "post-service-stop",
            appRef: ref,
            serviceName: service.name,
            providerId: plan.provider,
            timestamp: now(),
          }),
        );
      }

      yield* events.publish(
        PostAppStopEvent.make({
          eventName: "post-app-stop",
          appRef: ref,
          providerId: plan.provider,
          timestamp: now(),
        }),
      );
      const postStop = PostStopEvent.make({ _tag: "post-stop", scope: "app", app: ref, timestamp: now() });
      return yield* publishAndRunPostAppEvent(eventPlan, "post-stop", postStop);
    }),
  );
  if (Exit.hasInterrupts(completion)) yield* completion;

  return {
    result: {
      app: plan.name,
      runtimeState,
      outcome: servicesStopped.length > 0 ? "stopped" : "unchanged",
      servicesStopped,
      ...(receipts === undefined ? {} : { containers: receipts }),
      landofileEvents: (Exit.isSuccess(completion) ? completion.value : undefined) ?? landofileEvents,
      ...(shutdownObservations === undefined ? {} : { shutdownObservations }),
    },
    plan,
    completion: Exit.asVoid(completion),
    ...(preflight.syncStorage === undefined ? {} : { checkStorage: preflight.syncStorage.check }),
  };
});
