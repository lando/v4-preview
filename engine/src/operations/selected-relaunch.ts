import { FileSyncStartError, ProviderUnavailableError } from "@lando/sdk/errors";
import { PostServiceStopEvent, PreServiceStopEvent } from "@lando/sdk/events";
import {
  type AppPlan,
  type AppPlanBase,
  type AppRef,
  BUILD_PREPARE_EXTENSION_KEY,
  BuildPrepareStamp,
  type FileSyncSessionSpec,
  type ProviderId,
  type ServiceName,
} from "@lando/sdk/schema";
import type { EventServiceShape } from "@lando/sdk/services";
import {
  BuildOrchestrator,
  EventService,
  RouterService,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { type ResolvedAppTarget, withTargetPlan } from "../landofile/app-resolution.ts";
import { applyActivation, openDatabaseCredentialSession } from "../lifecycle/activation-apply.ts";
import { prepareRouteUrlBindings } from "../lifecycle/route-url-bindings.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { completeStartup } from "../lifecycle/startup-completion.ts";
import { resolveAppPlacement } from "../providers/app-placement.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import type { AdmittedServices } from "./app-activation.ts";
import { applyAndObserveServices } from "./apply-observe.ts";
import { publishApplyOutcomeNotices } from "./apply-outcome-notices.ts";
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

export const bringDownSelectedServices = Effect.fnUntraced(function* (input: {
  readonly app: AppRef;
  readonly services: ReadonlyArray<ServiceName>;
  readonly rows: ReadonlyArray<ServiceRuntimeInfo>;
  readonly disposition: "remove" | "stop";
  readonly providerId: ProviderId;
  readonly provider: Pick<RuntimeProviderShape, "bringDownObserved">;
  readonly events: Pick<EventServiceShape, "publish">;
  readonly signal: AbortSignal | undefined;
}) {
  const { app, services, rows, disposition, providerId, provider, events, signal } = input;
  for (const name of services.toReversed()) {
    if (signal?.aborted === true) return yield* Effect.interrupt;
    const event = { appRef: app, serviceName: name, providerId };
    yield* events.publish(
      PreServiceStopEvent.make({ ...event, eventName: "pre-service-stop", timestamp: DateTime.nowUnsafe() }),
    );
    for (const row of rows.filter((observed) => observed.service === name))
      yield* provider.bringDownObserved(row, disposition);
    yield* events.publish(
      PostServiceStopEvent.make({
        ...event,
        eventName: "post-service-stop",
        timestamp: DateTime.nowUnsafe(),
      }),
    );
  }
  if (signal?.aborted === true) return yield* Effect.interrupt;
});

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
    readonly provider: Pick<RuntimeProviderShape, "inspect">;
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
  yield* refuseParkedDependencies(target.plan, selectedPlan, provider);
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
  const { selectedPlan, target, provider, overlays: preparedOverlays, appliedPlan } = admitted;
  const builds = yield* BuildOrchestrator;
  const events = yield* EventService;
  const router = yield* RouterService;
  const landofileRouter = target.landofile?.document.router;
  // Prepare before anything stops, so a CA failure leaves the services running.
  const { plan, certificates } = yield* prepareServiceCertificates(selectedPlan);
  yield* markStartMutation(target.plan);
  return yield* withAcquiredStartOverlays(withTargetPlan(target, plan), preparedOverlays, {
    provider,
    workerPlan: target.plan,
    reusePolicy: "adopt",
    ...(managed === undefined ? {} : { managed }),
    use: Effect.fnUntraced(function* (applyPlan: AppPlan, prepareGpgHome) {
      // Overlays first, then build, so build keys and cache hits match start.
      const { plan: builtPlan, artifacts } = yield* withBuildProvider(
        builds.build(applyPlan, operation === "rebuild" ? { refresh: true } : undefined),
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
            const environment = yield* openDatabaseCredentialSession(runtimePlan);
            yield* verifyGlobalConsumerAdmission;
            yield* admitted.prepareUpgrade;
            // A build.prepare job writes through its service's sync volume during apply, so the
            // session must be running and settled before the job can run.
            if (
              Object.values(runtimePlan.services).some((service) =>
                Schema.is(BuildPrepareStamp)(service.extensions[BUILD_PREPARE_EXTENSION_KEY]),
              )
            )
              yield* startFileSyncSessions(runtimePlan, events);
            yield* bringDownSelectedServices({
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
            const launch = yield* applyAndObserveServices({
              apply: applyActivation({
                routeUrls,
                provider,
                plan: runtimePlan,
                previousPlan: appliedPlan,
                certificates,
                reconcile: operation === "rebuild",
                recordedPlan: record,
                completionPlan: readinessPlan,
                ...(environment === undefined ? {} : { environment }),
                ...(signal === undefined ? {} : { signal }),
                beforeApply: verifyGlobalConsumerAdmission,
              }),
              prepareGpgHome,
              provider,
              plan: readinessPlan,
              services,
            });
            // Publish before completion so a later readiness failure still reports the replacement.
            if (operation === "restart")
              yield* publishApplyOutcomeNotices(events, launch.applied.services, { created: true });
            const ready = yield* completeStartup({
              policy: "selected",
              routeUrls,
              selectedPlan: runtimePlan,
              routePlan: record,
              builds,
              router,
              events,
              ...(operation === "rebuild" ? { forceAppBuild: true } : {}),
              provider,
              plan: readinessPlan,
              services: services.map((service) => service.name),
              initial: launch.initial,
              credentialUnready: launch.applied.credentialUnready,
              ...(signal === undefined ? {} : { signal }),
              ...(landofileRouter === undefined ? {} : { landofileRouter }),
            });
            const servicesStarted = startedServices(
              yield* collectPlanConnections(readinessPlan, ready),
              launch.applied.services,
              artifacts,
            );
            // Check the relaunched services before the operation's post hook, as a whole relaunch does.
            const checks = yield* scanAppUrls({ plan: runtimePlan, provider, services: servicesStarted });
            return {
              servicesStarted,
              ...(launch.applied.credentialChanges === undefined
                ? {}
                : { credentialChanges: launch.applied.credentialChanges }),
              ...(checks === undefined ? {} : { checks }),
            };
          }),
        ),
      );
    }),
  });
});
