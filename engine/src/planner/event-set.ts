import {
  type InvocationProgram,
  compileInvocationSites,
  compileShownSites,
} from "@lando/landofile/compiled-sites";
import { provenanceOf } from "@lando/landofile/provenance";
import { landofileValidationError, unavailableEntryPath } from "@lando/landofile/validation";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileValidationError, causeMessage } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppIdentity,
  type AppRef,
  type LandofileShape,
  type LoadScopedLandofile,
  type ProviderId,
  ServiceName,
  ServiceScopedLandofile,
  authoredProbeTargetError,
  landoNativeAppSlug,
  normalizeAppSlug,
} from "@lando/sdk/schema";
import {
  ConfigService,
  FileSystem,
  PathsService,
  PluginRegistry,
  type ProviderPlacement,
} from "@lando/sdk/services";
import { type Context, DateTime, Effect, Option, Result } from "effect";
import { routerEnabledFrom } from "../config/router-config.ts";
import { hostProviderIdFrom } from "../providers/host-provider.ts";
import { resolveForkSecretInputs } from "../scratch-app/fork-inputs.ts";
import { resolveGpgAgentIntent } from "../subsystems/gpg-agent/intent.ts";
import type { WorkspaceRestrictions } from "../workspaces/root-record.ts";
import { resolveUserAppDefaults } from "./app-defaults.ts";
import {
  dormantEventCandidates,
  dormantEventNames,
  isEventSite,
  withoutDormantEvents,
} from "./dormant-events.ts";
import { compileEffectiveTooling, resolveEffectiveTooling } from "./effective-tooling.ts";
import { requireServiceProjection } from "./endpoint-availability.ts";
import { projectEndpoints } from "./endpoint-projection.ts";
import { eventHostChoiceIssues } from "./event-host-choices.ts";
import { validEventNames } from "./event-names.ts";
import { planningHostShellIssues } from "./host-shell-issues.ts";
import { effectiveInvocationSites, withRouteCaptures } from "./invocation-authority.ts";
import { materializeLandofileScopes, pathIsBlocked, serviceScopeContext } from "./landofile-scopes.ts";
import { ExcludedGlobalPrimaryTargets, electPrimaryService } from "./primary-service.ts";
import {
  type PlannerIssue,
  attributePlannerIssue,
  validateResolvedLandofile,
} from "./resolved-validation.ts";
import { applyRouteDemandedCertificates } from "./route-certificate-defaults.ts";
import {
  type PlanningUnavailableSite,
  type ResolvedServiceSeed,
  resolveServiceSeeds,
} from "./service-seeds.ts";
import { contributionId, resolveHostFacts } from "./service-types.ts";
import type { ToolingServiceContribution } from "./tooling-composition.ts";
import { toolingAndEventIssues } from "./tooling-event-issues.ts";
import { materializeWholeDocument, pendingAfterSeeds } from "./whole-document-expressions.ts";
import {
  WORKTREE_ISOLATION_KEY,
  decodeWorktreeIsolation,
  isolateWorktreeRoutes,
} from "./worktree-isolation.ts";

export interface KnownEventSetInput<P extends ProviderPlacement | undefined, E> {
  readonly identity?: AppIdentity | undefined;
  readonly dataName?: string;
  readonly kind?: AppRef["kind"] | undefined;
  readonly landofile: LoadScopedLandofile;
  readonly pluginRegistry: Context.Service.Shape<typeof PluginRegistry>;
  readonly configService: Context.Service.Shape<typeof ConfigService> | undefined;
  readonly fileSystem: Context.Service.Shape<typeof FileSystem> | undefined;
  readonly pathsService: Context.Service.Shape<typeof PathsService> | undefined;
  /**
   * Capabilities of the plan's provider, asked once materialized identity scopes settle which
   * provider that is. Lint answers with the offline declaration, which may be missing.
   */
  readonly placement: (provider: ProviderId) => Effect.Effect<P, E>;
  readonly file?: string;
  readonly appRoot?: AbsolutePath;
  /** Set when Lando's own record says that the folder is a workspace. */
  readonly workspace?: WorkspaceRestrictions;
  /** Isolated load failures to keep unavailable during lint resolution. */
  readonly unavailableSites?: readonly PlanningUnavailableSite[];
}

export type { PlanningUnavailableSite };

/** The services resolution reads; only the plugin registry is required. */
export const plannerServices = Effect.gen(function* () {
  return {
    pluginRegistry: yield* PluginRegistry,
    configService: Option.getOrUndefined(yield* Effect.serviceOption(ConfigService)),
    fileSystem: Option.getOrUndefined(yield* Effect.serviceOption(FileSystem)),
    pathsService: Option.getOrUndefined(yield* Effect.serviceOption(PathsService)),
  };
});

const resolveLandofile = Effect.fn("AppPlanner.resolve")(function* <
  P extends ProviderPlacement | undefined,
  E,
>(input: KnownEventSetInput<P, E>, mode?: "diagnostic") {
  const unavailableSites = input.unavailableSites ?? [];
  const { pluginRegistry, configService, fileSystem, pathsService } = input;
  let landofile = input.landofile.document;
  const appRoot = input.appRoot ?? input.landofile.context.appRoot;
  const landofilePath = input.file ?? provenanceOf(input.landofile)?.landofilePath ?? appRoot;
  const appName = landofile.name;
  const dataName = input.dataName ?? appName;
  const host = resolveHostFacts();
  const encodedMetadata = {
    resolvedAt: DateTime.formatIso(yield* DateTime.now),
    source: landofilePath,
    runtime: 4 as const,
  };
  const globalConfig = configService === undefined ? undefined : yield* configService.load;
  const loadBlocked =
    unavailableSites.length === 0
      ? undefined
      : unavailableSites.map(({ path }) => unavailableEntryPath(path));
  const heldSites =
    loadBlocked && input.landofile.pendingSites.filter((site) => pathIsBlocked(loadBlocked, site.path));
  const candidates = dormantEventCandidates(landofile.events, provenanceOf(input.landofile)?.skippedTooling);
  const materialized = yield* materializeLandofileScopes({
    landofile: !heldSites?.length
      ? input.landofile
      : {
          ...input.landofile,
          pendingSites: input.landofile.pendingSites.filter((site) => !pathIsBlocked(loadBlocked, site.path)),
        },
    appRoot,
    landofilePath,
    globalConfig,
    deferredEvents: candidates,
  });
  const { provenance } = materialized;
  const { appSlug, defaultDomain, deferredSites } = materialized;
  const nativeSlug = landoNativeAppSlug({ slug: appSlug, identity: input.identity });
  landofile = materialized.landofile;
  // A workspace gets no host-proxy. Its containers can rewrite the managed override that names it, so
  // Lando's record decides as well. Decided before any service feature is declared, so validation and
  // endpoint projection read the same feature set.
  const { isolation, issues: isolationIssues } = decodeWorktreeIsolation(
    input.kind === undefined || input.kind === "user" ? landofile[WORKTREE_ISOLATION_KEY] : undefined,
  );
  const includeHostProxy = input.workspace === undefined && isolation?.workspace === undefined;
  const appDefaults = resolveUserAppDefaults(appName, appRoot, pathsService, globalConfig);
  const hostProvider = yield* hostProviderIdFrom(globalConfig?.defaultProvider);
  const provider = landofile.provider ?? hostProvider;
  const placement = yield* input.placement(provider);
  const manifests = yield* pluginRegistry.list.pipe(
    mapFailures(
      (error) =>
        new LandofileValidationError({
          message: `Failed to enumerate plugin contributions: ${causeMessage(error)}.`,
          remediation: "Repair the failing plugin registration and retry planning.",
          file: landofilePath,
          issues: [],
        }),
    ),
  );
  const resolvedSeeds = yield* resolveServiceSeeds({
    dataName,
    nativeDataSlug: landoNativeAppSlug({
      slug: appSlug,
      identity: input.identity,
      dataSlug: normalizeAppSlug(dataName, appRoot),
    }),
    landofile,
    provenance,
    context: materialized.context,
    landofilePath,
    appSlug,
    defaultDomain,
    deferredSites,
    pluginRegistry,
    fileSystem,
    appRoot,
    appName,
    appDefaults,
    host,
    placement,
    metadata: encodedMetadata,
    registeredServiceTypeIds: manifests.flatMap((manifest) =>
      (manifest.contributes?.serviceTypes ?? []).map(contributionId),
    ),
    ...(unavailableSites.length === 0 ? {} : { unavailableSites }),
    ...(mode === undefined ? {} : { mode }),
    includeHostProxy,
  });
  const dormant =
    candidates === undefined
      ? undefined
      : dormantEventNames(
          candidates,
          compileEffectiveTooling({
            landofile: resolvedSeeds.document,
            services: toolingServices(resolvedSeeds.document, resolvedSeeds.services),
          }),
        );
  const seeds = dormant === undefined ? resolvedSeeds : withoutDormantEvents(resolvedSeeds, dormant);
  const { available, blocked, dependentSkips } = pendingAfterSeeds(seeds, landofilePath);
  const scoped = yield* materializeWholeDocument({
    landofile: seeds.document,
    landofilePath,
    pendingSites: available,
    context: serviceScopeContext({
      ...materialized,
      landofile: seeds.document,
      services: seeds.serviceCredsScope,
    }),
  }).pipe(
    Effect.map(Result.succeed),
    Effect.catchTag("ConfigExpressionError", (error) =>
      mode === "diagnostic" ? Effect.succeed(Result.fail(error)) : Effect.fail(error),
    ),
  );
  if (Result.isFailure(scoped))
    return {
      _tag: "ExpressionAborted" as const,
      error: scoped.failure,
      issues: seeds.issues,
      dependentSkips,
      unavailableInputs: seeds.unavailableInputs,
    };
  landofile = yield* resolveForkSecretInputs(scoped.success.document, { appRoot, file: landofilePath });
  const { pendingSites } = scoped.success;
  const blockedPaths = blocked.map((site) => site.path);
  const excludedPrimaryTargets = yield* ExcludedGlobalPrimaryTargets;
  const primaryElection = electPrimaryService({
    services: Object.keys(landofile.services ?? {}),
    explicit:
      landofile.primary !== undefined && excludedPrimaryTargets.includes(landofile.primary)
        ? undefined
        : landofile.primary,
    uncertainPaths: [
      ...pendingSites.map(({ path }) => path),
      ...blockedPaths,
      ...unavailableSites.map(({ path }) => path),
    ],
  });
  const primaryIssues =
    primaryElection.status === "invalid" ? [attributePlannerIssue(provenance, primaryElection.issue)] : [];
  const validated = validateResolvedLandofile({
    landofile,
    provenance,
    landofilePath,
    blocked: blockedPaths,
    loadBlocked,
    appSlug,
    nativeSlug,
  });
  const { routes, issues: routeIsolationIssues } = isolateWorktreeRoutes(
    validated.routes,
    isolation,
    defaultDomain,
  );
  // A generated HTTPS route makes an owned Apache-style launcher demand its own
  // certificate. Decide once here so endpoint projection, assembly, cache
  // identity, and tooling all read the same effective `certs` value.
  const effectiveSeeds = {
    ...seeds,
    services: applyRouteDemandedCertificates({
      services: seeds.services,
      routes,
      routerEnabled: routerEnabledFrom(globalConfig?.router, landofile.router),
    }),
  };
  const projection = yield* projectEndpoints({
    dataName,
    provenance,
    appSlug,
    services: effectiveSeeds.services,
    primaryService: primaryElection.primary,
    unavailable: seeds.unavailable,
    landofile,
    manifests,
    pluginRegistry,
    appName,
    appRoot,
    provider,
    host,
    env: materialized.context.env,
    gpgForward: resolveGpgAgentIntent({ landofile, globalConfig }).forward,
    includeHostProxy,
    routes,
  });
  const issues = [
    ...seeds.issues,
    ...primaryIssues,
    ...validated.issues,
    ...[...isolationIssues, ...routeIsolationIssues].map((issue) => attributePlannerIssue(provenance, issue)),
    ...projection.issues,
  ];
  const resolution = {
    ...effectiveSeeds,
    primaryElection,
    endpointProjection: projection,
    compiled: ServiceScopedLandofile.make({
      stage: "service-scoped",
      document: landofile,
      pendingSites: [
        ...pendingSites,
        ...blocked,
        ...(heldSites ?? []).filter((site) => dormant === undefined || !isEventSite(site, dormant)),
      ],
      context: materialized.context,
      provenance,
    }),
    provenance,
    document: landofile,
    pendingSites,
    context: materialized.context,
    landofile,
    blocked: blocked.length === 0 ? loadBlocked : [...(loadBlocked ?? []), ...blockedPaths],
    appSlug,
    defaultDomain,
    appRoot,
    appName,
    landofilePath,
    dataName,
    host,
    encodedMetadata,
    globalConfig,
    appDefaults,
    provider,
    hostProvider,
    placement,
    manifests,
    routes,
    isolation,
    includeHostProxy,
    workspace: input.workspace,
    canonicalFile: input.file,
    toolingResolution: resolveEffectiveTooling({
      landofile,
      provenance,
      primary: primaryElection.primary,
      services: toolingServices(landofile, effectiveSeeds.services),
    }),
  };
  const { unavailableInputs } = seeds;
  if (issues.length > 0)
    return { _tag: "Invalid" as const, issues, resolution, dependentSkips, unavailableInputs };
  return { _tag: "Resolved" as const, resolution, dependentSkips, unavailableInputs };
});

const toolingServices = (
  landofile: LandofileShape,
  seeds: readonly ResolvedServiceSeed[],
): readonly ToolingServiceContribution[] => {
  const byName = new Map(seeds.map((entry) => [entry.name, entry]));
  return Object.entries(landofile.services ?? {}).flatMap(([name, service]): ToolingServiceContribution[] => {
    const seed = byName.get(service.from ?? name);
    if (seed === undefined) return [];
    const serviceTypeId = seed.serviceType.id;
    if (service.from === undefined) return [{ name, serviceTypeId, ...seed.resolution }];
    const { launchers } = seed.resolution;
    // A worker can use the source's launchers but does not duplicate its implicit tasks or DB client.
    return [{ name, serviceTypeId, ...(launchers === undefined ? {} : { launchers }) }];
  });
};

export const resolveLandofileForLint = <E>(input: KnownEventSetInput<ProviderPlacement | undefined, E>) =>
  resolveLandofile(input, "diagnostic");

export const resolveLandofileForPlanning = <P extends ProviderPlacement | undefined, E>(
  input: KnownEventSetInput<P, E>,
) =>
  resolveLandofile(input).pipe(
    Effect.flatMap((result) =>
      result._tag === "ExpressionAborted" ? Effect.fail(result.error) : Effect.succeed(result),
    ),
  );

type ResolutionWith<P extends ProviderPlacement | undefined> = Extract<
  Effect.Success<ReturnType<typeof resolveLandofileForPlanning<P, never>>>,
  { readonly _tag: "Resolved" }
>["resolution"];

/** A resolution whose provider capabilities may be unknown, as lint resolves without a declaration. */
export type ResolvedLandofile = ResolutionWith<ProviderPlacement | undefined>;
/** A resolution planned against its provider's capabilities. */
export type PlacedLandofile = ResolutionWith<ProviderPlacement>;

const effectiveSitesOf = (
  { landofile, toolingResolution: { tasks, beforeDefaults } }: ResolvedLandofile,
  sites: InvocationProgram,
) =>
  effectiveInvocationSites({
    landofile,
    taskNames: Object.keys(tasks),
    tasksBeforeDefaults: beforeDefaults,
    sites,
  });

const staticContextOf = (resolution: ResolvedLandofile) =>
  serviceScopeContext({ ...resolution, services: resolution.serviceCredsScope });

/** Invocation-time expression sites of the effective tooling and events, compiled once per resolution. */
export const invocationSitesOf = Effect.fnUntraced(function* (resolution: ResolvedLandofile) {
  const { landofile, routes } = resolution;
  const sites = yield* compileInvocationSites(
    resolution.pendingSites,
    staticContextOf(resolution),
    landofile,
  );
  return effectiveSitesOf(
    resolution,
    withRouteCaptures(
      sites,
      (service) =>
        routes
          .get(service)
          ?.map(({ hostname, scheme, pathPrefix }) => [hostname, scheme ?? null, pathPrefix ?? null]) ?? null,
    ),
  );
});

/** Where the effective tooling and events hold a value from the user's environment, for text only. */
export const environmentSitesOf = (resolution: ResolvedLandofile) =>
  effectiveSitesOf(resolution, compileShownSites(resolution.provenance, staticContextOf(resolution)));

const knownEventSetFrom = Effect.fnUntraced(function* (
  resolution: PlacedLandofile,
  invocationSites: Effect.Success<ReturnType<typeof invocationSitesOf>>,
) {
  const services = yield* Effect.forEach(resolution.services, (seed) =>
    requireServiceProjection(resolution.endpointProjection.services, seed.name, resolution.appRoot).pipe(
      Effect.map((projection) => ({ ...seed, ...projection })),
    ),
  );
  const {
    tasks: effectiveTooling,
    provenance: toolingProvenance,
    internalNames,
    connectionClients,
  } = resolution.toolingResolution;
  const knownEventNames = validEventNames(effectiveTooling, internalNames);
  return {
    ...resolution,
    services,
    effectiveTooling,
    connectionClients,
    toolingProvenance,
    internalNames,
    invocationSites,
    environmentSites: environmentSitesOf(resolution),
    knownEventNames,
  };
});

/** The known event set of a planning resolution, failing on any issue it or `resolutionIssues` carries. */
const knownEventSetChecked = Effect.fnUntraced(function* (
  resolution: PlacedLandofile,
  resolutionIssues: readonly PlannerIssue[],
) {
  for (const [name, service] of Object.entries(resolution.landofile.services ?? {})) {
    for (const role of ["healthcheck", "readiness"] as const) {
      const probe = service[role];
      if (probe === undefined || probe === false) continue;
      const invalid = authoredProbeTargetError(probe, ServiceName.make(name), role);
      if (invalid !== undefined) return yield* Effect.fail(invalid);
    }
  }
  const invocationSites = yield* invocationSitesOf(resolution);
  const issues = [
    ...resolutionIssues,
    ...toolingAndEventIssues(resolution),
    ...planningHostShellIssues(resolution, invocationSites),
    ...eventHostChoiceIssues(resolution, invocationSites),
  ];
  const { capabilityRefusals } = resolution;
  // Alone, a refusal keeps its type so a caller can retry with live capabilities; beside other
  // issues it is one more issue, so every problem is reported at once.
  const [refusal] = capabilityRefusals;
  if (issues.length === 0 && refusal !== undefined) return yield* Effect.fail(refusal.error);
  if (issues.length > 0)
    return yield* Effect.fail(
      landofileValidationError(
        resolution.landofilePath,
        [...capabilityRefusals.map(({ issue }) => issue), ...issues],
        { appRoot: resolution.appRoot },
      ),
    );
  return yield* knownEventSetFrom(resolution, invocationSites);
});

export const knownEventSetOf = Effect.fn("AppPlanner.discover")(function* (resolution: PlacedLandofile) {
  return yield* knownEventSetChecked(resolution, []);
});

export const resolveKnownEventSet = Effect.fn("AppPlanner.discover")(function* <E>(
  input: KnownEventSetInput<ProviderPlacement, E>,
) {
  const result = yield* resolveLandofileForPlanning(input);
  return yield* knownEventSetChecked(result.resolution, result._tag === "Invalid" ? result.issues : []);
});

export type KnownEventSetResolution = Effect.Success<ReturnType<typeof knownEventSetOf>>;
