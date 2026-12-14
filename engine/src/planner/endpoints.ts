import { PROJECT_USER_MAPPING_EXTENSION_KEY } from "@lando/container-runtime/project-user-realization";
import {
  CapabilityError,
  DataTreeOwnershipCapabilityError,
  type FileSyncSelectionError,
  LandofileValidationError,
  type PublicationUnsupportedError,
  type RouteInputError,
  ServiceFeatureError,
  ServiceTypeError,
} from "@lando/sdk/errors";
import {
  type AppId,
  type FileSyncPlan,
  type FileSyncPolicy,
  type FileSyncPolicyReason,
  type LandofileShape,
  type PluginManifest,
  type ProviderCapabilities,
  type ProviderId,
  RouteHostname,
  type RoutePlan,
  type ServicePlan,
  type StorageScope,
  clonedServiceParent,
  defaultRouteHostname,
  parseContainerDestination,
  routeListenerPreference,
  selectHttpEndpoint,
  serviceAppMount,
} from "@lando/sdk/schema";
import type { FileSystem, ServiceTypeHostFacts } from "@lando/sdk/services";
import { type Context, Effect, Predicate, Schema } from "effect";
import { type SelectedFileSyncPolicy, serviceFileSyncPolicy } from "../plugins/file-sync-policy.ts";
import { finalizeDataVersion } from "../services/data-version.ts";
import { validateServiceDependencies } from "../services/dependency-validation.ts";
import { endpointValidationError, normalizeEndpointFacts } from "../services/endpoint-normalizer.ts";
import { redirectLogSourceBuildSteps, runtimeFollowLogSources } from "../services/redirect-log-sources.ts";
import { applyHostReachability } from "../subsystems/networking.ts";
import { isAuthoredBuildStep } from "./authored-build-step.ts";
import { createBuildPrepareJobs } from "./build-prepare.ts";
import { stampCommandSupervision } from "./command-supervision.ts";
import { dataTreeOwnershipStep, projectUserVolumeTrees, resolveDataTreeOwnership } from "./data-tree.ts";
import { createDependencyEnvironments } from "./dependency-environments.ts";
import { derivedServiceSource } from "./derived-source.ts";
import { endpointsForRoutes, resolveRoute } from "./endpoint-routes.ts";
import {
  LOG_SOURCES_EXTENSION_KEY,
  SERVICE_FEATURES_EXTENSION_KEY,
  serviceFeatureBuildSteps,
  serviceFeatureExtension,
  servicePlanFromDraft,
} from "./extensions.ts";
import { collectFileSyncEntries, plannedFileSyncPolicy } from "./file-sync.ts";
import { type GitHostCheck, readGitDirectories, worktreeGitMounts } from "./git-host-checks.ts";
import { applyServiceHome, homeIntentForArtifact } from "./home.ts";
import { withLocalCaTrust } from "./local-ca-trust.ts";
import { deriveMountOverlays, prepareServiceMounts, realizeServiceMounts } from "./mounts.ts";
import { encodeServicePlan } from "./plan-decode.ts";
import {
  type ResolvedProjectUser,
  projectUserRenumberStep,
  projectUserTmpfsMounts,
  resolveProjectUser,
} from "./project-user.ts";
import { requiredLogSourceCapabilityError } from "./resource-capabilities.ts";
import { stampGeneratedBackendTls } from "./route-certificate-defaults.ts";
import { withRouteHostnameEnv } from "./route-hostname-env.ts";
import { makeRouteAccumulator, prioritizeRoutes } from "./route-identity.ts";
import { resolveServiceArtifact } from "./service-artifact.ts";
import { type AuthoredStorageInfo, type PlannedServiceDraft, servicePlanError } from "./service-types.ts";
import type { ShadowHostCheck } from "./shadow-host-checks.ts";
import { collectPlannedStores } from "./storage.ts";

export { resolveRoute } from "./endpoint-routes.ts";

export interface FinalizedServices {
  readonly gitHostChecks: readonly GitHostCheck[];
  readonly shadowHostChecks: readonly ShadowHostCheck[];
  readonly services: Record<string, unknown>;
  readonly serviceHostnames: Record<string, ReadonlyArray<string>>;
  readonly stores: ReadonlyArray<{
    readonly name: string;
    readonly scope: StorageScope;
    readonly kind?: "data" | "cache";
    readonly key?: string;
  }>;
  readonly fileSync: ReadonlyArray<FileSyncPlan>;
  readonly fileSyncPolicy: FileSyncPolicy;
  readonly routes: ReadonlyArray<RoutePlan>;
}

export const finalizeServices = Effect.fn("AppPlanner.finalizeServices")(function* (input: {
  readonly plannedServiceDrafts: ReadonlyArray<PlannedServiceDraft>;
  readonly manifests: readonly PluginManifest[];
  readonly appId: ReturnType<typeof AppId.make>;
  readonly appRoot: string;
  readonly appSlug: string;
  readonly nativeSlug?: string;
  readonly dataSlug?: string;
  readonly appName: string;
  readonly appKind?: "user" | "global" | "scratch";
  readonly routerEnabled: boolean;
  readonly configs?: LandofileShape["configs"];
  readonly defaultDomain: string;
  readonly host?: ServiceTypeHostFacts | undefined;
  readonly provider: ProviderId;
  readonly providerCapabilities: ProviderCapabilities;
  readonly metadata: ServicePlan["metadata"];
  readonly ordinaryFileSyncReason: FileSyncPolicyReason;
  readonly selectFileSyncEngine: Effect.Effect<SelectedFileSyncPolicy | undefined, FileSyncSelectionError>;
  readonly fileSystem?: Context.Service.Shape<typeof FileSystem> | undefined;
  readonly localCaSource?: string | undefined;
}): Effect.fn.Return<
  FinalizedServices,
  | LandofileValidationError
  | FileSyncSelectionError
  | CapabilityError
  | DataTreeOwnershipCapabilityError
  | PublicationUnsupportedError
  | RouteInputError
> {
  const services: Record<string, unknown> = {};
  const shadowHostChecks: ShadowHostCheck[] = [];
  const gitHostChecks: GitHostCheck[] = [];
  const serviceHostnames: Record<string, ReadonlyArray<string>> = {};
  const stores = collectPlannedStores(input.appRoot);
  const fileSync: Array<FileSyncPlan> = [];
  const servicePolicies: Record<string, FileSyncPolicy["services"][string]> = {};
  let selectedEngine: SelectedFileSyncPolicy | undefined;
  const routeAccumulator = makeRouteAccumulator();
  const projectUsers = new Map<string, ResolvedProjectUser>();
  const environments = createDependencyEnvironments(input);
  for (const entry of input.plannedServiceDrafts) {
    const {
      name,
      hostnames,
      authored,
      authoredStorage,
      draft,
      logSources,
      routes: authoredRoutes,
      extensions,
    } = entry;
    const followLogSources = runtimeFollowLogSources(logSources);
    const providerSupportsLogSources = input.providerCapabilities.serviceLogSources === true;
    const requiredFollowSource = followLogSources.find((source) => source.required === true);
    const logSourceError = requiredLogSourceCapabilityError(input.provider, input.providerCapabilities, {
      name,
      ...(requiredFollowSource === undefined ? {} : { id: String(requiredFollowSource.id) }),
    });
    if (logSourceError !== undefined) yield* Effect.fail(logSourceError);

    const unavailableFollowSources = providerSupportsLogSources
      ? []
      : followLogSources.filter((source) => source.required !== true);
    const extensionsForPlan: ServicePlan["extensions"] =
      unavailableFollowSources.length === 0
        ? extensions
        : {
            ...extensions,
            [LOG_SOURCES_EXTENSION_KEY]: {
              ...(Predicate.isObject(extensions[LOG_SOURCES_EXTENSION_KEY])
                ? extensions[LOG_SOURCES_EXTENSION_KEY]
                : {}),
              unavailableFollow: unavailableFollowSources.map((source) => ({
                id: String(source.id),
                path: String(source.path),
                reason:
                  "This provider cannot follow log files. Set `strategy: redirect` on this source to view it with `lando logs`.",
              })),
            },
          };
    const storeOwner = entry.storeOwner ?? name;
    const context = {
      appRoot: input.appRoot,
      appSlug: input.dataSlug ?? input.appSlug,
      serviceName: name,
      storeOwner,
      configs: input.configs,
    };
    const preparedMounts = prepareServiceMounts({
      context,
      servicePlan: servicePlanFromDraft(draft, [], input.metadata, extensionsForPlan),
      normalizedConfig: draft.normalizedConfig,
      storage: authoredStorage,
    });
    if (preparedMounts instanceof LandofileValidationError || preparedMounts instanceof ServiceFeatureError)
      return yield* Effect.fail(
        servicePlanError({ appRoot: input.appRoot, serviceName: name, cause: preparedMounts }),
      );
    const { storageOwnership } = preparedMounts;
    const redirectSteps = redirectLogSourceBuildSteps({ logSources, base: draft.base });
    const appMount = serviceAppMount(preparedMounts.servicePlan);
    const artifactIntent = resolveServiceArtifact(preparedMounts.servicePlan, entry, input.manifests);
    if (artifactIntent instanceof ServiceTypeError)
      return yield* servicePlanError({ appRoot: input.appRoot, serviceName: name, cause: artifactIntent });
    const homeIntent = homeIntentForArtifact(entry.homeIntent, artifactIntent.artifact);
    // A clone is a companion of its parent and shares its namespace mapping:
    // the mapping is independent of the clone's own process user and home
    // decision, so reuse the parent's resolution instead of re-deriving one
    // from the clone's overridden `user:`.
    const derivedFrom = derivedServiceSource(draft);
    const clonedFrom = derivedFrom ?? clonedServiceParent(draft);
    const projectUserResolution =
      (clonedFrom === undefined ? undefined : projectUsers.get(clonedFrom)) ??
      resolveProjectUser({
        appKind: input.appKind ?? "user",
        serviceName: name,
        serviceTypeLabel: homeIntent.serviceType,
        appRoot: input.appRoot,
        provider: input.provider,
        capabilities: input.providerCapabilities,
        authored: draft.normalizedConfig.projectUser,
        authoredUser: draft.normalizedConfig.user,
        stockLauncher:
          draft.launcherProjectUser === true &&
          draft.entrypoint === undefined &&
          draft.normalizedConfig.command === undefined &&
          draft.normalizedConfig.entrypoint === undefined,
        processUser: draft.user,
        appSourceMounted: appMount !== undefined,
        identity: homeIntent.identity,
        host: input.host,
      });
    if (
      projectUserResolution instanceof LandofileValidationError ||
      projectUserResolution instanceof CapabilityError
    )
      return yield* Effect.fail(projectUserResolution);
    projectUsers.set(name, projectUserResolution);
    const projectUserFields = {
      ...(projectUserResolution.projectUser === undefined
        ? {}
        : { projectUser: projectUserResolution.projectUser }),
      ...(projectUserResolution.explanation === undefined
        ? {}
        : { projectUserExplanation: projectUserResolution.explanation }),
    };
    const projectUserMapping =
      projectUserResolution.projectUser !== undefined &&
      input.providerCapabilities.projectUserMapping === "image-renumber"
        ? { [PROJECT_USER_MAPPING_EXTENSION_KEY]: "image-renumber" }
        : {};
    const withEnvironment = environments.prepare(
      {
        ...artifactIntent,
        ...projectUserFields,
        extensions: { ...artifactIntent.extensions, ...projectUserMapping },
      },
      entry,
    );
    if (withEnvironment instanceof LandofileValidationError) return yield* withEnvironment;
    const shadowResult = yield* deriveMountOverlays({
      context,
      servicePlan: withEnvironment,
      fileSystem: input.fileSystem,
    });
    shadowHostChecks.push(...shadowResult.shadowHostChecks);
    const planWithShadows = shadowResult.servicePlan;
    const planWithProjectUser = {
      ...planWithShadows,
      ...projectUserFields,
      mounts: projectUserTmpfsMounts(planWithShadows.mounts, projectUserResolution.projectUser),
    };
    const extensionsForService = stampCommandSupervision({
      appRoot: input.appRoot,
      draft,
      authoredCommand: entry.authoredCommand,
      extensions: { ...extensionsForPlan, ...projectUserMapping },
    });
    if (extensionsForService instanceof LandofileValidationError) return yield* extensionsForService;
    const engine =
      appMount !== undefined &&
      input.providerCapabilities.bindMountPerformance === "slow" &&
      draft.normalizedConfig.appMount !== false &&
      draft.normalizedConfig.appMount?.accelerate !== false
        ? yield* input.selectFileSyncEngine
        : undefined;
    const accelerate = engine !== undefined;
    if (engine !== undefined) {
      selectedEngine = engine;
    }
    servicePolicies[name] = serviceFileSyncPolicy({
      mounted: appMount !== undefined,
      optedOut:
        draft.normalizedConfig.appMount !== false && draft.normalizedConfig.appMount?.accelerate === false,
      selected: engine,
      ordinaryReason: input.ordinaryFileSyncReason,
    });
    let gitDirectories: GitHostCheck["directories"] = null;
    if (!accelerate && appMount !== undefined) {
      const gitPath = `${appMount.source}/.git`;
      gitDirectories = yield* readGitDirectories(gitPath, appMount.target, input.fileSystem);
      gitHostChecks.push({ path: gitPath, target: appMount.target, directories: gitDirectories });
    }
    const homePlan = applyServiceHome({
      servicePlan: {
        ...planWithProjectUser,
        mounts: [...planWithProjectUser.mounts, ...worktreeGitMounts(planWithShadows, gitDirectories)],
      },
      serviceName: name,
      storeOwner,
      appSlug: input.dataSlug ?? input.appSlug,
      appRoot: input.appRoot,
      intent: homeIntent,
      ...(projectUserResolution.projectUser === undefined
        ? {}
        : { projectUser: projectUserResolution.projectUser }),
    });
    if (homePlan instanceof LandofileValidationError) return yield* Effect.fail(homePlan);
    const cacheStores = new Set<string>();
    const storageByTarget = new Map<string, AuthoredStorageInfo>();
    for (const mount of homePlan.mounts) {
      if (mount.type !== "volume") continue;
      const resolvedStorageTarget = (draft.normalizedConfig.storage ?? []).some((entry) => {
        if (typeof entry === "string") return false;
        const destination = parseContainerDestination(entry.target);
        return destination.ok && destination.value === mount.target;
      });
      const storageInfo =
        preparedMounts.storageByTarget.get(mount.target) ??
        (mount.origin !== "derived" && resolvedStorageTarget ? authored.byStore.get(mount.store) : undefined);
      if (storageInfo !== undefined) storageByTarget.set(mount.target, storageInfo);
      if (storageInfo?.kind === "cache") cacheStores.add(mount.store);
    }
    // Data-tree ownership resolves here, where the composed `draft.user` and
    // the service type's image identity are both final. The step it produces
    // prepares the tree during the image build, so the planned user owns the
    // named volume the runtime seeds from that path.
    const ownedTrees = resolveDataTreeOwnership({
      serviceName: name,
      serviceType: homeIntent.serviceType,
      identity: homeIntent.identity,
      hasCustomImage: homeIntent.customImage === true,
      trees: storageOwnership,
      plannedUser: draft.user,
    });
    if (ownedTrees instanceof DataTreeOwnershipCapabilityError) {
      return yield* Effect.fail(ownedTrees);
    }
    const ownershipTrees = [...ownedTrees];
    const home = homePlan.home;
    const catalogPreparesHome =
      home?.state === "persisted" &&
      home.user !== undefined &&
      !homeIntent.customImage &&
      homeIntent.identity?.preparedHomes?.includes(home.user) === true;
    if (catalogPreparesHome) {
      const preparedHome = resolveDataTreeOwnership({
        serviceName: name,
        serviceType: homeIntent.serviceType,
        identity: homeIntent.identity,
        hasCustomImage: false,
        trees: [{ target: home.target, owner: "planned-user", seededOwners: [] }],
        plannedUser: home.user,
      });
      if (preparedHome instanceof DataTreeOwnershipCapabilityError) return yield* Effect.fail(preparedHome);
      ownershipTrees.push(...preparedHome);
    }
    // A clone seeds no data of its own: it shares the parent's stores, and the
    // parent's derived image already prepares their ownership. Only an ordinary
    // service prepares the fresh volume trees its project user writes, including
    // a persisted home the catalog does not prepare (a numeric project user's).
    if (clonedFrom === undefined) {
      ownershipTrees.push(
        ...projectUserVolumeTrees({
          mounts: homePlan.mounts,
          cacheStores,
          dependencyEnvironmentStores: environments.stores,
          declaredOwnership: storageOwnership,
          ...(projectUserResolution.projectUser === undefined
            ? {}
            : { projectUser: projectUserResolution.projectUser }),
          ...(catalogPreparesHome ? { homeStore: home.store } : {}),
        }),
      );
    }
    const homeTarget = home?.state === "persisted" ? home.target : undefined;
    const ownershipStep = dataTreeOwnershipStep(
      ownershipTrees.map((tree) =>
        tree.target === homeTarget ? { ...tree, access: "home" as const } : tree,
      ),
      storageOwnership,
    );
    // Features seed the image trees before ownership is prepared for authored build steps.
    const firstAuthoredStep = draft.buildSteps.findIndex(isAuthoredBuildStep);
    const ownershipIndex = firstAuthoredStep === -1 ? draft.buildSteps.length : firstAuthoredStep;
    // Renumber before anything gives a tree to the account by name, so a
    // prepared home and every owned data tree resolve to the host ids.
    const renumberStep = projectUserRenumberStep({
      identity: homeIntent.identity,
      mapping: input.providerCapabilities.projectUserMapping,
      projectUser: projectUserResolution.projectUser,
      host: input.host,
    });
    const draftForPlan = {
      ...draft,
      storageOwnership,
      buildSteps: [
        ...(renumberStep === undefined ? [] : [renumberStep]),
        ...draft.buildSteps.slice(0, ownershipIndex),
        ...(ownershipStep === undefined ? [] : [ownershipStep]),
        ...draft.buildSteps.slice(ownershipIndex),
        ...redirectSteps,
      ],
    };
    const { endpoints, conflicts } = normalizeEndpointFacts(
      draft.endpoints,
      draft.normalizedConfig,
      authoredRoutes === undefined ? undefined : { service: name, routes: authoredRoutes },
    );
    const endpointError = endpointValidationError(endpoints, { appRoot: input.appRoot, serviceName: name });
    if (endpointError !== undefined) return yield* Effect.fail(endpointError);
    const planned = applyHostReachability(
      {
        ...servicePlanFromDraft({ ...draftForPlan, endpoints }, [], input.metadata, extensionsForService),
        mounts: homePlan.mounts,
        environment: withEnvironment.environment,
        home: homePlan.home,
        ...projectUserFields,
      },
      input.providerCapabilities.hostReachability,
    );
    const servicePlan = {
      ...withLocalCaTrust(planned, input.localCaSource, draft.base),
      ...(logSources.length === 0 ? {} : { logSources }),
      ...(entry.plannedPort === undefined ? {} : { plannedPort: entry.plannedPort }),
      ...(entry.dotenv === undefined ? {} : { dotenv: entry.dotenv }),
    };

    const withArtifact = resolveServiceArtifact(servicePlan, entry, input.manifests);
    if (withArtifact instanceof ServiceTypeError)
      return yield* Effect.fail(
        servicePlanError({ appRoot: input.appRoot, serviceName: name, cause: withArtifact }),
      );
    const source = derivedFrom === undefined ? undefined : environments.consumers.get(derivedFrom);
    if (derivedFrom !== undefined && source === undefined)
      return yield* Effect.die(
        new Error(`Parent ${derivedFrom} must finalize before derived service ${name}.`),
      );
    const withBuildInputs =
      source === undefined
        ? withArtifact
        : {
            ...withArtifact,
            extensions: {
              ...withArtifact.extensions,
              [SERVICE_FEATURES_EXTENSION_KEY]: {
                ...serviceFeatureExtension(withArtifact.extensions),
                // Finalization adds ownership, renumber and redirect steps to the source.
                // Use those exact build inputs without inheriting app-phase steps.
                buildSteps: serviceFeatureBuildSteps(source.extensions).filter(
                  (step) => step.phase !== "app",
                ),
              },
            },
          };
    const servicePlanWithHome = realizeServiceMounts(
      finalizeDataVersion(withBuildInputs, entry.dataVersionProcess),
      input.providerCapabilities,
      accelerate,
    );

    const generatedCertificate = draft.normalizedConfig.certs === true;
    const tls = { certificate: draft.certs, generated: generatedCertificate };
    const routeRefs: Array<ServicePlan["routes"][number]> = [];
    if (authoredRoutes !== undefined) {
      const facetsFor = endpointsForRoutes(servicePlanWithHome.endpoints);
      for (const [routeIndex, route] of authoredRoutes.entries()) {
        for (const plan of stampGeneratedBackendTls(
          yield* resolveRoute(
            input.appRoot,
            name,
            servicePlanWithHome.endpoints,
            route,
            generatedCertificate,
            { conflict: conflicts?.get(route), numericFacets: facetsFor(route) },
          ),
          tls,
        )) {
          routeRefs.push(
            ...(yield* routeAccumulator.add(
              plan,
              route.source ?? { path: ["services", name, "routes", routeIndex] },
            )),
          );
        }
      }
    } else {
      // Discovery uses the same preference the binder will, then records the
      // resolved endpoint on the plan for reporting; it never turns that result
      // into an authored selector before the binder chooses.
      const selection = selectHttpEndpoint(
        servicePlanWithHome.endpoints,
        undefined,
        routeListenerPreference("https", generatedCertificate),
      );
      if (selection.status !== "none") {
        const hostname = defaultRouteHostname(name, input.appSlug, input.defaultDomain);
        if (!Schema.is(RouteHostname)(hostname)) {
          const message = `Default route hostname ${hostname} exceeds the 253-character limit.`;
          const remediation =
            "Shorten proxy.defaultDomain or author routes for this service with a shorter hostname.";
          return yield* new LandofileValidationError({
            file: input.appRoot,
            message,
            remediation,
            issues: [{ path: ["services", name], rule: "landofile.route", message, suggestion: remediation }],
          });
        }
        for (const plan of stampGeneratedBackendTls(
          yield* resolveRoute(
            input.appRoot,
            name,
            servicePlanWithHome.endpoints,
            {
              hostname,
              scheme: "https",
              filters: [],
            },
            generatedCertificate,
          ),
          tls,
        )) {
          routeRefs.push(
            ...(yield* routeAccumulator.add(
              selection.status === "selected"
                ? { ...plan, endpoint: selection.endpoint.names[0] ?? selection.endpoint.port }
                : plan,
              { path: ["services", name] },
            )),
          );
        }
      }
    }
    const servicePlanWithRoutes: ServicePlan = {
      ...servicePlanWithHome,
      routes: routeRefs.filter(
        (ref, index) => routeRefs.findIndex((other) => other.index === ref.index) === index,
      ),
    };
    const routedServicePlan = withRouteHostnameEnv({
      service: servicePlanWithRoutes,
      routes: routeAccumulator.routes,
      routerEnabled: input.routerEnabled,
      keys: entry.routeHostnameEnv ?? [],
    });

    serviceHostnames[name] = hostnames;
    environments.consumers.set(name, routedServicePlan);
    services[name] = yield* encodeServicePlan(input.appRoot, name, routedServicePlan);
    for (const mount of routedServicePlan.mounts) {
      if (mount.type !== "volume") continue;
      const storageInfo = storageByTarget.get(mount.target);
      const error = stores.add(
        (mount.origin === "service" ? environments.stores.get(mount.store) : undefined) ?? {
          name: mount.store,
          scope: storageInfo?.scope ?? "service",
          kind: storageInfo?.kind ?? "data",
          ...(storageInfo?.key === undefined ? {} : { key: storageInfo.key }),
        },
        name,
      );
      if (error !== undefined) return yield* Effect.fail(error);
    }
    if (engine !== undefined) {
      fileSync.push(
        ...collectFileSyncEntries({
          appId: input.appId,
          appRoot: input.appRoot,
          appName: input.appName,
          serviceName: name,
          servicePlan: routedServicePlan,
          engineId: engine.id,
        }),
      );
    }
  }

  const dependencyServices = environments.finish();
  if (dependencyServices instanceof LandofileValidationError) return yield* dependencyServices;
  const prepared = yield* createBuildPrepareJobs(input, environments.consumers, dependencyServices);
  for (const [name, service] of [...dependencyServices, ...prepared])
    services[name] = yield* encodeServicePlan(input.appRoot, name, service);
  for (const store of environments.stores.values()) {
    const error = stores.add(store, "dependency environments");
    if (error !== undefined) return yield* error;
  }
  yield* validateServiceDependencies(input.appRoot, services);
  return {
    gitHostChecks,
    shadowHostChecks,
    services,
    serviceHostnames,
    stores: stores.values(),
    fileSync,
    fileSyncPolicy: plannedFileSyncPolicy({
      selected: selectedEngine,
      services: servicePolicies,
      jobs: [...dependencyServices.values(), ...prepared.values()],
      ordinaryReason: input.ordinaryFileSyncReason,
    }),
    routes: prioritizeRoutes(routeAccumulator.routes),
  };
});
