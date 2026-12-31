import { FileSyncStartError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  BUILD_PREPARE_EXTENSION_KEY,
  BuildPrepareStamp,
  type FileSyncSessionSpec,
} from "@lando/sdk/schema";
import {
  BuildOrchestrator,
  EventService,
  RouterService,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { type ResolvedAppTarget, withTargetPlan } from "../landofile/app-resolution.ts";
import { openDatabaseCredentialSession } from "../lifecycle/activation-apply.ts";
import { StartAfterStop } from "../lifecycle/interrupted-restores.ts";
import { lowerRouteUrls, prepareRouteUrlBindings } from "../lifecycle/route-url-bindings.ts";
import { resolveAppPlacement } from "../providers/app-placement.ts";
import { withAppServices, withBuildProvider } from "../services/build-orchestrator.ts";
import { activateUserServices } from "./activate-user-services.ts";
import type { AdmittedServices } from "./app-activation.ts";
import { bringDownSelectedServices } from "./bring-down-services.ts";
import { collectPlanConnections, startedServices } from "./connection-collector.ts";
import { fileSyncBundle } from "./file-sync-bundle.ts";
import { sameFileSyncSessionSpec } from "./file-sync-paths.ts";
import { withGlobalConsumerAdmission } from "./global-consumer-admission.ts";
import { verifyGlobalConsumerAdmission } from "./global-consumer-lease.ts";
import { actionableContainers } from "./owned-containers.ts";
import { scanAppUrls } from "./scan-app-urls.ts";
import { refuseParkedDependencies } from "./selected-relaunch-dependencies.ts";
import { selectedAppliedRecord } from "./selected-relaunch-record.ts";
import { refuseRetainedRouteConsumers, retainedRouteReferences } from "./selected-route-url-bindings.ts";
import { type StartManagedScope, startFileSyncSessions } from "./start-file-sync.ts";
import { markStartMutation } from "./start-incomplete-notice.ts";
import { projectDebuggerOverlay, withAcquiredStartOverlays } from "./start-overlays.ts";

export type SelectedRelaunchOperation = "restart" | "rebuild";

/**
 * Only start prepares and retires accelerated sync targets (it journals, flushes, and populates
 * them before apply), so a selected relaunch refuses any selected service whose accelerated
 * session is new, changed, or removed instead of mounting an empty target or dropping unflushed
 * changes.
 */
const requireUnchangedAcceleratedSessions = Effect.fnUntraced(function* (
  selectedPlan: AppPlanBase,
  appliedPlan: AppPlanBase | undefined,
  operation: SelectedRelaunchOperation,
) {
  const bundle = yield* fileSyncBundle(selectedPlan);
  const desired = bundle.kind === "accelerated" ? bundle.sessions : [];
  const applied = (appliedPlan?.fileSync ?? []).flatMap(({ engineId, session }) =>
    Object.hasOwn(selectedPlan.services, session.service) ? [{ engineId, session }] : [],
  );
  const engineId = bundle.kind === "accelerated" ? bundle.id : undefined;
  const matches = (session: FileSyncSessionSpec, entry: (typeof applied)[number]) =>
    entry.engineId === engineId && sameFileSyncSessionSpec(session, entry.session);
  const added = desired.find((session) => !applied.some((entry) => matches(session, entry)));
  const removed = applied.find((entry) => !desired.some((session) => matches(session, entry)));
  const changed = added ?? removed?.session;
  if (changed === undefined) return;
  return yield* Effect.fail(
    new FileSyncStartError({
      engineId: engineId ?? removed?.engineId ?? "unknown",
      sessionSpec: changed,
      message: `${changed.service}'s accelerated file-sync mount is new, changed, or removed, and a selected ${operation} cannot prepare or retire its sync target.`,
      remediation: "Run `lando start`, which prepares and retires sync targets before it recreates services.",
    }),
  );
});

/**
 * Resolves the applied plan a selected relaunch writes against, before init hooks run. Restart
 * requires one; rebuild may run without it. Admission reads placement before an accelerated-start
 * resume, so this reads it again. Placement consults applied plans only: named volumes that a
 * destroy kept are not an applied app, and the remedy for both is `lando start`. A parked
 * dependency outside the selection is refused here too, before anything stops.
 */
export const preflightSelectedRelaunch = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  selectedPlan: AppPlanBase,
  request: {
    readonly operation: SelectedRelaunchOperation;
    /** `undefined` only for a preview that cannot read containers; it cannot see a parked one. */
    readonly provider: Pick<RuntimeProviderShape, "inspect"> | undefined;
  },
) {
  const { operation, provider } = request;
  const appliedPlan = (yield* resolveAppPlacement(target.app, target.plan.provider)).plan;
  if (operation === "restart" && appliedPlan === undefined) {
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: String(target.plan.provider),
        operation: "restart",
        message: `${target.plan.name} has not been started, so it has no services to restart.`,
        remediation: "Run `lando start` to start the app.",
      }),
    );
  }
  yield* requireUnchangedAcceleratedSessions(selectedPlan, appliedPlan, operation);
  if (provider !== undefined) yield* refuseParkedDependencies(target.plan, selectedPlan, provider);
  return appliedPlan;
});

export interface SelectedRelaunchRequest {
  readonly operation: SelectedRelaunchOperation;
  readonly signal?: AbortSignal;
  readonly managed?: StartManagedScope;
}

export const relaunchSelectedServices = Effect.fnUntraced(function* (
  admitted: AdmittedServices,
  request: SelectedRelaunchRequest,
) {
  const { operation, signal, managed } = request;
  const { target, provider, overlays: preparedOverlays, appliedPlan } = admitted;
  const builds = yield* BuildOrchestrator;
  const events = yield* EventService;
  const router = yield* RouterService;
  const landofileRouter = target.landofile?.document.router;
  // Prepare before anything stops, so a CA failure or a missing secret leaves the services running.
  const { plan, certificates, unsettled } = yield* admitted.beforeStop;
  yield* markStartMutation(target.plan);
  return yield* withAcquiredStartOverlays(withTargetPlan(target, plan), preparedOverlays, {
    provider,
    workerPlan: target.plan,
    reusePolicy: "adopt",
    ...(managed === undefined ? {} : { managed }),
    use: Effect.fnUntraced(function* (applyPlan: AppPlan, prepareGpgHome) {
      // Overlays first, then build, so build keys and cache hits match start.
      const { plan: builtPlan, artifacts } = yield* withBuildProvider(
        withAppServices(
          builds.build(applyPlan, operation === "rebuild" ? { refresh: true } : undefined),
          target.plan.services,
        ),
        provider,
      );
      const runtimePlan = projectDebuggerOverlay(builtPlan, preparedOverlays);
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
          ...(signal === undefined ? {} : { signal }),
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
            yield* refuseRetainedRouteConsumers({ retained, runtimePlan, proof: routeUrls, operation });
            // Images, workers, and URLs are settled now, so what was open before is certain.
            if (unsettled)
              yield* admitted.secrets.changed({
                plan: yield* Effect.fromResult(lowerRouteUrls(runtimePlan, routeUrls)),
                afterStop: true,
                built: true,
              });
            const environment =
              admitted.secrets.session() ?? (yield* openDatabaseCredentialSession(runtimePlan));
            yield* verifyGlobalConsumerAdmission;
            yield* admitted.acquireImages;
            yield* admitted.judgeBuilt(runtimePlan);
            yield* admitted.recheckFileSync;
            yield* admitted.prepareUpgrade;
            // A build.prepare job writes through its service's sync volume during apply, so the
            // session must be running and settled before the job can run.
            if (
              Object.values(runtimePlan.services).some((service) =>
                Schema.is(BuildPrepareStamp)(service.extensions[BUILD_PREPARE_EXTENSION_KEY]),
              )
            )
              yield* startFileSyncSessions(runtimePlan, events);
            const stopped = yield* bringDownSelectedServices({
              app: target.app,
              services: services.map(({ name }) => name),
              providerId: target.plan.provider,
              provider,
              events,
              signal,
              rows: actionableContainers(
                target.plan,
                appliedPlan?.services ?? {},
                yield* provider.list({ app: target.plan.id, includeUnplanned: true }),
              ),
              disposition: "stop",
            });
            const launch = yield* activateUserServices({
              policy: "selected",
              openData: admitted.openData,
              waves: admitted.waves,
              routeUrls,
              provider,
              plan: runtimePlan,
              previousPlan: appliedPlan,
              certificates,
              reconcile: operation === "rebuild",
              readinessPlan,
              record,
              prepareGpgHome,
              ...(operation === "rebuild" ? { forceAppBuild: true } : { notices: { created: true } }),
              ...(environment === undefined ? {} : { environment }),
              ...(signal === undefined ? {} : { signal }),
              ...(landofileRouter === undefined ? {} : { landofileRouter }),
            }).pipe(Effect.provideService(StartAfterStop, stopped ? "lando start" : undefined));
            const servicesStarted = startedServices(
              yield* collectPlanConnections(readinessPlan, launch.ready),
              launch.services,
              artifacts,
            );
            // Check the relaunched services before the operation's post hook, as a whole relaunch does.
            const checks = yield* scanAppUrls({ plan: runtimePlan, provider, services: servicesStarted });
            return {
              servicesStarted,
              ...(launch.credentialChanges === undefined
                ? {}
                : { credentialChanges: launch.credentialChanges }),
              ...(checks === undefined ? {} : { checks }),
            };
          }),
        ),
      );
    }),
  });
});
