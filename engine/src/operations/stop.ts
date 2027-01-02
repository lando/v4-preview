import { basename } from "node:path";
import { hasCapturedLandofile } from "@lando/landofile/app-resolution";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd, withAppDiscovery } from "@lando/landofile/operation-discovery";
import type { StopAppError as SdkStopAppError, StopAppOptions, StopAppResult } from "@lando/sdk/app";
import {
  AppResolveError,
  type ComposeKeyRejectedError,
  FileSyncStopError,
  type LandofileLoadExpressionError,
} from "@lando/sdk/errors";
import type { AbsolutePath, AppPlanBase, AppRef, AppliedAppPlan, ProviderId } from "@lando/sdk/schema";
import {
  type AppPlanner,
  type EventService,
  type FileSystem,
  type LandofileService,
  type PathsService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Exit, Result } from "effect";

import {
  type ResolvedAppTarget,
  resolveDesiredAppTarget,
  resolveDesiredAppTargetAtRoot,
} from "../landofile/app-resolution.ts";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { routeOwnerFromPlan, routeOwnerFromRoot } from "../lifecycle/route-owner.ts";
import { withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import {
  verifyActiveVolumeCoordination,
  withPlanVolumeCoordination,
} from "../lifecycle/volume-coordination.ts";
import { planUsesEphemeralSteps } from "../planner/resource-capabilities.ts";
import {
  ApprovalsSettled,
  ProjectApprovalPrompt,
  ProjectApprovalRootPin,
  missingProjectApproval,
  pinProjectApprovalRoot,
  verifyNativeProjectRootPin,
} from "../project-approval/authorize.ts";
import { STOP_EVENTS, askAboutEventSteps } from "../project-approval/plan-exposure.ts";
import { TeardownProvider, requireOwningEngine, resolveAppPlacement } from "../providers/app-placement.ts";
import { readDiscardableStart, unfinishedStartRefusal } from "./accelerated-start-disposal.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import {
  type TeardownResolution,
  appliedStateTarget,
  missingRootAppliedTarget,
  teardownDesiredOrUnchanged,
  teardownResolutionAtRoot,
  validateResolvedAppTarget,
} from "./applied-state-target.ts";
import {
  type PreparedLandofileEventPlan,
  landofilePresentAt,
  prepareLandofileEventPlan,
  prepareWorkspaceStopEvents,
  withoutLandofileEvents,
} from "./landofile-events.ts";
import { listLeftovers } from "./owned-containers.ts";
import { validateRequested } from "./service-selection.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";
import { observeStopRuntime } from "./stop-idle.ts";
import {
  type StoppedRuntime,
  preflightStopApp,
  resolveStopEvidence,
  runStopPlan,
  stopAppWithPlanUnlocked,
} from "./stop-internal.ts";
import { journalPending, stopMissingRootStart } from "./stop-missing-root.ts";
import { type StoppedRealizations, stopOrphans, stopSupersededRealizations } from "./stop-realizations.ts";
import { withContainerReceipts } from "./stop-receipts.ts";
import { appRootExists, canonicalStopRoot } from "./stop-root.ts";
import { requestedStopServices, selectedStopRefusal, stopSelectedAppServices } from "./stop-selection.ts";

export type StopAppError = SdkStopAppError | ComposeKeyRejectedError | LandofileLoadExpressionError;
export type { StopAppOptions, StopAppResult } from "@lando/sdk/app";

export type StopAppAtRootOptions = StopAppOptions & { readonly providerId?: ProviderId };

type StopAppServices =
  | AppPlanner
  | EventService
  | LandofileService
  | PathsService
  | PrivateFileAccessService
  | RuntimeProviderRegistry
  | StateStore;
type WorkspaceStopMode = {
  readonly workspaceName: string;
  /** Stop by the record alone: read no Landofile and run none of its events. */
  readonly authoredSteps?: false;
};
type StopExecution<E = never> = {
  readonly reconcileApp?: AppRef;
  readonly revalidate: boolean;
  readonly requireAppliedEvidence: boolean;
  readonly runInitEvents?: boolean;
  readonly workspace?: WorkspaceStopMode;
  /** `applied` reads only this app's applied record; `teardown` also accepts orphan and inventory evidence. */
  readonly evidence?: "applied" | "teardown";
  /** No project folder exists, so there is no retained writer to verify or drain. */
  readonly missingRoot?: boolean;
  readonly beforeStop?: Effect.Effect<void, E, EventService>;
};

type StopScope = {
  readonly root: AbsolutePath;
  readonly rootExists: boolean;
  readonly options: StopAppOptions;
  readonly desired: Effect.Effect<ResolvedAppTarget, StopAppError, StopAppServices>;
  /** The cwd command keeps its missing-Landofile error; an explicit root reports unchanged. */
  readonly loadDesiredOnAbsent: boolean;
  readonly workspace?: WorkspaceStopMode;
};

type StopMode = "cwd" | "root" | "poweroff" | WorkspaceStopMode;

const unchangedResult = (app: string): StopAppResult => ({
  app,
  outcome: "unchanged",
  servicesStopped: [],
});

const withSuperseded = (result: StopAppResult, superseded: StoppedRealizations | undefined): StopAppResult =>
  superseded === undefined
    ? result
    : withShutdownObservations(
        withContainerReceipts(
          {
            ...result,
            outcome:
              result.outcome === "unchanged" && superseded.servicesStopped.length === 0
                ? ("unchanged" as const)
                : ("stopped" as const),
            servicesStopped: [...new Set([...superseded.servicesStopped, ...result.servicesStopped])],
          },
          superseded.containers,
          result.containers,
        ),
        superseded.shutdownObservations,
        result.shutdownObservations,
      );

/** Shared stop body; callers hold the app mutation lock and decide what happens to routes. */
const stopResolvedRuntime = Effect.fnUntraced(function* <E>(
  options: StopAppOptions | undefined,
  target: ResolvedAppTarget,
  execution: StopExecution<E>,
): Effect.fn.Return<StoppedRuntime, SdkStopAppError | E, StopAppServices> {
  const registry = yield* RuntimeProviderRegistry;
  const stateStore = yield* StateStore;
  let superseded: StoppedRealizations | undefined;
  let events: PreparedLandofileEventPlan | undefined;
  const requestedTarget = execution.revalidate ? yield* validateResolvedAppTarget(target) : target;
  const placement = yield* resolveAppPlacement(
    execution.reconcileApp ?? requestedTarget.app,
    requestedTarget.plan.provider,
    yield* TeardownProvider,
  );
  const pending =
    execution.missingRoot === true ? null : (yield* readDiscardableStart(requestedTarget.app)).pending;
  // Teardown acts on the record the provider kept: its services, mounts and identity are what is
  // running. Hooks and the tooling they call come from the current Landofile, never from that
  // record, so the event target is the caller's desired plan only while it still describes the
  // applied app; otherwise the applied target replans the Landofile at the root and skips it when
  // that file names another app, root, or provider.
  let validatedTarget = requestedTarget;
  if (placement.plan !== undefined && (pending === null || pending.phase === "completed")) {
    validatedTarget = {
      ...requestedTarget,
      phase: "applied",
      plan: placement.plan,
      root: placement.plan.root,
    };
  }
  const eventTarget =
    requestedTarget.phase === "applied" ||
    requestedTarget.plan.id !== validatedTarget.plan.id ||
    requestedTarget.plan.root !== validatedTarget.plan.root ||
    requestedTarget.plan.provider !== validatedTarget.plan.provider
      ? validatedTarget
      : requestedTarget;
  const { workspace } = execution;
  const runInitEvents = execution.runInitEvents !== false && workspace?.authoredSteps !== false;
  const prepareEvents =
    workspace === undefined
      ? prepareLandofileEventPlan(eventTarget)
      : workspace.authoredSteps === false
        ? Effect.succeed(withoutLandofileEvents(eventTarget))
        : prepareWorkspaceStopEvents(eventTarget, workspace.workspaceName);
  yield* registry.readAppliedPlanStrict(validatedTarget.plan);
  const owningProvider = yield* registry.select(validatedTarget.plan);
  const runtimeState = yield* observeStopRuntime(owningProvider, target.app.kind, [
    placement.plan,
    ...placement.superseded,
  ]);
  const selected = requestedStopServices(options);
  if (selected !== undefined) {
    // Only a name outside the applied plan may need a live leftover lookup.
    const leftovers =
      placement.plan === undefined ||
      selected.every((name) => Object.hasOwn(validatedTarget.plan.services, name)) ||
      runtimeState === "idle"
        ? []
        : yield* listLeftovers(validatedTarget.plan, owningProvider);
    const services = yield* validateRequested(
      validatedTarget.plan,
      selected,
      leftovers.map(({ service }) => String(service)),
    );
    const refusal = selectedStopRefusal({
      journal: pending !== null && pending.phase !== "completed" ? pending : undefined,
      rootExists: execution.missingRoot !== true,
      record: placement.plan === undefined ? "none" : "applied",
    });
    if (refusal !== undefined) return yield* Effect.fail(refusal);
    return {
      result: yield* stopSelectedAppServices(services, validatedTarget, {
        applied: placement.plan !== undefined,
        provider: owningProvider,
        runtimeState,
      }),
      plan: validatedTarget.plan,
    };
  }
  if (runtimeState === "running" && placement.superseded.length > 0) {
    // Preserve cross-provider ambiguity and validate inventories before stopping earlier names.
    yield* registry.resolveTeardownEvidence(validatedTarget.root, {
      ...validatedTarget.app,
      id: placement.plan?.id ?? placement.superseded[0]?.id ?? validatedTarget.app.id,
    });
    yield* preflightStopApp(validatedTarget, {
      evidence: execution.evidence ?? "teardown",
      observedState: runtimeState,
      missingRoot: execution.missingRoot === true,
    });
    const previousProvider = yield* registry.select(
      placement.plan ?? placement.superseded[0] ?? validatedTarget.plan,
    );
    yield* requireOwningEngine(previousProvider, target.app.kind, placement.superseded);
    if (placement.plan !== undefined && runInitEvents) {
      events = yield* prepareEvents;
      if (workspace === undefined) yield* askAboutEventSteps(events.resolved.plan, STOP_EVENTS);
    }
    superseded = yield* stopSupersededRealizations(placement.superseded, previousProvider);
    // The kept earlier names stay applied until the next start or destroy retires them, and
    // without a realization under the current name nothing else runs at this root.
    if (placement.plan === undefined)
      return {
        result: withSuperseded(
          { app: validatedTarget.plan.name, outcome: "unchanged", servicesStopped: [], runtimeState },
          superseded,
        ),
        plan: validatedTarget.plan,
      };
  }
  if (
    (pending === null || pending.phase === "completed") &&
    (execution.requireAppliedEvidence || superseded !== undefined)
  ) {
    const evidence = yield* resolveStopEvidence(
      validatedTarget.plan.root,
      validatedTarget.app,
      execution.evidence ?? "teardown",
    );
    switch (evidence.kind) {
      case "applied":
        break;
      case "orphans":
        return {
          result: withSuperseded(
            yield* stopOrphans({ root: validatedTarget.root, groups: evidence.groups }),
            superseded,
          ),
          plan: validatedTarget.plan,
        };
      // An ownership inventory with no observed container has nothing left to stop.
      case "owned":
      case "absent": {
        const stopped =
          runtimeState === "idle"
            ? yield* runStopPlan(
                validatedTarget,
                yield* preflightStopApp(validatedTarget, {
                  evidence: execution.evidence ?? "teardown",
                  observedState: runtimeState,
                }),
                { foreignRoot: validatedTarget.root },
              )
            : undefined;
        return {
          result: withSuperseded(
            {
              app: validatedTarget.plan.name,
              outcome: stopped !== undefined && stopped.servicesStopped.length > 0 ? "stopped" : "unchanged",
              servicesStopped: stopped?.servicesStopped ?? [],
              runtimeState,
              ...(stopped?.containers === undefined ? {} : { containers: stopped.containers }),
              ...(stopped?.shutdownObservations === undefined
                ? {}
                : { shutdownObservations: stopped.shutdownObservations }),
            },
            superseded,
          ),
          plan: validatedTarget.plan,
        };
      }
    }
  }
  const provider = owningProvider;
  const stopOptions = {
    runInitEvents,
    ...(workspace === undefined ? {} : { eventApproval: "checked" as const }),
    ...(execution.beforeStop === undefined ? {} : { beforeStop: execution.beforeStop }),
  };
  const stopped = yield* runtimeState === "idle"
    ? stopAppWithPlanUnlocked(validatedTarget, {
        ...stopOptions,
        prepared: yield* preflightStopApp(validatedTarget, {
          evidence: execution.evidence ?? "teardown",
          observedState: runtimeState,
          missingRoot: execution.missingRoot === true,
        }),
        eventTarget,
        ...(workspace === undefined ? {} : { events: yield* prepareEvents }),
      })
    : Effect.gen(function* () {
        // The Landofile can mount a volume the applied plan lacks. An ephemeral step's one-off
        // needs it under these locks, so it is taken here in order with the rest. Its skip notice
        // waits for the preflight, which must refuse an untrusted stop before anything is published.
        const prepared = events ?? (yield* prepareEvents);
        const eventPlan = prepared.resolved.plan;
        return yield* withPlanVolumeCoordination({
          plan: validatedTarget.plan,
          additionalPlans: [
            ...(placement.plan === undefined ? [] : [placement.plan]),
            ...(planUsesEphemeralSteps(eventPlan.events) ? [eventPlan] : []),
          ],
          provider,
          stateStore,
          body: Effect.fnUntraced(function* () {
            yield* verifyActiveVolumeCoordination(provider);
            const preflight = yield* preflightStopApp(validatedTarget, {
              evidence: execution.evidence ?? "teardown",
              observedState: runtimeState,
              missingRoot: execution.missingRoot === true,
            });
            return yield* stopAppWithPlanUnlocked(validatedTarget, {
              ...stopOptions,
              prepared: preflight,
              eventTarget,
              events: prepared,
            });
          }),
        });
      });
  return { ...stopped, result: withSuperseded(stopped.result, superseded) };
});

/** Public stop: halts the runtime, then withdraws the owner's published routes under the same lock. */
const stopAppWithResolvedPlan = (
  options: StopAppOptions | undefined,
  target: ResolvedAppTarget,
  execution: StopExecution,
): Effect.Effect<StoppedRuntime, SdkStopAppError, StopAppServices> =>
  withAppMutationLock(
    appLockTarget(target.plan),
    stopResolvedRuntime(options, target, execution).pipe(
      Effect.tap(({ plan, completion = Exit.void, checkStorage = Effect.void }) =>
        requestedStopServices(options) === undefined
          ? runAllAndMergeFailures<SdkStopAppError, StopAppServices>([
              completion,
              checkStorage.pipe(Effect.andThen(withdrawOwnerRoutes(routeOwnerFromPlan(plan)))),
            ])
          : completion,
      ),
    ),
  );

const haltResolvedRuntime = <E>(
  target: ResolvedAppTarget,
  execution: StopExecution<E>,
): Effect.Effect<StoppedRuntime, SdkStopAppError | E, StopAppServices> =>
  withAppMutationLock(
    appLockTarget(target.plan),
    stopResolvedRuntime({}, target, execution).pipe(Effect.tap(({ completion = Exit.void }) => completion)),
  );

/**
 * Halts the app runtime for restart and rebuild. Containers are stopped and kept, and published
 * routes are retained so hostnames keep resolving across the cycle; the start that follows reuses
 * or replaces each container and removes those of services the Landofile no longer defines.
 */
export const haltAppRuntime = Effect.fn("AppOperation.haltRuntime")(function* <E = never>(
  target?: ResolvedAppTarget,
  beforeStop?: Effect.Effect<void, E, EventService>,
): Effect.fn.Return<
  { readonly result: StopAppResult; readonly plan: AppPlanBase },
  StopAppError | E,
  StopAppServices
> {
  return yield* target === undefined
    ? resolveDesiredAppTarget("available", "existing").pipe(
        Effect.flatMap((resolved) =>
          haltResolvedRuntime<E>(resolved, {
            revalidate: false,
            requireAppliedEvidence: true,
            runInitEvents: false,
            evidence: "applied",
            ...(beforeStop === undefined ? {} : { beforeStop }),
          }),
        ),
      )
    : haltResolvedRuntime<E>(target, {
        revalidate: true,
        requireAppliedEvidence: hasCapturedLandofile(target),
        runInitEvents: false,
        evidence: "applied",
        ...(beforeStop === undefined ? {} : { beforeStop }),
      });
});

export const stopAppForTarget = Effect.fn("AppOperation.stopForTarget")(function* (
  options: StopAppOptions | undefined,
  target: ResolvedAppTarget,
  afterSuccess?: Effect.Effect<void>,
): Effect.fn.Return<StopAppResult, SdkStopAppError, StopAppServices> {
  return yield* stopAppWithResolvedPlan(options, target, {
    revalidate: true,
    requireAppliedEvidence: hasCapturedLandofile(target),
  }).pipe(
    Effect.tap(() => afterSuccess ?? Effect.void),
    Effect.map(({ result }) => result),
  );
});

/** Stop a root whose unfinished accelerated start means the desired plan must be the same app. */
const stopRetainedStart = Effect.fnUntraced(function* (
  scope: StopScope,
  pending: NonNullable<Effect.Success<ReturnType<typeof journalPending>>>,
  resolution: TeardownResolution,
): Effect.fn.Return<StopAppResult, StopAppError, StopAppServices> {
  if (!scope.rootExists) return yield* stopMissingRootStart(scope, pending, resolution);
  if (scope.workspace?.authoredSteps === false) return yield* unfinishedStartRefusal(scope.root, pending);
  const desired = yield* scope.desired;
  if (desired.root !== scope.root) {
    return yield* Effect.fail(
      new FileSyncStopError({
        engineId: pending.engineId,
        sessionRef: pending.appId,
        message: "The desired app root differs from the pending stop target.",
        remediation:
          "Restore the matching Landofile for the recorded app root, then run the same command again.",
      }),
    );
  }
  if (resolution.kind === "applied" && desired.app.id !== resolution.target.app.id) {
    return yield* Effect.fail(
      new FileSyncStopError({
        engineId: pending.engineId,
        sessionRef: pending.appId,
        message: "The desired app identity differs from pending applied runtime state.",
        remediation:
          "Restore the matching Landofile for the recorded app root, then run the same command again.",
      }),
    );
  }
  return (yield* stopAppWithResolvedPlan(scope.options, desired, {
    revalidate: false,
    requireAppliedEvidence: false,
    ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
  })).result;
});

/** The app id a root's journal and route owner use, from the strongest evidence at that root. */
const resolutionAppId = (root: AbsolutePath, resolution: TeardownResolution): string => {
  switch (resolution.kind) {
    case "applied":
      return String(resolution.target.app.id);
    case "orphans":
      return String(resolution.groups[0]?.appId ?? root);
    case "owned":
      return String(resolution.ownership[0]?.appIds[0] ?? basename(root));
    case "absent":
      return basename(root);
    default:
      return resolution satisfies never;
  }
};

const stopResolution = (
  scope: StopScope,
  evidence: TeardownResolution,
): Effect.Effect<StopAppResult, StopAppError, StopAppServices> => {
  const body = Effect.gen(function* () {
    const app = resolutionAppId(scope.root, evidence);
    const pending = yield* journalPending(scope.root, app);
    const selected = requestedStopServices(scope.options) !== undefined;
    // Without an applied plan only observed containers can still run, so a selected stop treats
    // retained volumes and ownership records like an app that never started.
    const unrecorded =
      evidence.kind === "orphans" && evidence.groups.some((group) => group.services.length > 0);
    if (selected) {
      const refusal = selectedStopRefusal({
        journal: pending,
        rootExists: scope.rootExists,
        record: evidence.kind === "applied" ? "applied" : unrecorded ? "unrecorded" : "none",
      });
      if (refusal !== undefined) return yield* Effect.fail(refusal);
    }
    const resolution: TeardownResolution =
      selected && evidence.kind !== "applied"
        ? { kind: "absent", root: evidence.root, landofilePresent: evidence.landofilePresent }
        : evidence;
    switch (resolution.kind) {
      case "applied": {
        const target = resolution.target;
        if (pending !== undefined) return yield* stopRetainedStart(scope, pending, resolution);
        return (yield* stopAppWithResolvedPlan(scope.options, target, {
          revalidate: false,
          requireAppliedEvidence: false,
          missingRoot: !scope.rootExists,
          ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
          ...(resolution.reconcileApp === undefined ? {} : { reconcileApp: resolution.reconcileApp }),
        })).result;
      }
      case "orphans": {
        if (pending !== undefined) return yield* stopRetainedStart(scope, pending, resolution);
        const result = yield* stopOrphans(resolution);
        yield* withdrawOwnerRoutes(routeOwnerFromRoot(result.app, scope.root));
        return result;
      }
      // An ownership inventory with no observed container has nothing left to stop.
      case "owned": {
        if (pending !== undefined) return yield* stopRetainedStart(scope, pending, resolution);
        yield* withdrawOwnerRoutes(routeOwnerFromRoot(app, scope.root));
        return unchangedResult(app);
      }
      case "absent": {
        if (pending !== undefined) return yield* stopRetainedStart(scope, pending, resolution);
        if (!scope.loadDesiredOnAbsent)
          return selected ? { ...unchangedResult(app), servicesKeptRunning: [] } : unchangedResult(app);
        return yield* teardownDesiredOrUnchanged(
          resolution,
          (desired) =>
            stopAppWithResolvedPlan(scope.options, desired, {
              revalidate: false,
              requireAppliedEvidence: true,
            }).pipe(Effect.map(({ result }) => result)),
          unchangedResult,
          scope.desired,
        );
      }
      default: {
        const unreachable: never = resolution;
        return unreachable;
      }
    }
  });
  return body.pipe(
    Effect.map(
      (result): StopAppResult =>
        result.outcome === "unchanged" ? result : { ...result, outcome: "stopped" },
    ),
  );
};

const stopAtRoot = Effect.fnUntraced(function* <E, R>(
  requested: string,
  options: StopAppOptions,
  mode: StopMode,
  rootExistsAt: (root: AbsolutePath) => Effect.Effect<boolean, E, R>,
) {
  const root = yield* canonicalStopRoot(requested);
  const workspace = typeof mode === "object";
  if (workspace && root !== requested)
    return yield* new AppResolveError({
      reason: "mismatch",
      detail: "canonical-root",
      message: "The recorded workspace folder now points to another folder.",
      remediation: "Restore the workspace folder to its recorded path before retrying.",
    });
  return yield* withAppMutationLock(
    { kind: "user", id: root, root },
    Effect.gen(function* () {
      const rootExists = yield* rootExistsAt(root);
      const stop = Effect.gen(function* () {
        // Workspace teardown uses recorded ownership, not the Landofile to disambiguate it.
        const present = workspace ? Result.succeed(false) : yield* landofilePresentAt(root);
        // Both authored forms present is still a Landofile at this root; the loader decides.
        const landofilePresent = Result.isSuccess(present) ? present.success : true;
        const targetFor = rootExists
          ? appliedStateTarget
          : (plan: AppliedAppPlan) => missingRootAppliedTarget(plan, root);
        const resolution = yield* teardownResolutionAtRoot(root, landofilePresent, targetFor);
        return yield* stopResolution(
          {
            root,
            rootExists,
            options,
            desired:
              mode === "cwd"
                ? resolveDesiredAppTarget("available", "existing")
                : resolveDesiredAppTargetAtRoot(root, "available", "existing"),
            loadDesiredOnAbsent: mode === "cwd",
            ...(workspace ? { workspace: mode } : {}),
          },
          resolution,
        );
      });
      if (!workspace && (mode !== "poweroff" || !rootExists)) return yield* stop;

      const invocation = yield* ProjectApprovalRootPin;
      const pin = rootExists
        ? yield* Effect.tryPromise({
            try: async () => {
              if (invocation !== undefined && (await verifyNativeProjectRootPin(invocation)).root === root)
                return invocation;
              const selected = await pinProjectApprovalRoot(root);
              if ((await verifyNativeProjectRootPin(selected)).root !== root)
                throw new Error("Recorded project root changed");
              return selected;
            },
            catch: () => missingProjectApproval(root, [{ kind: "project-root", file: root, path: [] }]),
          })
        : undefined;
      const pinned = stop.pipe(
        Effect.provideService(ProjectApprovalRootPin, pin),
        Effect.provideService(ProjectApprovalPrompt, { allowed: false }),
      );
      return yield* workspace
        ? withAppDiscovery(
            root,
            pinned.pipe(
              Effect.provideService(RuntimeCwd, root),
              Effect.provideService(ApprovalsSettled, true),
            ),
          )
        : pinned;
    }),
  );
});

export const stopApp = Effect.fn("AppOperation.stop")(function* (
  options: StopAppOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<StopAppResult, StopAppError, StopAppServices> {
  if (target !== undefined) return yield* stopAppForTarget(options, target);
  const discovered = yield* findAppRoot();
  // A discovered root, or the working directory, exists by construction.
  return yield* stopAtRoot(discovered ?? (yield* discoveryCwd()), options, "cwd", () => Effect.succeed(true));
});

/**
 * Stop the app recorded at one canonical root. The root lock is acquired before any provider
 * evidence is read, so a concurrent start or stop at the same root cannot invalidate the evidence
 * between resolution and mutation. `providerId` restricts every evidence read to that provider.
 */
export const stopAppAtRoot = Effect.fn("AppOperation.stopAtRoot")(function* (
  root: string,
  options: StopAppAtRootOptions = {},
  mode: Exclude<StopMode, "cwd"> = "root",
): Effect.fn.Return<StopAppResult, StopAppError, StopAppServices | FileSystem> {
  const { providerId, ...stopOptions } = options;
  const effect = stopAtRoot(root, stopOptions, mode, appRootExists);
  return yield* providerId === undefined
    ? effect
    : effect.pipe(Effect.provideService(TeardownProvider, providerId));
});
