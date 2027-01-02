import { withAppStorageActivation, withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import type { StartAppOptions, StartAppResult, StorageResetRequest } from "@lando/sdk/app";
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { PendingStartScopeError, type ServiceStorageResetError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import type {
  AppPlan,
  AppPlanBase,
  AppliedAppPlan,
  FileSyncSessionInfo,
  LandoCommandWarning,
  PreparedFileSyncTarget,
  ServiceName,
} from "@lando/sdk/schema";
import {
  EventService,
  type FileSyncError,
  RouterService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import {
  type DesiredAppTarget,
  type ResolvedAppTarget,
  reloadAppTarget,
  reloadAppliedTargetAsDesired,
  withTargetPlan,
} from "../landofile/app-resolution.ts";
import { activationWaves } from "../lifecycle/activation-waves.ts";
import { reconcileDotenvFiles } from "../lifecycle/dotenv-files.ts";
import { finishInterruptedRestores } from "../lifecycle/interrupted-restores.ts";
import { routeUrlRouterError } from "../lifecycle/route-url-bindings.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { withLaunchVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { assertParkedServicesSupported } from "../planner/resource-capabilities.ts";
import { ensureAppPlacementState } from "../providers/app-placement.ts";
import { matchesAppPlanIdentity } from "../providers/app-plan-identity.ts";
import { type PreparedRuntimeProvider, prepareProvider } from "../providers/prepared.ts";
import { withArtifactOutcomes } from "../services/build-artifact-outcomes.ts";
import { registerBuildRedaction } from "../services/build-redaction.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { realizesApp } from "../services/execution-identity.ts";
import { withOperationImages } from "../services/operation-images.ts";
import { acquireDatabaseImages, retryDatabaseImages } from "../services/source-artifact.ts";
import { resolvePendingAcceleratedStart } from "./accelerated-start-journal.ts";
import { recordedStartCommand } from "./accelerated-start-record.ts";
import {
  activationStorageRecords,
  checkActivationStorage,
  pendingStartStorageRecord,
  withRecordedActivationStorage,
} from "./app-activation-storage.ts";
import { refuseTakenAppId, withIdCollisionAdvice } from "./app-id-collision.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import { requireAcquiredCheckpointImages } from "./checkpoint-seed-image.ts";
import { claimAppDataIdentity, claimDataIdentityBeforeRetirement } from "./data-identity-claim.ts";
import { reconcileDesiredDataIdentity } from "./data-identity-reconcile.ts";
import { assessDataVersions } from "./data-version-admission.ts";
import { type DataUpgrade, awaitsImage, withContracts } from "./data-version-types.ts";
import { EVENTS_BEFORE_FIRST_BUILD, hasActiveStep, stepsCanPrepareBuild } from "./event-step-availability.ts";
import { runAppInitEvents } from "./events.ts";
import { validateDesiredFileSyncEngine } from "./file-sync-acquire.ts";
import { preflightSelectedStartFileSync } from "./file-sync-plan.ts";
import { requireSelectableRouter } from "./global-consumer-admission.ts";
import { parkedServiceNames } from "./parked-start.ts";
import { requirePendingStartScope, sameStartSelection } from "./pending-start-scope.ts";
import { findBuildInputIssues, requireBuildInputs } from "./preflight-build-inputs.ts";
import { publishRecipeOptionWarnings } from "./recipe-options.ts";
import { renamedFolderWarnings } from "./renamed-folder-warning.ts";
import { type SecretCheck, makeSecretCheck, usesSecrets } from "./secret-check.ts";
import { preflightSelectedRelaunch } from "./selected-relaunch.ts";
import { selectRebuildPlan, selectRestartPlan } from "./service-selection.ts";
import { type StartManagedScope, fileSyncSessionFailure } from "./start-file-sync.ts";
import { rotateChangedFileSync } from "./start-file-sync-rotation.ts";
import {
  type StartAppError,
  ensureStartTransactionConsistent,
  launchAdmittedApp,
  preflightStartAppDrain,
} from "./start-internal.ts";
import { type PreparedStartOverlays, prepareStartOverlays, projectStartOverlays } from "./start-overlays.ts";
import { preflightStart, selectStartPlan } from "./start-preflight.ts";
import { launchAdmittedSelectedStart } from "./start-selected.ts";
import { publishLocalOverrideWarnings } from "./start-warnings.ts";
import { preflightStopApp } from "./stop-internal.ts";
import {
  type AdmittedStorageReset,
  admitResetEngine,
  proveStorageReset,
  resetCoordinationProvider,
  withFreshResetActivation,
} from "./storage-reset-admission.ts";
import { type ReviewedStorageReset, planReviewedStorageReset } from "./storage-reset-approval.ts";
import { selectionRequired } from "./storage-reset-refusals.ts";
import type { StorageResetSelection } from "./storage-reset-selection.ts";
import {
  refuseUnfinishedRename,
  retireSupersededRealizations,
  validateSelectedRename,
} from "./superseded-realizations.ts";
import {
  type JudgeAcquired,
  type JudgeBuilt,
  type OpenData,
  type PrepareUpgrade,
  withUpgradeRestorePoints,
} from "./upgrade-restore-points.ts";
import { AuthoredServices } from "./upgrade-restore-remediation.ts";
import {
  publishPlacementVolumeTransitionNotices,
  withVolumeTransitionNotices,
} from "./volume-transition-notice.ts";
import { requireWorktreeLaunch } from "./worktree-seed-guard.ts";

const admitted: unique symbol = Symbol("admitted app activation");

interface AdmittedBase {
  readonly waves: readonly (readonly ServiceName[])[];
  readonly [admitted]: true;
  readonly target: DesiredAppTarget;
  readonly provider: PreparedRuntimeProvider;
  readonly placement: Effect.Success<ReturnType<typeof ensureAppPlacementState>>;
  readonly dataUpgrades: readonly DataUpgrade[];
  readonly prepareUpgrade: PrepareUpgrade;
  /** Its session serves the applies once a check opened it. */
  readonly secrets: SecretCheck;
  /** What a restart or rebuild finishes while the app still runs, so its failure stops nothing. */
  readonly beforeStop: BeforeStop;
  readonly recheckFileSync: Effect.Effect<void, FileSyncError>;
  /** Retries database images admission could not acquire and judges them, before anything stops. */
  readonly acquireImages: ReturnType<JudgeAcquired>;
  /** Judges the database images a build made, before anything stops. */
  readonly judgeBuilt: JudgeBuilt;
  readonly openData: OpenData;
  readonly dataVersionChanges: () => StartAppResult["dataVersionChanges"];
  /** Services an unfinished accelerated start removed when admission resumed it. */
  readonly removedByResume: ReadonlyArray<string>;
}
export interface AdmittedApp extends AdmittedBase {
  readonly scope: "app";
  readonly overlays: PreparedStartOverlays;
  readonly preparedTargets: readonly PreparedFileSyncTarget[] | undefined;
}
export interface AdmittedServices extends AdmittedBase {
  readonly scope: "services";
  readonly selectedPlan: AppPlan;
  readonly overlays: PreparedStartOverlays;
  /** The current applied plan, read after any resume; restart refuses without one. */
  readonly appliedPlan: AppliedAppPlan | undefined;
  readonly preparedTargets: readonly PreparedFileSyncTarget[] | undefined;
  /** Set only by admission, only for an operation that asked for a reset. */
  readonly storageReset?: AdmittedStorageReset | undefined;
}
export type AdmittedStartServices = AdmittedServices & { readonly storageReset?: undefined };
export type AdmittedStorageResetServices = AdmittedServices & { readonly storageReset: AdmittedStorageReset };

/**
 * Whether an event step, or the build of a service that starts earlier, can still write the file of a
 * secret. The start then leaves files to its check after `pre-start`.
 */
const startCanWriteFiles = (plan: AppPlan, waves: AdmittedBase["waves"]) =>
  waves.length > 1 || EVENTS_BEFORE_FIRST_BUILD.some((event) => hasActiveStep(plan, event));

const makeBeforeStop = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlan;
  readonly target: DesiredAppTarget;
  readonly provider: PreparedRuntimeProvider;
  readonly overlays: PreparedStartOverlays;
  readonly secrets: SecretCheck;
  /** Set when every selected service gets a new container. */
  readonly checkAll: ReturnType<SecretCheck["all"]> | undefined;
}) {
  const { provider, overlays, secrets, checkAll } = input;
  if (checkAll !== undefined) yield* checkAll;
  const { plan, certificates } = yield* prepareServiceCertificates(input.plan);
  if (checkAll !== undefined || !Object.values(plan.services).some(usesSecrets))
    return { plan, certificates, unsettled: false };
  const projected = yield* projectStartOverlays(plan, input.target.app, overlays, provider);
  const unsettled = yield* secrets.changed({ ...projected, afterStop: true });
  return { plan, certificates, unsettled };
});
export type BeforeStop = ReturnType<typeof makeBeforeStop>;

interface StartActivation {
  readonly operation: "start";
  readonly target: ResolvedAppTarget;
  readonly services: ReadonlyArray<ServiceName> | undefined;
  /** Park exactly `services`; their prerequisites start normally. */
  readonly park?: boolean | undefined;
  readonly reconcile?: boolean | undefined;
  readonly signal: AbortSignal | undefined;
  readonly noSnapshot?: boolean | undefined;
  readonly managed: StartManagedScope | undefined;
  readonly pendingStartPolicy?: StartExecution["pendingStartPolicy"];
  readonly transformPlan?: StartExecution["transformPlan"];
  readonly resetStorage?: never;
  readonly reviewed?: never;
}
export interface StorageResetActivation
  extends Omit<StartActivation, "services" | "park" | "resetStorage" | "reviewed"> {
  readonly services: readonly [ServiceName, ...ServiceName[]];
  readonly park?: never;
  readonly resetStorage: StorageResetRequest;
  readonly reviewed?: ReviewedStorageReset;
}
interface RestartActivation {
  readonly operation: "restart";
  readonly target: ResolvedAppTarget;
  readonly services: ReadonlyArray<ServiceName> | undefined;
  readonly reconcile?: boolean | undefined;
  readonly signal: AbortSignal | undefined;
  readonly noSnapshot?: boolean | undefined;
  readonly managed: StartManagedScope | undefined;
}
interface RebuildActivation extends Omit<RestartActivation, "operation" | "reconcile"> {
  readonly operation: "rebuild";
}

type AppActivationError = StartAppError;
type AppActivationServices =
  | Effect.Services<ReturnType<typeof launchAdmittedApp>>
  | Effect.Services<ReturnType<typeof reloadAppTarget>>;
type ResetActivationError = AppActivationError | ServiceStorageResetError;
type ActivationBody<A, E, R, Admission> = (admission: Admission) => Effect.Effect<A, E, R>;
type OrdinaryActivation = StartActivation | RestartActivation | RebuildActivation;
type OrdinaryActivationCall<A, E, R> = [
  OrdinaryActivation,
  ActivationBody<A, E, R, AdmittedApp | AdmittedStartServices>,
];
type StorageResetCall<A, E, R> = [
  StorageResetActivation,
  ActivationBody<A, E, R, AdmittedStorageResetServices>,
];
type ActivationCall<A, E, R> = OrdinaryActivationCall<A, E, R> | StorageResetCall<A, E, R>;

const isStorageResetCall = <A, E, R>(call: ActivationCall<A, E, R>): call is StorageResetCall<A, E, R> =>
  call[0].operation === "start" && call[0].resetStorage !== undefined;

function activate<A, E, R, TE, TR>(
  resolved: Effect.Effect<ResolvedAppTarget, TE, TR>,
  ...call: ActivationCall<A, E, R>
): Effect.Effect<A, E | TE | ResetActivationError, R | TR | AppActivationServices> {
  const [request] = call;
  return withVolumeTransitionNotices(
    withAppMutationLock(
      appLockTarget(request.target.plan),
      Effect.scopedWith(
        Effect.fnUntraced(function* (activationScope) {
          const reviewed = request.operation === "start" ? request.reviewed : undefined;
          let target: DesiredAppTarget = yield* reconcileDesiredDataIdentity(
            yield* requireDesiredTarget(yield* resolved),
            { capabilities: "live", purpose: "create" },
          );
          if (request.operation === "start" && request.transformPlan !== undefined) {
            target = withTargetPlan(target, request.transformPlan(target.plan));
          }
          let plan = target.plan;
          // Reload and identity reconciliation can replace the plan. Check what will actually run
          // under the lock, before placement and activation.
          const checkedStart =
            request.operation === "start" && request.resetStorage === undefined
              ? yield* preflightStart(plan, request)
              : undefined;
          const verifySeed = target.app.kind === "user" ? yield* requireWorktreeLaunch(plan) : Effect.void;
          if (target.app.kind === "user" && target.landofile)
            yield* publishRecipeOptionWarnings(target.landofile);
          let scoped = false;
          let selectedPlan = plan;
          let resetSelection: StorageResetSelection | undefined;
          switch (request.operation) {
            case "restart":
              scoped = request.services !== undefined && request.services.length > 0;
              if (scoped) selectedPlan = yield* selectRestartPlan(plan, request.services);
              break;
            case "start":
            case "rebuild": {
              scoped = request.services !== undefined && request.services.length > 0;
              if (request.operation === "start" && request.resetStorage === undefined) {
                selectedPlan = checkedStart ?? (yield* selectStartPlan(plan, request));
                break;
              }
              if (request.operation === "rebuild") {
                if (scoped) selectedPlan = yield* selectRebuildPlan(plan, request.services);
                break;
              }
              // Selection and its approval are pure plan math, so they run before any provider call
              // and before an accelerated-start resume can mutate the app.
              const { relaunchPlan, ...selection } = yield* planReviewedStorageReset(
                plan,
                request.services,
                request,
              );
              resetSelection = selection;
              selectedPlan = relaunchPlan;
              break;
            }
            default:
              return request satisfies never;
          }
          // A step can still write them. The build itself then says what it can't read.
          if (!stepsCanPrepareBuild(plan, request.operation))
            yield* requireBuildInputs(yield* findBuildInputIssues(selectedPlan, target), target);
          const waves = yield* activationWaves(selectedPlan);
          yield* requireSelectableRouter(plan);
          const routeError = routeUrlRouterError(plan, yield* RouterService);
          if (routeError !== undefined) return yield* routeError;
          const registry = yield* RuntimeProviderRegistry;
          const recorded = yield* registry.readAppliedPlanStrict(plan);
          const previouslyAppliedPlan = recorded && realizesApp(recorded, plan) ? recorded : undefined;
          let placement = yield* ensureAppPlacementState(target.app, plan.provider);
          yield* validateSelectedRename(target, placement.superseded, scoped);
          const pending =
            placement.superseded.length === 0
              ? yield* resolvePendingAcceleratedStart(target.app, plan)
              : null;
          const services = scoped ? Object.values(selectedPlan.services).map(({ name }) => name) : undefined;
          const parked = parkedServiceNames(selectedPlan);
          let resumed: StartAppResult | undefined;
          const sameSelection = pending !== null && sameStartSelection(pending.record, selectedPlan, scoped);
          const sameAttempt = sameSelection && request.operation === "start" && resetSelection === undefined;
          if (
            request.operation === "start" &&
            request.pendingStartPolicy === "same-scope" &&
            pending &&
            !sameAttempt
          ) {
            const command = recordedStartCommand(pending.record);
            return yield* new PendingStartScopeError({
              message: `Cannot start the selected services while an unfinished \`${command}\` is pending.`,
              remediation: `Run \`${command}\` in the app root to finish that attempt, then retry tooling.`,
            });
          }
          if (pending !== null && resetSelection === undefined)
            yield* requirePendingStartScope(pending, selectedPlan, scoped);
          const selectedProvider = yield* registry.select(plan);
          yield* assertParkedServicesSupported(
            plan.provider,
            selectedProvider.capabilities,
            [...parked, ...(pending?.record.parkedServices ?? [])].map(String),
          );
          const { kind } = target.app;
          const userApp = kind === "user";
          const strictPrior =
            userApp && previouslyAppliedPlan && matchesAppPlanIdentity(previouslyAppliedPlan, target.app)
              ? previouslyAppliedPlan
              : undefined;
          const inventory = userApp
            ? yield* activationStorageRecords(
                plan,
                selectedProvider,
                previouslyAppliedPlan !== undefined &&
                  strictPrior === undefined &&
                  placement.plan === undefined,
              )
            : [];
          const priorPlacement = [
            pending === null ? undefined : pendingStartStorageRecord(pending),
            placement.plan,
            ...placement.superseded,
            strictPrior,
            ...inventory,
          ];
          const holding = userApp
            ? priorPlacement.find((record) => isPodmanStorageIdentity(record?.engineIdentity))
            : undefined;
          yield* checkActivationStorage(selectedProvider, kind, priorPlacement, "before-preparation");
          const returning = scoped ? new Set(services) : "all";
          const discardedStores = new Set(resetSelection?.reset.map((entry) => entry.store.name) ?? []);
          const prepare = yield* Effect.cached(prepareProvider(selectedProvider));
          const stateStore = yield* StateStore;
          const withAuthoredServices = Effect.provideService(
            AuthoredServices,
            target.landofile?.document.services,
          );
          const assess = (assessed: AppPlanBase) =>
            assessDataVersions(
              assessed,
              placement.plan === undefined ? placement.superseded : [placement.plan, ...placement.superseded],
              prepare,
              discardedStores,
            ).pipe(Effect.provideService(StateStore, stateStore), withAuthoredServices);
          if (pending !== null && !sameAttempt) {
            if (holding !== undefined) {
              // Idle admission can defer the marker check, but resuming can already mutate the app.
              yield* prepare;
              yield* checkActivationStorage(selectedProvider, kind, priorPlacement);
            }
            const { signal, managed } = request;
            resumed = yield* withRecordedActivationStorage(
              holding,
              startAppForTarget(
                {
                  ...(signal === undefined ? {} : { signal }),
                  ...(request.noSnapshot === undefined ? {} : { noSnapshot: request.noSnapshot }),
                  ...(pending.record.parkedServices === undefined
                    ? pending.record.services === undefined
                      ? {}
                      : { services: pending.record.services }
                    : { services: pending.record.parkedServices, park: true }),
                },
                target,
                managed?.resume ?? managed,
                {
                  beforeStart: managed?.resume?.beforeStart ?? Effect.void,
                  ...("transformPlan" in request && request.transformPlan !== undefined
                    ? { transformPlan: request.transformPlan }
                    : {}),
                },
              ),
            );
            placement = yield* ensureAppPlacementState(target.app, plan.provider);
            if (!sameSelection) {
              const events = yield* EventService;
              yield* events.publish(
                MessageInfoEvent.make({
                  body: `Recovered unfinished \`${recordedStartCommand(pending.record)}\` before continuing.`,
                  timestamp: DateTime.nowUnsafe(),
                }),
              );
            }
          }
          if (request.operation === "start" && scoped)
            yield* preflightSelectedStartFileSync(selectedPlan, placement.plan);
          yield* validateDesiredFileSyncEngine(request.operation === "start" ? selectedPlan : plan);
          const overlays = yield* prepareStartOverlays(
            withTargetPlan(target, selectedPlan),
            selectedProvider,
          );
          const provider = yield* prepare;
          const verifyPlacement = checkActivationStorage(
            selectedProvider,
            kind,
            resumed === undefined
              ? priorPlacement
              : [placement.plan, ...placement.superseded, ...(userApp ? priorPlacement : [])],
          );
          yield* verifyPlacement;
          const hasAppliedState = placement.plan !== undefined || placement.superseded.length > 0;
          const freshStorage =
            !hasAppliedState && recorded === undefined && pending === null && inventory.length === 0;
          const resetAdmission =
            resetSelection === undefined
              ? undefined
              : yield* admitResetEngine({
                  plan,
                  selection: resetSelection,
                  provider,
                  reviewed,
                  freshStorage,
                });
          const activatePrepared = Effect.fnUntraced(function* () {
            let folderWarnings: readonly LandoCommandWarning[] = [];
            if (placement.plan === undefined) {
              yield* refuseTakenAppId(target, provider, recorded);
              // A folder that applied under another name is not new here, so its data comes along.
              if (placement.superseded.length === 0) folderWarnings = yield* renamedFolderWarnings(target);
            }
            // Before any volume lock: a pull can take minutes, and nothing has stopped yet.
            const sourceOptions = {
              refresh: request.operation === "rebuild",
              stateStore,
              events: yield* EventService,
              redactor: (yield* registerBuildRedaction(selectedPlan)).redactor,
            };
            const images = yield* acquireDatabaseImages({
              provider,
              services: Object.values(selectedPlan.services),
              options: sourceOptions,
            });
            const wholeApp = selectedPlan === plan;
            plan = withContracts(plan, images.contracts);
            selectedPlan = wholeApp ? plan : withContracts(selectedPlan, images.contracts);
            target = withTargetPlan(target, plan);
            // Retiring a name and rotating file sync can replace containers while keeping their data.
            const assessment = yield* assess(selectedPlan);
            if (!scoped)
              yield* claimDataIdentityBeforeRetirement(target, placement.superseded, provider).pipe(
                withIdCollisionAdvice(target, provider),
              );
            const secrets = makeSecretCheck({ provider, app: plan, scope: activationScope });
            const checkAllSecrets = yield* Effect.cached(
              request.operation === "start" && startCanWriteFiles(plan, waves)
                ? secrets.all(selectedPlan, { files: false, images: "none" })
                : secrets.all(selectedPlan, {
                    images: request.operation === "rebuild" ? "every" : "projected",
                  }),
            );
            const beforeStop = yield* Effect.cached(
              makeBeforeStop({
                plan: selectedPlan,
                target,
                provider,
                overlays,
                secrets,
                checkAll:
                  request.operation !== "restart" ||
                  request.reconcile === true ||
                  placement.superseded.length > 0
                    ? checkAllSecrets
                    : undefined,
              }),
            );
            const preflightRelaunch = Effect.gen(function* () {
              const stop = yield* preflightStopApp(target, { evidence: "applied" });
              const { appliedFileSync, maybeFileSync } = stop;
              if (appliedFileSync.status !== "accelerated" || Option.isNone(maybeFileSync))
                return { stop, recheck: Effect.void };
              const check = Effect.fnUntraced(function* (sessions: readonly FileSyncSessionInfo[]) {
                for (const session of sessions) {
                  if (scoped && !Object.hasOwn(selectedPlan.services, session.service)) continue;
                  const failure = fileSyncSessionFailure(appliedFileSync.engineId, session);
                  if (failure !== undefined) return yield* Effect.fail(failure);
                }
              });
              yield* check(stop.sessions);
              // Image acquisition and builds can outlast the session we just observed.
              const recheck = Effect.suspend(() =>
                maybeFileSync.value.listSessions({ app: target.app }),
              ).pipe(Effect.flatMap(check));
              return { stop, recheck };
            });
            const prepareTransitions = Effect.fnUntraced(function* (prepareUpgrade: PrepareUpgrade) {
              yield* verifyPlacement;
              if (!scoped && placement.superseded.length > 0) {
                yield* checkAllSecrets;
                yield* prepareUpgrade;
              }
              const retired = yield* retireSupersededRealizations(target, placement.superseded, {
                provider,
                selectedServices: scoped,
              });
              if (request.operation === "start" && !scoped)
                yield* rotateChangedFileSync(
                  target,
                  provider,
                  checkAllSecrets.pipe(Effect.andThen(prepareUpgrade)),
                );
              return retired;
            });
            // Rotation and retirement can replace the original too. Hold their volumes before capture.
            const { offlineChecks, dataUpgrades, unverified } = assessment;
            // Offline checks can stop volume users, and retirement can remove old containers.
            // Both happen before the regular relaunch preflight sees the post-retirement state.
            if (
              request.operation !== "start" &&
              (offlineChecks.length > 0 || placement.superseded.length > 0)
            ) {
              yield* refuseUnfinishedRename(target.app, placement.superseded);
              const { recheck } = yield* preflightRelaunch;
              if (offlineChecks.length > 0) {
                yield* beforeStop;
                yield* recheck;
              }
            }
            const judgedLater = Object.values(selectedPlan.services).some(awaitsImage);
            const capture =
              (hasAppliedState && (offlineChecks.length > 0 || judgedLater)) ||
              dataUpgrades.length > 0 ||
              (request.operation !== "start" && unverified.length > 0);
            const retiredBeforeCapture = capture
              ? undefined
              : yield* prepareTransitions(Effect.void).pipe(withIdCollisionAdvice(target, provider));
            const withRestorePoints = withUpgradeRestorePoints({
              plan: selectedPlan,
              desiredPlan: plan,
              provider,
              upgrades: dataUpgrades,
              offlineChecks,
              unverified,
              stopsFirst: request.operation !== "start",
              assess,
              discardedStores,
              noSnapshot: request.noSnapshot,
              returning,
            });
            const launch = withRestorePoints(
              Effect.fnUntraced(function* ({
                prepareUpgrade,
                judgeAcquired,
                judgeBuilt,
                openData,
                changes,
                upgrades,
              }) {
                const retired = capture ? yield* prepareTransitions(prepareUpgrade) : retiredBeforeCapture;
                yield* claimAppDataIdentity(target);
                // The claim makes the next start look like any other, so the warning cannot wait for this one.
                yield* publishCommandWarnings(folderWarnings);
                let recheckFileSync: Effect.Effect<void, FileSyncError> = Effect.void;
                let preparedTargets: readonly PreparedFileSyncTarget[] | undefined;
                switch (request.operation) {
                  case "start":
                    preparedTargets = yield* preflightStartAppDrain(
                      target,
                      undefined,
                      scoped ? selectedPlan : undefined,
                    );
                    break;
                  case "restart":
                  case "rebuild": {
                    const { stop, recheck } = yield* preflightRelaunch;
                    recheckFileSync = recheck;
                    yield* preflightStartAppDrain(target, stop);
                    break;
                  }
                  default:
                    return request satisfies never;
                }
                if (!retired) yield* ensureStartTransactionConsistent(target);
                let appliedPlan: AppliedAppPlan | undefined;
                if (scoped) {
                  appliedPlan =
                    request.operation === "start"
                      ? placement.plan
                      : yield* preflightSelectedRelaunch(target, selectedPlan, {
                          operation: request.operation,
                          provider,
                        });
                }
                // Proof and holder evidence read the state a resume left, under this coordination's
                // exclusive volume locks, and refuse before an init event or any stop.
                const admittedReset = yield* proveStorageReset({
                  plan,
                  applied: appliedPlan,
                  provider,
                  reset: resetAdmission,
                });
                yield* reconcileDotenvFiles(plan, previouslyAppliedPlan);
                const initialize =
                  resumed === undefined
                    ? Effect.gen(function* () {
                        if (request.operation === "start" && target.app.kind === "user")
                          yield* publishLocalOverrideWarnings(target.root);
                        yield* runAppInitEvents(plan);
                      })
                    : Effect.void;
                const dataVersionChanges = () => {
                  const rows = [
                    ...(resumed?.dataVersionChanges ?? []),
                    ...changes().map(({ service, from, to, restorePoint }) => ({
                      service,
                      from,
                      to,
                      ...(restorePoint === undefined ? {} : { restorePoint }),
                    })),
                  ];
                  return rows.length === 0 ? undefined : rows;
                };
                const base = {
                  [admitted]: true as const,
                  target,
                  provider,
                  placement,
                  dataUpgrades: upgrades,
                  prepareUpgrade,
                  secrets,
                  beforeStop,
                  recheckFileSync,
                  acquireImages: retryDatabaseImages({
                    provider,
                    services: images.failed,
                    options: sourceOptions,
                  }).pipe(Effect.flatMap(judgeAcquired)),
                  judgeBuilt,
                  openData,
                  dataVersionChanges,
                  waves,
                  removedByResume: resumed?.servicesRemoved ?? [],
                };
                const selected = {
                  ...base,
                  scope: "services" as const,
                  selectedPlan,
                  overlays,
                  appliedPlan,
                  preparedTargets,
                };
                if (isStorageResetCall(call)) {
                  if (admittedReset === undefined) return yield* selectionRequired(plan);
                  return yield* initialize.pipe(
                    Effect.andThen(() => call[1]({ ...selected, storageReset: admittedReset })),
                  );
                }
                const execute = initialize.pipe(
                  Effect.andThen(() =>
                    call[1](scoped ? selected : { ...base, scope: "app", overlays, preparedTargets }),
                  ),
                );
                if (freshStorage) {
                  return yield* withAppStorageActivation(provider, selectedPlan, execute);
                }
                return yield* execute;
              }),
            );
            const reset = { plan, provider, reset: resetAdmission };
            return yield* withLaunchVolumeCoordination({
              plan,
              // A reset store's ownership is the reset proof's job: coordination binds it and the
              // proof refuses a mismatched volume with `unproven-volume` instead of a generic error.
              ...(discardedStores.size === 0 ? {} : { ownershipTolerantStores: discardedStores }),
              // Teardown and reset may remove applied containers, so lock their plan's volumes up front.
              additionalPlans: [
                ...(capture ? placement.superseded : []),
                ...((capture || request.operation !== "start" || resetSelection !== undefined) &&
                placement.plan !== undefined
                  ? [placement.plan]
                  : []),
              ],
              provider: resetCoordinationProvider(reset),
              stateStore,
              // Nothing below may open a volume whose restore was cut short.
              body: () =>
                verifySeed.pipe(
                  Effect.andThen(
                    requireAcquiredCheckpointImages({
                      plan: selectedPlan,
                      contracts: images.contracts,
                      stateStore,
                      discarded: discardedStores,
                    }),
                  ),
                  Effect.andThen(() =>
                    withFreshResetActivation(
                      { ...reset, selectedPlan },
                      finishInterruptedRestores({
                        provider,
                        stateStore,
                        plans: [
                          plan,
                          ...(placement.plan === undefined ? [] : [placement.plan]),
                          ...placement.superseded,
                        ],
                        discarded: discardedStores,
                        returning,
                        // These stop their services themselves, unless an offline version check comes first.
                        leaveToRelaunch:
                          (request.operation !== "start" || resetSelection !== undefined) &&
                          offlineChecks.length === 0,
                      }).pipe(Effect.andThen(launch)),
                    ),
                  ),
                ),
            }).pipe(withIdCollisionAdvice(target, provider), withAuthoredServices);
          });
          return yield* withRecordedActivationStorage(
            holding,
            withTeardownStorage(resetAdmission?.engine?.proof, activatePrepared()),
          );
        }),
      ),
    ),
  ).pipe(withOperationImages);
}

/**
 * The desired target an activation runs from. An applied record is replanned from the
 * Landofile at the app root, so a handle that only holds applied state either runs with
 * the current authored configuration or fails before anything mutates: the Landofile
 * loader's own error when the file is missing or invalid, and an app-resolution refusal
 * when that file describes another app (a rename is a new app, not a superseded
 * realization). A Landofile that only selects another provider passes this check and
 * fails placement, which owns `AppPlacementError` and its remediation.
 */
const requireDesiredTarget = (target: ResolvedAppTarget) =>
  target.phase === "applied"
    ? reloadAppliedTargetAsDesired(target, { capabilities: "live", purpose: "create" })
    : Effect.succeed(target);

/** Start, restart, and rebuild. Only a reset selects stores, so a reset refusal here is a defect. */
export const withAppActivation = <A, E, R>(
  request: OrdinaryActivation,
  body: ActivationBody<A, E, R, AdmittedApp | AdmittedStartServices>,
) =>
  withArtifactOutcomes(
    activate(Effect.succeed(request.target), request, body).pipe(
      Effect.catchTag("ServiceStorageResetError", (refusal) => Effect.die(refusal)),
    ),
  );

/** Revalidate reviewed selections under the lock; an unreviewed reset uses its caller's plan. */
export const withStorageResetActivation = <A, E, R>(
  request: StorageResetActivation,
  body: ActivationBody<A, E, R, AdmittedStorageResetServices>,
) =>
  withArtifactOutcomes(
    activate(
      request.reviewed === undefined
        ? Effect.succeed(request.target)
        : reloadAppTarget(request.reviewed.target, {
            readOnly: false,
            capabilities: "live",
            purpose: "create",
          }),
      request,
      body,
    ),
  );

export interface StartExecution {
  readonly beforeStart?: Effect.Effect<void>;
  readonly pendingStartPolicy?: "same-scope";
  /** Optional in-memory plan transform (e.g. workspace per-container ceilings) that never writes to app-plan cache. */
  readonly transformPlan?: ((plan: AppPlan) => AppPlan) | undefined;
}

export const startAppForTarget = Effect.fn("AppOperation.startForTarget")(function* (
  options: StartAppOptions | undefined,
  target: ResolvedAppTarget,
  managed?: StartManagedScope,
  execution: StartExecution = {},
): Effect.fn.Return<StartAppResult, AppActivationError, AppActivationServices> {
  // Applied records need a desired plan before we can check its hooks and bindings under the lock.
  if (target.phase !== "applied") yield* preflightStart(target.plan, options, "captured");
  return yield* withAppActivation(
    {
      operation: "start",
      target,
      services: options?.services,
      park: options?.park,
      reconcile: options?.reconcile,
      signal: options?.signal,
      noSnapshot: options?.noSnapshot,
      managed,
      pendingStartPolicy: execution.pendingStartPolicy,
      transformPlan: execution.transformPlan,
    },
    (admission) =>
      Effect.gen(function* () {
        yield* (execution.beforeStart ?? Effect.void).pipe(Effect.uninterruptible);
        yield* publishPlacementVolumeTransitionNotices(
          admission.placement,
          admission.scope === "services" ? admission.selectedPlan : admission.target.plan,
        );
        const executionTargets =
          admission.preparedTargets === undefined ? {} : { preparedTargets: admission.preparedTargets };
        const result = yield* admission.scope === "services"
          ? launchAdmittedSelectedStart(admission, options, managed, executionTargets)
          : launchAdmittedApp(admission, options, managed, {
              ...executionTargets,
              announceApplyOutcome: true,
              checkSecrets: true,
            });
        const dataVersionChanges = admission.dataVersionChanges();
        return {
          ...result,
          ...(dataVersionChanges === undefined ? {} : { dataVersionChanges }),
        };
      }),
  );
});
