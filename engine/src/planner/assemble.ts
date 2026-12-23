import { versionConstraintsFor } from "@lando/landofile/provenance";
import { hasSkippedUnsatisfiedVersionConstraint } from "@lando/landofile/version-constraint";
import { makeLandoPaths } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import {
  AbsolutePath,
  AppId,
  type AppIdentity,
  type AppRef,
  type CurrentExecutableAppPlan,
  LANDO_HOST_EVENT_ENV,
  type LoadScopedLandofile,
  type ServicePlan,
  defaultRouteHostname,
  landoNativeAppSlug,
  normalizeAppSlug,
} from "@lando/sdk/schema";
import {
  type AppPlanPurpose,
  type AppPlannerError,
  CacheService,
  type PluginRegistry,
  type ProviderSelectionError,
  type ServiceTypeHostFacts,
} from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import { deriveAppPlanCacheKey, readAppPlanSourceFingerprint, readCachedAppPlan } from "../cache/app-plan.ts";
import { publishAppPlanCache } from "../cache/app-plan-writer.ts";
import { resolveUserCacheRoot } from "../cache/paths.ts";
import { routerEnabledFrom } from "../config/router-config.ts";
import {
  type CertificateAuthorityCandidateDefinition,
  manifestCertificateAuthorityCandidates,
  selectContributedCertificateAuthority,
} from "../plugins/certificate-authority-resolver.ts";
import { PluginContributionGraph, loadedPluginImplementations } from "../plugins/contribution-graph.ts";
import { FileSyncPolicy, fileSyncOrdinaryReason } from "../plugins/file-sync-policy.ts";
import type { ExposureInput } from "../project-approval/exposure-facts.ts";
import { planExposureGate } from "../project-approval/plan-exposure.ts";
import { applyPreparedAppFeatures } from "../services/app-feature.ts";
import { validateServiceDependencies } from "../services/dependency-validation.ts";
import type { ApplicationConfig } from "../services/feature-preparation.ts";
import { resolveSecurityFeature } from "../services/network-inject.ts";
import { certificateLeafLocation, resolveCertsFeature } from "../services/service-certs.ts";
import { resolveGpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import { SSH_AGENT_FEATURE_ID } from "../subsystems/ssh/api.ts";
import { resolveSshAgentIntent, sshAgentExtensionForIntent } from "../subsystems/ssh/intent.ts";
import { CORE_VERSION } from "../version.ts";
import * as AppDefaults from "./app-defaults.ts";
import { appPlanExtensions } from "./app-extensions.ts";
import { appFeatureError } from "./app-feature-error.ts";
import { planServiceDrafts } from "./authored.ts";
import { withCommittedLiteralDigests } from "./authored-literals.ts";
import type { PlacementFor } from "./capability-source.ts";
import { materializeClonedServiceDrafts } from "./cloned-services.ts";
import { providerAlternatives } from "./compose-capabilities.ts";
import { loadComposeConfigFiles } from "./config-files.ts";
import { validateConnectionValues } from "./connection-values.ts";
import { adoptDotenvFiles } from "./dotenv.ts";
import { compileEffectiveEvents } from "./effective-events.ts";
import { attachResolutionTooling } from "./effective-tooling.ts";
import { finalizeServices } from "./endpoints.ts";
import { environmentCacheInput } from "./environment-cache-input.ts";
import {
  type KnownEventSetResolution,
  type PlacedLandofile,
  knownEventSetOf,
  plannerServices,
  resolveKnownEventSet,
} from "./event-set.ts";
import { verifyComposedExtraArgs } from "./extra-args.ts";
import { attributePlanningFailure } from "./failure-attribution.ts";
import { fileSyncCacheInput } from "./file-sync-cache-input.ts";
import { networkTrustCacheInput, planGlobalNetworkTrust } from "./global-network-trust.ts";
import { checkHostEventsShell } from "./host-shell-issues.ts";
import { type PlanningInputUnavailableError, PlanningInputs } from "./input-availability.ts";
import { attachCompiledInvocationPlan, compilePlanInvocationSites } from "./invocation-authority.ts";
import { appRouteTrust, localCaSource } from "./local-ca-trust.ts";
import { planNetworking } from "./networks.ts";
import { assertAgentSocketsCreateAdmission, assertPlanCreateAdmission } from "./plan-admission.ts";
import { assertRoutesCertificateCoverable, decodeAppPlan } from "./plan-decode.ts";
import { attachProjectFileSnapshot } from "./project-file-snapshot.ts";
import { validateRouteUrls } from "./route-url-validation.ts";
import { resolvePlanRouter } from "./router-plan.ts";
import { attachScanPlans } from "./scanner-plan.ts";
import { plannerSeededFeatureIds } from "./seed-validation.ts";
import { hasServiceArtifacts } from "./service-artifact.ts";
import { resolveServiceConfigSources } from "./service-config-files.ts";
import { validateServiceProbes } from "./service-probes.ts";
import { type ResolvedService, resolveHostFacts, resolvedServiceCacheInput } from "./service-types.ts";
import { authoredStorageScopes } from "./storage.ts";

interface AssembleInput {
  readonly identity?: AppIdentity;
  readonly scratchOwner?: ExposureInput["scratchOwner"];
  readonly dataName?: string;
  readonly kind?: AppRef["kind"];
  readonly landofile: LoadScopedLandofile;
  readonly appRoot: string;
  readonly mode?: "validate";
  readonly readOnly?: boolean;
  readonly purpose: AppPlanPurpose;
  /** Host facts to plan with; defaults to the invoking host. */
  readonly host?: ServiceTypeHostFacts | undefined;
}
export interface PlanAppInput extends AssembleInput {
  /** Capabilities of the provider planning settles on, asked once. */
  readonly placement: PlacementFor<ProviderSelectionError>;
}
/** Assembly of an already resolved Landofile, which never asks a provider. */
export interface ResolvedPlanAppInput extends AssembleInput {
  readonly resolution: PlacedLandofile;
}

function* assemblePlan(
  input: AssembleInput,
  known: KnownEventSetResolution,
): Effect.fn.Return<
  CurrentExecutableAppPlan,
  AppPlannerError | PlanningInputUnavailableError,
  PluginRegistry | FileSyncPolicy
> {
  const { landofile: authoredLandofile, kind, mode, purpose } = input;
  const { pluginRegistry, fileSystem, pathsService } = yield* plannerServices;
  const contributionGraph = Option.getOrUndefined(yield* Effect.serviceOption(PluginContributionGraph));
  const plugins = loadedPluginImplementations(contributionGraph);
  const policyOwner = yield* FileSyncPolicy;
  const cacheService = Option.getOrUndefined(yield* Effect.serviceOption(CacheService));
  const {
    landofile,
    appSlug,
    defaultDomain,
    services: seeds,
    toolingResolution,
    provenance: landofileProvenance,
    invocationSites,
    appRoot,
    appName,
    landofilePath,
    encodedMetadata,
    globalConfig,
    appDefaults,
    provider,
    hostProvider,
    placement,
    manifests,
    topLevelEnvFiles,
    routes: resolvedRoutes,
    endpointProjection,
    primaryElection: { primary },
  } = known;
  const providerCapabilities = placement.capabilities;
  const nativeIdentity = { slug: appSlug, identity: input.identity };
  const nativeSlug = landoNativeAppSlug(nativeIdentity);
  const nativeDataSlug = landoNativeAppSlug({
    ...nativeIdentity,
    dataSlug: normalizeAppSlug(input.dataName ?? appName, appRoot),
  });
  const capabilityContext = {
    provider,
    capabilities: providerCapabilities,
    alternatives: providerAlternatives(pluginRegistry, manifests, policyOwner.platform),
  };
  const sshAgentIntent = resolveSshAgentIntent({ landofile, globalConfig });
  const gpgAgentIntent = resolveGpgAgentIntent({ landofile, globalConfig });
  const sshAgentExtension = sshAgentExtensionForIntent(sshAgentIntent);
  const appId = AppId.make(appSlug);
  const metadata: ServicePlan["metadata"] = {
    ...encodedMetadata,
    resolvedAt: DateTime.makeUnsafe(encodedMetadata.resolvedAt),
  };
  const routerEnabled = routerEnabledFrom(globalConfig?.router, landofile.router);
  const router = yield* resolvePlanRouter({
    enabled: routerEnabled,
    manifests,
    configured: globalConfig?.defaultRouterService,
    platform: policyOwner.platform,
  });
  const { networkPlan, globalCas } = yield* planGlobalNetworkTrust({
    network: globalConfig?.network,
    env: authoredLandofile.context.env,
    appRoot,
    landofilePath,
  });
  const fileSyncPolicy = {
    platform: policyOwner.platform,
    bindMountPerformance:
      providerCapabilities.bindMountPerformance === "slow" ? ("slow" as const) : ("native" as const),
    ...(globalConfig?.defaultFileSyncEngine === undefined
      ? {}
      : { defaultEngine: globalConfig.defaultFileSyncEngine }),
  };
  const selectFileSyncEngine = yield* Effect.cached(
    policyOwner.select({
      capabilities: providerCapabilities,
      defaultEngine: globalConfig?.defaultFileSyncEngine,
    }),
  );
  if (
    globalConfig?.defaultFileSyncEngine !== undefined &&
    globalConfig.defaultFileSyncEngine !== "passthrough"
  )
    yield* selectFileSyncEngine;
  const cacheRoot = pathsService?.roots.userCacheRoot ?? resolveUserCacheRoot();
  const sourceFingerprint =
    mode === "validate"
      ? undefined
      : yield* readAppPlanSourceFingerprint(appRoot, landofileProvenance).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        );
  const certificateAuthority = selectContributedCertificateAuthority<CertificateAuthorityCandidateDefinition>(
    contributionGraph,
    policyOwner.platform,
    () => manifestCertificateAuthorityCandidates(manifests),
  );
  const leafLocation = certificateLeafLocation({
    certsDir: (pathsService ?? makeLandoPaths()).certsDir,
    kind: input.kind,
    id: appId,
    root: appRoot,
    identity: input.identity,
  });
  const preparedApp = endpointProjection.preparedApp;
  const appFeatures = preparedApp.features;
  const composeConfigFileInputs = yield* loadComposeConfigFiles({
    appRoot,
    landofile,
    fileSystem,
    capabilities: providerCapabilities,
  });
  const trust = appRouteTrust(known, routerEnabled && router.selected !== undefined);
  const resolvedServices: ResolvedService[] = [];
  for (const seed of seeds) {
    const {
      name,
      service: pinnedService,
      authored,
      serviceType,
      resolution,
      resolvedArtifactTag,
      projectFiles,
      envFileInputs,
      prepared,
      endpointContributions,
    } = seed;
    const service = seed.authoredService;
    const routes = resolvedRoutes.get(name);
    const configSourceInputs = yield* resolveServiceConfigSources({
      appRoot,
      serviceName: name,
      config: service.config,
    });
    const resolvedAuthored = authoredStorageScopes(appRoot, name, resolution.normalizedConfig);
    const authoredStores = new Map(authored.byStore);
    for (const [store, info] of resolvedAuthored.byStore) authoredStores.set(store, info);
    const storageAuthored = { ...authored, byStore: authoredStores };
    const seededFeatureIds = plannerSeededFeatureIds(resolution.base);
    const securityFeature =
      resolution.base === "lando"
        ? yield* resolveSecurityFeature({
            appName: appSlug,
            appRoot,
            serviceName: name,
            security: pinnedService.security,
            network: globalConfig?.network,
            env: authoredLandofile.context.env,
            networkPlan,
            globalCas,
            fileSystem,
            paths: pathsService,
            routeTrust: trust,
          })
        : undefined;
    const certsFeature =
      resolution.base === "lando"
        ? yield* resolveCertsFeature({
            appName: appSlug,
            appRoot,
            serviceName: name,
            certs: resolution.normalizedConfig.certs ?? pinnedService.certs,
            hostnames: pinnedService.hostnames ?? [],
            routes: routes ?? [],
            defaultRouteHostname:
              routes === undefined ? defaultRouteHostname(name, appSlug, defaultDomain) : undefined,
            certificateAuthority,
            leafLocation,
            fileSystem,
          })
        : undefined;
    const plannerSeededFeatures = [
      securityFeature,
      certsFeature,
      { id: SSH_AGENT_FEATURE_ID, config: sshAgentExtension },
    ].filter((feature): feature is NonNullable<typeof feature> => feature !== undefined);
    const applicationConfigs = new Map<number, ApplicationConfig>();
    for (const feature of prepared.features) {
      if (!seededFeatureIds.has(feature.id)) continue;
      const replacement = plannerSeededFeatures.find((seeded) => seeded.id === feature.id);
      if (replacement !== undefined)
        applicationConfigs.set(feature.index, { _tag: "Materialized", config: replacement.config ?? {} });
    }
    yield* assertAgentSocketsCreateAdmission({
      purpose,
      provider,
      capabilities: providerCapabilities,
      service: name,
      hostSsh:
        sshAgentIntent.mode === "host" &&
        prepared.features.some((feature) => feature.id === SSH_AGENT_FEATURE_ID),
      gpgForward: gpgAgentIntent.forward && resolution.base === "lando",
    });
    resolvedServices.push({
      routes,
      name,
      service: pinnedService,
      authored: storageAuthored,
      serviceType,
      resolution,
      logSources: seed.logSources,
      plannedPort: seed.plannedPort,
      prepared,
      applicationConfigs,
      endpointContributions,
      resolvedArtifactTag,
      envFileInputs,
      projectFiles,
      configSourceInputs,
    });
  }
  const versionConstraints = versionConstraintsFor(landofileProvenance, landofile, landofilePath);
  const hostEvents = AppDefaults.isExcludedFromUserAppDefaults(appName, appRoot, pathsService)
    ? undefined
    : globalConfig?.hostEvents;
  const skipHostEvents = process.env[LANDO_HOST_EVENT_ENV] === "1";
  if (hostEvents !== undefined && !skipHostEvents)
    yield* checkHostEventsShell(hostEvents, pathsService?.configFile ?? "config.yml");
  const executableSites = yield* compilePlanInvocationSites({
    sites: invocationSites,
    hostEvents: skipHostEvents ? undefined : hostEvents,
    env: authoredLandofile.context.env,
  });
  const eventContext = { landofile, primary, hostEvents, skipHostEvents, invocationSites: executableSites };
  const { sshAgent: _sshAgent, gpgAgent: _gpgAgent, ...cacheLandofile } = landofile;
  const host = input.host ?? resolveHostFacts();
  // Validation, unknown plugin code, and scratches (their plan.bin is the cache) skip the app plan cache.
  const cache = mode !== "validate" && plugins.cacheable && kind !== "scratch" ? cacheService : undefined;
  const planCache =
    cache === undefined
      ? undefined
      : {
          store: cache,
          key: deriveAppPlanCacheKey({
            dataRoot: input.identity?.dataRoot,
            dataName: input.dataName ?? appName,
            kind: input.kind ?? "user",
            hostProvider,
            appRoot,
            ...(host === undefined ? {} : { host }),
            landofile: { ...cacheLandofile, provider },
            providerCapabilities,
            pluginManifests: manifests,
            pluginImplementations: plugins.coordinates,
            appFeatureEnv: preparedApp.environment.bindings,
            config: AppDefaults.cacheInput(routerEnabled, globalConfig?.scanner, {
              ...appDefaults,
              defaultDomain,
              sshAgentMode: sshAgentIntent.mode,
              gpgAgentForward: gpgAgentIntent.forward,
            }),
            ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
            versionConstraints,
            serviceInputs: {
              router: router.selected ?? null,
              fileSyncPolicy: fileSyncCacheInput(
                fileSyncPolicy,
                providerCapabilities,
                policyOwner.candidates,
              ),
              pendingSites: authoredLandofile.pendingSites,
              environment: environmentCacheInput(authoredLandofile),
              networkTrust: networkTrustCacheInput(networkPlan, globalCas, globalConfig?.network),
              invocationSites: executableSites,
              landofile: landofile.services ?? {},
              composition: {
                topLevelEnvFileInputs: topLevelEnvFiles.inputs,
                composeConfigFileInputs,
                services: resolvedServices.map(resolvedServiceCacheInput),
                appFeatures: appFeatures.map((entry) => ({
                  id: entry.id,
                  ...(entry.pluginId === undefined ? {} : { pluginId: entry.pluginId }),
                  priority: entry.definition.priority,
                  ...(entry.definition.activatedBy === undefined
                    ? {}
                    : { activatedBy: entry.definition.activatedBy }),
                  ...(entry.definition.selectors === undefined
                    ? {}
                    : { selectors: entry.definition.selectors }),
                  ...(entry.definition.mutates === undefined ? {} : { mutates: entry.definition.mutates }),
                  ...(entry.definition.requires === undefined ? {} : { requires: entry.definition.requires }),
                  ...(entry.config === undefined ? {} : { config: entry.config }),
                })),
              },
            },
          }),
        };
  const routeUrlContext = { filePath: landofilePath, enabled: routerEnabled, global: kind === "global" };
  const authorizeExposure = yield* planExposureGate(input, known);
  if (planCache !== undefined) {
    const cached = yield* readCachedAppPlan({
      cacheRoot,
      appName: appSlug,
      appRoot,
      key: planCache.key,
      env: authoredLandofile.context.env,
      fileSystem,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (cached !== null && hasServiceArtifacts(cached)) {
      yield* validateRouteUrls({ ...routeUrlContext, plan: cached });
      yield* assertRoutesCertificateCoverable(appRoot, cached.routes);
      yield* validateServiceProbes(cached);
      if (cached.fileSync.length > 0) yield* selectFileSyncEngine;
      yield* validateServiceDependencies(appRoot, cached.services);
      // An entry is purpose-free because planning derives the same fields for either purpose: the
      // reading caller's purpose decides which capability refusals this plan must pass.
      const cachedEvents = compileEffectiveEvents({ ...eventContext, services: cached.services });
      yield* assertPlanCreateAdmission({
        purpose,
        appRoot,
        capabilityContext,
        plan: { ...cached, events: cachedEvents },
        activations: preparedApp.activations,
        routerEnabled,
      });
      yield* authorizeExposure(cached);
      const proven = withCommittedLiteralDigests(cached, authoredLandofile);
      return attachProjectFileSnapshot(
        attachCompiledInvocationPlan(
          attachResolutionTooling(proven, toolingResolution),
          executableSites,
          cachedEvents,
        ),
        resolvedServices,
      );
    }
  }

  const plannedServiceDrafts = yield* planServiceDrafts({
    landofilePath,
    resolvedServices,
    mountContext: {
      appRoot,
      appSlug: nativeDataSlug,
      ...(landofile.configs === undefined ? {} : { configs: landofile.configs }),
    },
  });
  const appFeatureResult = yield* applyPreparedAppFeatures(
    {
      appName,
      appRoot,
      services: plannedServiceDrafts.map((entry) => entry.draft),
    },
    preparedApp,
  ).pipe(mapFailures((error) => appFeatureError(appRoot, error)));
  const { cloned, plannedWithClones } = yield* materializeClonedServiceDrafts(plannedServiceDrafts, {
    clones: appFeatureResult.clones,
    capabilities: providerCapabilities,
    resolvedServices,
    appRoot,
    appSlug,
    authoredServices: landofile.services,
    primary,
  });
  const finalized = yield* finalizeServices({
    manifests,
    configs: landofile.configs,
    plannedServiceDrafts: plannedWithClones,
    appId,
    appRoot,
    appKind: input.kind ?? "user",
    routerEnabled,
    appSlug,
    appName,
    dataSlug: nativeDataSlug,
    nativeSlug,
    defaultDomain,
    host,
    provider,
    providerCapabilities,
    metadata,
    selectFileSyncEngine,
    ordinaryFileSyncReason: fileSyncOrdinaryReason({
      capabilities: providerCapabilities,
      defaultEngine: globalConfig?.defaultFileSyncEngine,
    }),
    fileSystem,
    localCaSource: localCaSource(trust, leafLocation),
  });
  if (primary !== undefined && !Object.hasOwn(finalized.services, primary))
    return yield* Effect.die(
      new Error(`Elected primary service ${primary} is missing from the assembled plan.`),
    );
  yield* router.requireRoutable(finalized.routes.length, provider, hostProvider);
  const networking = yield* planNetworking({
    landofile,
    provenance: landofileProvenance,
    appRoot,
    slug: appSlug,
    identity: input.identity,
    sharedCrossAppNetwork: providerCapabilities.sharedCrossAppNetwork,
    serviceNames: Object.keys(finalized.services),
    serviceHostnames: finalized.serviceHostnames,
    resolvedServices,
    clones: cloned,
  });
  const requiredGlobalServices = [
    ...router.globalServices(finalized.routes.length),
    ...appFeatureResult.requires.globalServices,
  ];
  // Events are part of a desired plan, so they are compiled before the strict decode rather than
  // grafted onto the decoded result: `CurrentExecutableAppPlan` must see them in the plan it parses.
  const compiledEvents = compileEffectiveEvents({ ...eventContext, services: finalized.services });
  const plan = attachCompiledInvocationPlan(
    attachResolutionTooling(
      yield* decodeAppPlan(appRoot, {
        events: compiledEvents,
        id: appId,
        valueModel: 1,
        name: appName,
        slug: appSlug,
        root: input.identity?.appRoot ?? AbsolutePath.make(appRoot),
        ...(input.identity === undefined ? {} : { identity: input.identity }),
        provider,
        router: router.field(finalized.routes.length),
        services: finalized.services,
        ...(primary === undefined ? {} : { primaryService: primary }),
        routes: finalized.routes,
        ...(networking !== undefined ? { networking } : {}),
        stores: finalized.stores,
        fileSync: finalized.fileSync,
        fileSyncPolicy: finalized.fileSyncPolicy,
        metadata: encodedMetadata,
        extensions: appPlanExtensions({
          landofile,
          sshAgent: sshAgentExtension,
          gpgForward: gpgAgentIntent.forward,
          capabilities: providerCapabilities,
        }),
        ...(requiredGlobalServices.length === 0
          ? {}
          : { requires: { globalServices: [...new Set(requiredGlobalServices)] } }),
      }).pipe(
        Effect.tap((decoded) => validateConnectionValues(appRoot, decoded.services)),
        Effect.map((decoded) => attachScanPlans(decoded, globalConfig?.scanner, resolvedServices)),
        Effect.map((decoded) => withCommittedLiteralDigests(decoded, authoredLandofile)),
        Effect.flatMap((decoded) => adoptDotenvFiles(decoded, landofileProvenance)),
      ),
      toolingResolution,
    ),
    executableSites,
    compiledEvents,
  );
  yield* assertPlanCreateAdmission({
    purpose,
    appRoot,
    capabilityContext,
    plan,
    activations: preparedApp.activations,
    routerEnabled,
  });
  yield* verifyComposedExtraArgs(plannedServiceDrafts, plan.services, landofilePath);
  yield* validateServiceProbes(plan);
  yield* validateRouteUrls({ ...routeUrlContext, plan });
  yield* authorizeExposure(plan);
  if (
    planCache !== undefined &&
    input.readOnly !== true &&
    !hasSkippedUnsatisfiedVersionConstraint(versionConstraints, CORE_VERSION)
  ) {
    yield* publishAppPlanCache(planCache.store, {
      cacheRoot,
      appName: appSlug,
      appRoot,
      key: planCache.key,
      plan,
      versionConstraints,
      shadowHostChecks: finalized.shadowHostChecks,
      gitHostChecks: finalized.gitHostChecks,
    });
  }
  return attachProjectFileSnapshot(plan, resolvedServices);
}

export const planApp = Effect.fn("AppPlanner.assemble")(
  function* (input: PlanAppInput) {
    return yield* assemblePlan(input, yield* resolveKnownEventSet({ ...(yield* plannerServices), ...input }));
  },
  (effect, input) =>
    effect.pipe(
      mapFailures((error) => attributePlanningFailure(error, input)),
      // An app plan reads every input it names; only a lint narrows them (`planResolvedApp`).
      Effect.provideService(PlanningInputs, PlanningInputs.defaultValue()),
      Effect.catchTag("PlanningInputUnavailableError", (error) => Effect.die(error)),
    ),
);

export const planResolvedApp = Effect.fn("AppPlanner.assembleResolved")(
  function* (input: ResolvedPlanAppInput) {
    return yield* assemblePlan(input, yield* knownEventSetOf(input.resolution));
  },
  (effect, input) => effect.pipe(mapFailures((error) => attributePlanningFailure(error, input))),
);
