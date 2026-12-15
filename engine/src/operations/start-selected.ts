import type { StartAppOptions } from "@lando/sdk/app";
import type { ServiceStorageResetError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type PreparedFileSyncTarget,
  isDownRunStatus,
} from "@lando/sdk/schema";
import { BuildOrchestrator, EventService, RouterService } from "@lando/sdk/services";
import { Effect } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { withTargetPlan } from "../landofile/app-resolution.ts";
import { applyActivation, openDatabaseCredentialSession } from "../lifecycle/activation-apply.ts";
import { prepareRouteUrlBindings } from "../lifecycle/route-url-bindings.ts";
import { completeStartup } from "../lifecycle/startup-completion.ts";
import { verifyActiveVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import type {
  AdmittedServices,
  AdmittedStartServices,
  AdmittedStorageResetServices,
} from "./app-activation.ts";
import { applyAndObserveServices } from "./apply-observe.ts";
import { publishApplyOutcomeNotices } from "./apply-outcome-notices.ts";
import { collectPlanConnections, observeService, startedServices } from "./connection-collector.ts";
import { withGlobalConsumerAdmission } from "./global-consumer-admission.ts";
import { verifyGlobalConsumerAdmission } from "./global-consumer-lease.ts";
import { prepareAcceleratedStart } from "./prepare-accelerated-start.ts";
import { scanAppUrls } from "./scan-app-urls.ts";
import { selectedAppliedRecord } from "./selected-relaunch-record.ts";
import { refuseRetainedRouteConsumers, retainedRouteReferences } from "./selected-route-url-bindings.ts";
import { observeServices } from "./service-observation.ts";
import type { StartManagedScope } from "./start-file-sync.ts";
import { markStartMutation } from "./start-incomplete-notice.ts";
import { announceAppLaunch, preflightAppLaunch, publishAppLaunchComplete } from "./start-internal.ts";
import { projectDebuggerOverlay, withAcquiredStartOverlays } from "./start-overlays.ts";
import { withApplyProgress } from "./start-progress-phases.ts";
import { withStepRelayHandoff } from "./step-relay-handoff.ts";
import { type ResetApplyOptions, withStorageResetExecution } from "./storage-reset-execution.ts";

/**
 * Omit `complete` to keep running siblings from being converged away. The provider merges
 * previously applied siblings into the record.
 */
const launchSelectedStart = Effect.fnUntraced(function* (
  admitted: AdmittedServices,
  options: StartAppOptions | undefined,
  managed: StartManagedScope | undefined,
  execution: { readonly preparedTargets?: readonly PreparedFileSyncTarget[] } = {},
) {
  const resolvedOptions = options ?? {};
  const { selectedPlan, target, provider, overlays, appliedPlan, storageReset } = admitted;
  const serviceNames = Object.values(selectedPlan.services).map(({ name }) => name);
  const { plan, certificates } = yield* preflightAppLaunch(
    withTargetPlan(target, selectedPlan),
    provider,
    serviceNames,
  );
  yield* announceAppLaunch({ target, plan, options: resolvedOptions, services: serviceNames });
  const builds = yield* BuildOrchestrator;
  const events = yield* EventService;
  const router = yield* RouterService;
  const landofileRouter = target.landofile?.document.router;
  yield* markStartMutation(target.plan);
  return yield* withAcquiredStartOverlays(withTargetPlan(target, plan), overlays, {
    provider,
    workerPlan: target.plan,
    reusePolicy: "adopt",
    ...(managed === undefined ? {} : { managed }),
    use: Effect.fnUntraced(function* (applyPlan: AppPlan, prepareGpgHome) {
      const built = yield* withBuildProvider(builds.build(applyPlan), provider);
      const builtPlan = built.plan;
      const runtimePlan = projectDebuggerOverlay(builtPlan, overlays);
      const readinessPlan: AppPlanBase = {
        ...target.plan,
        services: { ...target.plan.services, ...runtimePlan.services },
      };
      const record = selectedAppliedRecord(target.plan, runtimePlan, appliedPlan);
      const services = Object.values(runtimePlan.services);
      return yield* withGlobalConsumerAdmission(
        {
          plan: { ...readinessPlan, routes: record.routes },
          setupRouter: true,
          ...(resolvedOptions.signal === undefined ? {} : { signal: resolvedOptions.signal }),
          ...(landofileRouter === undefined ? {} : { landofileRouter }),
        },
        Effect.scoped(
          Effect.gen(function* () {
            const retained = retainedRouteReferences(appliedPlan, runtimePlan);
            const routeUrls = yield* prepareRouteUrlBindings({
              plan: runtimePlan,
              // A record that disables the router withdraws every route at completion.
              routes: routerEnabled(record) ? record.routes : [],
              router,
              appliedPlan,
              retainedTargets: new Set(retained.map(({ service }) => service)),
            });
            yield* refuseRetainedRouteConsumers({
              retained,
              runtimePlan,
              proof: routeUrls,
              operation: "start",
            });
            const environment = yield* openDatabaseCredentialSession(runtimePlan);
            const { pendingStart } = yield* prepareAcceleratedStart(builtPlan, provider, {
              app: target.app,
              events,
              managed,
              services: serviceNames,
              ...(execution.preparedTargets === undefined
                ? {}
                : { preparedTargets: execution.preparedTargets }),
            });
            if (pendingStart !== undefined) yield* pendingStart.advance("record-sessions");
            const applyThroughStartup = Effect.fnUntraced(function* (resetOptions?: ResetApplyOptions) {
              const launch = yield* withApplyProgress({
                events,
                plan: runtimePlan,
                services,
                rows: (result) => result.inspected.map((runtime) => observeService(readinessPlan, runtime)),
                work: Effect.gen(function* () {
                  if (resetOptions === undefined) {
                    yield* verifyActiveVolumeCoordination(provider);
                    if (pendingStart !== undefined) yield* pendingStart.advance("record-apply-intent");
                  }
                  const beforeApply =
                    resetOptions === undefined
                      ? verifyGlobalConsumerAdmission.pipe(Effect.andThen(admitted.prepareUpgrade))
                      : verifyGlobalConsumerAdmission;
                  return yield* applyAndObserveServices({
                    apply: applyActivation({
                      routeUrls,
                      provider,
                      plan: runtimePlan,
                      previousPlan: appliedPlan,
                      certificates,
                      reconcile: resetOptions === undefined && resolvedOptions.reconcile === true,
                      recordedPlan: record,
                      completionPlan: readinessPlan,
                      ...resetOptions,
                      ...(environment === undefined ? {} : { environment }),
                      ...(resolvedOptions.signal === undefined ? {} : { signal: resolvedOptions.signal }),
                      beforeApply,
                      ...(resetOptions === undefined || pendingStart === undefined
                        ? {}
                        : {
                            applyJournal: {
                              recordIntent: pendingStart.advance("record-apply-intent"),
                              complete: pendingStart.complete,
                            },
                          }),
                    }),
                    ...(resetOptions !== undefined || pendingStart === undefined
                      ? {}
                      : { afterApply: pendingStart.complete }),
                    prepareGpgHome,
                    provider,
                    plan: readinessPlan,
                    services,
                  });
                }),
              });
              yield* publishApplyOutcomeNotices(events, launch.applied.services, { created: false });
              const ready = yield* completeStartup({
                policy: "selected-start",
                routeUrls,
                selectedPlan: runtimePlan,
                routePlan: record,
                builds,
                router,
                events,
                provider,
                plan: readinessPlan,
                services: services.map((service) => service.name),
                initial: launch.initial,
                credentialUnready: launch.applied.credentialUnready,
                ...(resolvedOptions.signal === undefined ? {} : { signal: resolvedOptions.signal }),
                ...(landofileRouter === undefined ? {} : { landofileRouter }),
              });
              yield* publishAppLaunchComplete({ target, plan, services: serviceNames });
              const servicesStarted = startedServices(
                yield* collectPlanConnections(readinessPlan, ready),
                launch.applied.services,
                built.artifacts,
              );
              // Only a sibling the runtime reports as down counts; running or unanswered ones are omitted.
              const unselected = Object.values(target.plan.services)
                .map(({ name }) => name)
                .filter((name) => !Object.hasOwn(selectedPlan.services, name));
              const [checks, observed] = yield* Effect.all(
                [
                  scanAppUrls({ plan: runtimePlan, provider, services: servicesStarted }),
                  observeServices(Effect.succeed(provider), target.plan, unselected),
                ],
                { concurrency: 2 },
              );
              const stayedDown = unselected.filter((name) => {
                const status = observed.get(name)?.status;
                return status !== undefined && isDownRunStatus(status);
              });
              return {
                app: target.plan.name,
                servicesStarted,
                ...(launch.applied.credentialChanges === undefined
                  ? {}
                  : { credentialChanges: launch.applied.credentialChanges }),
                ...(checks === undefined ? {} : { checks }),
                ...(stayedDown.length === 0 ? {} : { servicesStayedDown: stayedDown }),
                ...(admitted.removedByResume.length === 0
                  ? {}
                  : { servicesRemoved: admitted.removedByResume }),
              };
            });
            if (storageReset === undefined) return yield* applyThroughStartup();
            yield* verifyActiveVolumeCoordination(provider, ({ ref }) =>
              storageReset.proven.some(
                (entry) =>
                  entry.ref.app === ref.app && entry.ref.scope === ref.scope && entry.ref.store === ref.store,
              ),
            );
            yield* verifyGlobalConsumerAdmission;
            // Normal acquisition (including pulls), builds, and route preparation precede removal.
            // A provider's create-time missing-image retry can still pull during apply. Its failure
            // is post-deletion: the ledger reports storageDeleted and recovery is an ordinary start.
            return yield* withStorageResetExecution({
              storageReset,
              plan: target.plan,
              appliedPlan,
              services: serviceNames,
              app: target.app,
              signal: resolvedOptions.signal,
              provider,
              events,
              prepareUpgrade: admitted.prepareUpgrade,
              apply: applyThroughStartup,
            });
          }),
        ),
      );
    }),
  });
});

type SelectedStart = ReturnType<typeof launchSelectedStart>;
type SelectedStartExecution = { readonly preparedTargets?: readonly PreparedFileSyncTarget[] };

export function launchAdmittedSelectedStart(
  admitted: AdmittedStartServices,
  options: StartAppOptions | undefined,
  managed: StartManagedScope | undefined,
  execution?: SelectedStartExecution,
): Effect.Effect<
  Effect.Success<SelectedStart>,
  Exclude<Effect.Error<SelectedStart>, ServiceStorageResetError>,
  Effect.Services<SelectedStart>
>;
export function launchAdmittedSelectedStart(
  admitted: AdmittedStorageResetServices,
  options: StartAppOptions | undefined,
  managed: StartManagedScope | undefined,
  execution?: SelectedStartExecution,
): SelectedStart;
export function launchAdmittedSelectedStart(
  admitted: AdmittedServices,
  options: StartAppOptions | undefined,
  managed: StartManagedScope | undefined,
  execution?: SelectedStartExecution,
) {
  return withStepRelayHandoff(
    admitted.target.app,
    launchSelectedStart(admitted, options, managed, execution),
  );
}
