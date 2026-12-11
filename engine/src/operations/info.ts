import type {
  InfoAppOptions,
  InfoAppResult,
  InfoAppService,
  InfoAppError as SdkInfoAppError,
} from "@lando/sdk/app";
import type { ComposeKeyRejectedError, LandofileLoadExpressionError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type AppliedAppPlan,
  type LoadScopedLandofile,
  type ServiceCreds,
  ServiceInfoConsistent,
  type ServicePlan,
  landoServiceNetworkAttachments,
  serviceAppMount,
} from "@lando/sdk/schema";
import { REDACTED, isPublicDefaultCredential } from "@lando/sdk/secrets";
import {
  type AppPlanner,
  type ConfigService,
  LandofileService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { resolveAgentEnvAudit } from "../config/agent-env-policy.ts";
import { routerEnabled } from "../config/router-config.ts";
import {
  type ResolvedAppTarget,
  loadUserLandofileAt,
  planDesiredApp,
  planLoadedApp,
} from "../landofile/app-resolution.ts";
import { observedAppPlan, requireOwningEngine } from "../providers/app-placement.ts";
import { hostProxyPlanExtension } from "../subsystems/host-proxy/plan-extension.ts";
import { hostProxyEligibleServices } from "../subsystems/host-proxy/worker-service-plan.ts";
import { collectObservedConnections, collectPlanObservations } from "./connection-collector.ts";
import { isSameInfoAppliedStateFailure, observeInfoAppliedState } from "./info-applied-state.ts";
import { type InfoCreateConfigSource, projectCreateConfig } from "./info-create-config.ts";
import { projectFileSyncInfo } from "./info-file-sync.ts";
import { infoLogSources } from "./info-log-sources.ts";
import { projectServiceObservation } from "./info-probes.ts";
import { projectServiceMounts } from "./info-storage.ts";
import { resolveInfoTarget } from "./info-target.ts";
import { plannedServiceArtifact } from "./planned-service-artifact.ts";
import { primaryRouteUrl } from "./service-routes.ts";
import { selectInfoPlan, validateRequested } from "./service-selection.ts";

export type InfoAppError = SdkInfoAppError | ComposeKeyRejectedError | LandofileLoadExpressionError;
export type { InfoAppOptions, InfoAppResult, InfoAppService } from "@lando/sdk/app";

type InfoAppServices = AppPlanner | ConfigService | LandofileService | RuntimeProviderRegistry;

const CertsProvenance = Schema.Literals(["none", "custom"]);

// A published development default is public as a literal; every deferred
// descriptor and every other value stays redacted without touching a store.
const displayedCredential = (value: ServiceCreds["password"]): string =>
  typeof value === "string" && isPublicDefaultCredential(value) ? value : REDACTED;

const displayedCreds = (creds: ServiceCreds): InfoAppService["creds"] => ({
  user: creds.user,
  password: displayedCredential(creds.password),
  database: creds.database,
  ...(creds.rootPassword === undefined ? {} : { rootPassword: displayedCredential(creds.rootPassword) }),
});

const credsFromConnection = (connection: ServicePlan["connection"]): InfoAppService["creds"] =>
  connection === undefined ? undefined : displayedCreds(connection.creds);

const credsFromService = (service: ServicePlan): InfoAppService["creds"] => {
  if (service.sqlite !== undefined) return { engine: "sqlite", path: service.sqlite.path };
  if (service.connection !== undefined) return credsFromConnection(service.connection);
  return service.nonSqlCreds === undefined ? undefined : displayedCreds(service.nonSqlCreds);
};

const serviceInfoMetadata = (
  plan: AppPlanBase,
  service: ServicePlan,
  capabilities: RuntimeProviderShape["capabilities"],
): Omit<InfoAppService, "status" | "health" | "readiness" | "connections" | "routes"> => {
  const logSources = infoLogSources(service, capabilities);
  const creds = credsFromService(service);
  const artifact = plannedServiceArtifact(service.artifact);
  const hostnames = Array.from(
    new Set(landoServiceNetworkAttachments(plan, service).flatMap((attachment) => attachment.aliases)),
  );
  const certsProvenance = service.extensions["@lando/core/certs"];
  const certs =
    service.certs !== undefined
      ? { state: "generated" as const }
      : Schema.is(CertsProvenance)(certsProvenance)
        ? { state: certsProvenance }
        : undefined;
  return {
    app: String(plan.id),
    service: String(service.name),
    api: 4,
    type: service.type,
    provider: String(service.provider),
    primary: service.name === plan.primaryService,
    ...(artifact === undefined ? {} : { artifact }),
    ...(service.user === undefined ? {} : { user: service.user }),
    ...(service.projectUser === undefined ? {} : { projectUser: service.projectUser }),
    ...(service.projectUserExplanation === undefined
      ? {}
      : { projectUserExplanation: service.projectUserExplanation }),
    ...(service.workingDirectory === undefined ? {} : { workingDirectory: service.workingDirectory }),
    hostnames,
    ...(certs === undefined ? {} : { certs }),
    ...(service.home === undefined ? {} : { home: service.home }),
    ...(service.listenerAuthority === undefined ? {} : { listenerAuthority: service.listenerAuthority }),
    ...(logSources.length === 0 ? {} : { logSources }),
    ...(creds === undefined ? {} : { creds }),
  };
};

const unknownFileSyncPolicy = {
  mode: "unknown" as const,
  reason: "unknown" as const,
  services: [] as const,
};

// Requires only RuntimeProviderRegistry (no LandofileService/AppPlanner) so
// out-of-band plan resolvers (global-app commands) reuse this without pulling
// user-Landofile resolution into their bootstrap layer.
export const infoForPlan = Effect.fn("AppOperation.infoForPlan")(function* (
  plan: AppPlanBase,
  completionPlan: AppPlanBase = plan,
  options: {
    readonly plannedPolicy?: AppPlanBase | null;
    readonly appName?: string;
    readonly desiredOnly?: ReadonlySet<string>;
    readonly removedFromLandofile?: ReadonlySet<string>;
    readonly requested?: InfoAppOptions["services"];
    readonly kind?: "user" | "global";
    readonly resolvedApplied?: AppPlanBase | null;
    readonly createConfig?: InfoCreateConfigSource;
  } = {},
): Effect.fn.Return<InfoAppResult, InfoAppError, RuntimeProviderRegistry> {
  const registry = yield* RuntimeProviderRegistry;
  const { applied, appliedStateIssue } = yield* observeInfoAppliedState(
    completionPlan,
    options.kind ?? "user",
    options.resolvedApplied,
  );
  const provider = yield* registry.select(plan);
  yield* requireOwningEngine(provider, options.kind ?? "user", [applied]);
  const createConfig = options.createConfig;
  const describingProvider =
    createConfig === undefined ||
    createConfig.desired === null ||
    createConfig.desired.provider === plan.provider
      ? provider
      : yield* registry.select(createConfig.desired);
  const observingProvider: RuntimeProviderShape =
    appliedStateIssue === undefined
      ? provider
      : {
          ...provider,
          inspect: (target) =>
            provider.inspect(target).pipe(
              Effect.catchIf(
                (failure) => isSameInfoAppliedStateFailure(failure, appliedStateIssue, plan.provider),
                () =>
                  Effect.succeed({
                    app: target.app,
                    service: target.service,
                    providerId: plan.provider,
                    status: "unknown" as const,
                    publications: { status: "unknown" as const },
                  }),
              ),
            ),
        };
  const observations = yield* collectPlanObservations(plan, completionPlan, observingProvider);
  const absentRemoved = new Set(
    observations
      .filter(
        (observed) =>
          options.removedFromLandofile?.has(observed.name) && observed.runtime.status === "absent",
      )
      .map(({ name }) => name),
  );
  if (absentRemoved.size > 0 && options.requested !== undefined) {
    const unobservedRemoved = Object.values(completionPlan.services)
      .filter(({ name }) => options.removedFromLandofile?.has(name) && !Object.hasOwn(plan.services, name))
      .map(({ name }) => name);
    if (unobservedRemoved.length > 0) {
      const remainingPlan = yield* selectInfoPlan(completionPlan, unobservedRemoved);
      const remaining = yield* collectPlanObservations(remainingPlan, completionPlan, observingProvider);
      for (const observed of remaining) {
        if (observed.runtime.status === "absent") absentRemoved.add(observed.name);
      }
    }
    yield* validateRequested(
      {
        ...completionPlan,
        services: Object.fromEntries(
          Object.entries(completionPlan.services).filter(([name]) => !absentRemoved.has(name)),
        ),
      },
      options.requested,
    );
  }
  const rows = yield* collectObservedConnections(
    plan,
    observations.filter(({ name }) => !absentRemoved.has(name)),
  );
  // The service URL follows the routes Lando last applied, as `{{ services.<name>.url }}` does; an
  // unreadable applied state leaves that unknown, and a disabled router publishes no URL.
  const urlPlan = appliedStateIssue === undefined ? (applied ?? plan) : undefined;
  const urlRoutes = urlPlan !== undefined && routerEnabled(urlPlan) ? urlPlan.routes : [];
  const services = rows.map((row) => {
    const service = Object.values(plan.services).find((service) => String(service.name) === row.name);
    if (service === undefined) throw new TypeError(`Missing service plan for ${row.name}`);
    const observed = observations.find((candidate) => candidate.name === row.name);
    if (observed === undefined) throw new TypeError(`Missing observation for ${row.name}`);
    const desiredOnly = options.desiredOnly?.has(row.name) === true;
    const mounts = desiredOnly ? undefined : projectServiceMounts(plan, service, observed.runtime);
    const appMount = serviceAppMount(service);
    const url = desiredOnly ? undefined : primaryRouteUrl(urlRoutes, row.name, row.routes);
    const stop = desiredOnly ? undefined : observed.runtime.stop;
    return ServiceInfoConsistent.make({
      ...serviceInfoMetadata(plan, service, provider.capabilities),
      ...projectServiceObservation(service, observed, provider.capabilities.serviceHealth),
      ...(observed.runtime.parked === true ? { parked: true as const } : {}),
      ...(options.removedFromLandofile?.has(row.name) ? { removedFromLandofile: true as const } : {}),
      ...(desiredOnly && observed.state === "stopped" && observed.runtime.status !== "absent"
        ? { status: "unknown" as const }
        : {}),
      connections: desiredOnly ? [] : row.connections,
      routes: desiredOnly ? [] : row.routes,
      ...(url === undefined ? {} : { url }),
      ...(mounts === undefined ? {} : { mounts }),
      ...(appMount === undefined ? {} : { appMount }),
      ...(stop === undefined ? {} : { stop }),
      ...(createConfig === undefined
        ? {}
        : { createConfig: projectCreateConfig(createConfig, describingProvider, row.name) }),
    });
  });

  const hostProxy =
    hostProxyEligibleServices(plan).length === 0
      ? undefined
      : (hostProxyPlanExtension(plan) ?? { runLando: { availability: "available" as const } });
  // selectInfoPlan returns the original plan only for an unscoped view.
  const selectedServices = plan === completionPlan ? undefined : Object.keys(plan.services);
  const appName = options.appName ?? plan.name;
  const dataName = plan.identity?.dataName ?? plan.name;
  const plannedPolicy = options.plannedPolicy === undefined ? completionPlan : options.plannedPolicy;
  const fileSync =
    appliedStateIssue !== undefined
      ? {
          ...projectFileSyncInfo(plannedPolicy ?? undefined, undefined, selectedServices),
          applied: unknownFileSyncPolicy,
          pendingChange: false,
        }
      : projectFileSyncInfo(plannedPolicy ?? undefined, applied, selectedServices);
  return {
    app: appName,
    ...(dataName === appName ? {} : { dataName }),
    services,
    fileSync,
    ...(appliedStateIssue === undefined ? {} : { appliedStateIssue }),
    ...(hostProxy === undefined ? {} : { hostProxy }),
  };
});

export const infoApp = Effect.fn("AppOperation.info")(function* (
  options?: InfoAppOptions,
  target?: ResolvedAppTarget,
): Effect.fn.Return<InfoAppResult, InfoAppError, InfoAppServices> {
  const landofileService = yield* LandofileService;

  let plan: AppPlan | AppliedAppPlan;
  let desiredPlan: AppPlan | undefined;
  let landofile: LoadScopedLandofile | undefined;
  const resolution = target === undefined ? yield* resolveInfoTarget : undefined;
  const observedTarget = target ?? resolution?.target;
  if (observedTarget !== undefined) {
    plan = observedTarget.plan;
    desiredPlan = observedTarget.phase === "applied" ? undefined : observedTarget.plan;
    if (options?.deep === true) {
      landofile =
        observedTarget.landofile ?? (yield* loadUserLandofileAt(landofileService, observedTarget.root));
    } else if (target === undefined) {
      // An applied plan carries its recorded name; the Landofile names the app now, when it loads.
      landofile =
        observedTarget.landofile ??
        (yield* loadUserLandofileAt(landofileService, observedTarget.root).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        ));
    }
  } else {
    landofile = resolution?.landofile;
    if (landofile === undefined) ({ plan, landofile } = yield* planDesiredApp);
    else plan = yield* planLoadedApp(landofile, { capabilities: "available" });
    desiredPlan = plan;
  }

  const resolvedApplied =
    resolution === undefined
      ? undefined
      : (resolution.target?.plan ?? (resolution.exact && resolution.root === plan.root ? null : undefined));
  const observedPlan =
    resolvedApplied === undefined ? yield* observedAppPlan(plan, true) : (resolvedApplied ?? plan);
  // Info shows the desired plan when this invocation has one; otherwise it replans the current
  // Landofile, and reports no desired policy when that Landofile cannot plan.
  const desired: AppPlan | null =
    desiredPlan ??
    (landofile === undefined
      ? null
      : yield* planLoadedApp(landofile, { capabilities: "available" }).pipe(
          Effect.catch(() => Effect.succeed(null)),
        ));
  const desiredOnly = new Set(
    Object.keys(desired?.services ?? {}).filter((name) => !Object.hasOwn(observedPlan.services, name)),
  );
  const removedFromLandofile = new Set(
    desired === null
      ? []
      : Object.keys(observedPlan.services).filter((name) => !Object.hasOwn(desired.services, name)),
  );
  const { primaryService: _appliedPrimary, ...observedFields } = observedPlan;
  // Exec, tooling, and events target the desired election, so info reports that one.
  const primaryService = desired === null ? observedPlan.primaryService : desired.primaryService;
  const combined: AppPlanBase = {
    ...observedFields,
    ...(primaryService === undefined ? {} : { primaryService }),
    services:
      desiredOnly.size === 0 ? observedPlan.services : { ...desired?.services, ...observedPlan.services },
  };
  const selectedPlan = yield* selectInfoPlan(combined, options?.services);
  const result = yield* infoForPlan(selectedPlan, combined, {
    plannedPolicy: desired,
    appName: landofile?.document.name ?? plan.name,
    desiredOnly,
    removedFromLandofile,
    requested: options?.services,
    ...(resolvedApplied === undefined ? {} : { resolvedApplied }),
    ...(options?.createConfig === true ? { createConfig: { desired } } : {}),
  });
  if (options?.deep !== true) return result;
  const agentEnv = yield* resolveAgentEnvAudit(landofile?.document.agentEnv, process.env);
  return { ...result, agentEnv };
});
