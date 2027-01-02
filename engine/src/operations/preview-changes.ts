import { legacyContainerReceipts } from "@lando/container-runtime/data-root-adoption";
import { adoptionReceiptsFromSummary } from "@lando/container-runtime/native-ownership";
import type { PreviewAppOptions } from "@lando/sdk/app";
import type {
  AppPlan,
  AppPlanBase,
  AppliedAppPlan,
  PreviewAppResult,
  PreviewNote,
  PreviewedService,
  ServiceName,
  ServicePlan,
} from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  RouterService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceChangePreview,
} from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { LIFECYCLE_COMMAND_EVENTS } from "../commands/event-command-policy.ts";
import { resolveRouterConfigForApp, routerEnabled } from "../config/router-config.ts";
import {
  type DesiredAppTarget,
  type ResolvedAppTarget,
  planLoadedApp,
  plannedAppTarget,
  reloadAppliedTargetAsDesired,
  resolveDesiredAppTargetReadOnly,
  withTargetPlan,
} from "../landofile/app-resolution.ts";
import { activationWaves } from "../lifecycle/activation-waves.ts";
import {
  lowerRouteUrls,
  prepareRouteUrlBindings,
  routeUrlRouterError,
} from "../lifecycle/route-url-bindings.ts";
import { projectServiceCertificates } from "../lifecycle/service-certificates.ts";
import { judgeVolumeOwners } from "../lifecycle/volume-location.ts";
import { assertParkedServicesSupported } from "../planner/resource-capabilities.ts";
import { routeUrlConsumers } from "../planner/route-url-validation.ts";
import { ProjectApprovalPrompt } from "../project-approval/authorize.ts";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import { ensureAppPlacementState, requireOwningEngine } from "../providers/app-placement.ts";
import { observeRuntime } from "../providers/runtime-observation.ts";
import { dispatchesArtifactBuild } from "../services/build-artifact-runner.ts";
import { artifactBuildTargets } from "../services/build-artifact-sharing.ts";
import {
  type SecretNeed,
  describeSecrets,
  environmentStoreReferences,
  readsOnlyHost,
} from "../services/needed-secrets.ts";
import type { ImageLookupProvider } from "../services/source-artifact.ts";
import { resolvePendingAcceleratedStart } from "./accelerated-start-journal.ts";
import { recordedStartCommand } from "./accelerated-start-record.ts";
import { refuseTakenAppId, withIdCollisionAdvice } from "./app-id-collision.ts";
import { observePlanRoutes } from "./connection-collector.ts";
import { reconcileDesiredDataIdentity } from "./data-identity-reconcile.ts";
import { withContracts } from "./data-version-types.ts";
import { STEP_CAN_WRITE_IT, hasActiveStep, stepsCanPrepareBuild } from "./event-step-availability.ts";
import { validateDesiredFileSyncEngine } from "./file-sync-acquire.ts";
import { fileSyncPriorIsCompatibleWithDesired, preflightSelectedStartFileSync } from "./file-sync-plan.ts";
import { requireSelectableRouter } from "./global-consumer-admission.ts";
import { mountedStoreNames } from "./mounted-stores.ts";
import { ownedContainers } from "./owned-containers.ts";
import { parkedServiceNames, selectParkedStartPlan } from "./parked-start.ts";
import { requirePendingStartScope } from "./pending-start-scope.ts";
import { findBuildInputIssues, requireBuildInputs } from "./preflight-build-inputs.ts";
import { uncheckedDataVersions } from "./preview-data-versions.ts";
import { containerNeed, hasBuildSecrets, usesSecrets } from "./secret-check.ts";
import { preflightSelectedRelaunch } from "./selected-relaunch.ts";
import { selectedAppliedRecord } from "./selected-relaunch-record.ts";
import { refuseRetainedRouteConsumers, retainedRouteReferences } from "./selected-route-url-bindings.ts";
import { judgeServiceChanges, projectServiceImages, readImageContracts } from "./service-change-judgment.ts";
import { selectRebuildPlan, selectRestartPlan } from "./service-selection.ts";
import { removedServiceContainers } from "./start-convergence.ts";
import { prepareStartOverlays, projectStartOverlays } from "./start-overlays.ts";
import { answeringSidecarVolume } from "./start-ssh-agent.ts";
import { refuseUnfinishedRename, validateSelectedRename } from "./superseded-realizations.ts";

/**
 * What a preview may use of a provider. Each member only reads, and none prepares the runtime, so a
 * call that could write, pull, build, or start something does not compile.
 */
type PreviewProvider = ImageLookupProvider &
  Pick<
    RuntimeProviderShape,
    | "engineIdentity"
    | "readEngineIdentity"
    | "isAvailable"
    | "getStatus"
    | "list"
    | "listVolumes"
    | "inspect"
    | "locateVolume"
    | "previewApply"
  >;

const NOTHING_OBSERVED: Pick<PreviewProvider, "list" | "listVolumes"> = {
  list: () => Effect.succeed([]),
  listVolumes: () => Effect.succeed([]),
};

type Previews = Readonly<Record<string, ServiceChangePreview>>;

/** The preview never applies, so it plans with what Lando knows about the runtime without starting it. */
const PLANNING = { capabilities: "available", purpose: "create", readOnly: true } as const;

const selectPlan = (plan: AppPlan, { operation, services, park }: PreviewAppOptions) => {
  if (operation === "restart") return selectRestartPlan(plan, services);
  return operation === "start" && park === true
    ? selectParkedStartPlan(plan, services)
    : selectRebuildPlan(plan, services);
};

const previewedService = (
  service: ServiceName,
  preview: ServiceChangePreview | undefined,
  rotated: boolean,
): PreviewedService => {
  if (preview === undefined) return { service, action: "unknown" };
  const { change, idle, idleUnless, changedSettings } = preview;
  if (rotated && change.action !== "create") return { service, action: "replace", reason: "file-sync" };
  if (idleUnless !== undefined) return { service, action: "undecided", otherwise: "idle", open: idleUnless };
  switch (change.action) {
    case "keep":
    case "start":
    case "create":
      return { service, action: idle === true ? "idle" : change.action };
    case "replace":
      return idle === true
        ? { service, action: "idle" }
        : {
            service,
            action: "replace",
            reason: change.reason,
            ...(changedSettings === undefined ? {} : { changedSettings }),
          };
    case "undecided":
      return {
        service,
        action: "undecided",
        otherwise: idle === true ? "idle" : change.otherwise,
        open: change.open,
      };
    default:
      return change satisfies never;
  }
};

/** A whole-app operation retires every container when the app's accelerated file sync changed. */
const rotatesFileSync = (plan: AppPlanBase, applied: AppPlanBase | undefined): boolean => {
  const [prior] = applied?.fileSync ?? [];
  return (
    applied !== undefined &&
    prior !== undefined &&
    !(
      plan.fileSync[0]?.engineId === prior.engineId &&
      fileSyncPriorIsCompatibleWithDesired(
        plan,
        applied.fileSync.map(({ session }) => session),
      )
    )
  );
};

/** The containers a whole-app operation removes. Without a running runtime, only the record names them. */
const removedContainers = Effect.fnUntraced(function* (
  plan: AppPlan,
  provider: PreviewProvider | undefined,
  {
    applied,
    superseded,
  }: { readonly applied: AppPlanBase | undefined; readonly superseded: readonly AppPlanBase[] },
) {
  if (provider === undefined)
    return [
      ...Object.keys(applied?.services ?? {})
        .filter((service) => !Object.hasOwn(plan.services, service))
        .map((service) => ({ service, observed: false })),
      ...superseded.flatMap((old) =>
        Object.keys(old.services).map((service) => ({ service, earlierApp: old.name, observed: false })),
      ),
    ];
  const registry = yield* RuntimeProviderRegistry;
  const observations = yield* provider.list({ app: plan.id, includeUnplanned: true });
  const current = yield* removedServiceContainers(
    plan,
    observations,
    (registry.resourceOwnership?.(plan.provider, plan.root) ?? Effect.succeed(undefined)).pipe(
      Effect.flatMap((summary) => adoptionReceiptsFromSummary(summary, provider)),
      // The operation adopts containers from before Lando recorded data roots before it removes any.
      Effect.map((receipts) =>
        receipts.length > 0 ? receipts : legacyContainerReceipts(plan, applied, observations),
      ),
    ),
  );
  const earlier = yield* Effect.forEach(superseded, (old) =>
    Effect.map(provider.list({ app: old.id, includeUnplanned: true }), (observed) =>
      ownedContainers(old, observed).map(({ service }) => ({
        service: String(service),
        earlierApp: old.name,
        observed: true,
      })),
    ),
  );
  return [...current.map(({ service }) => ({ service: String(service), observed: true })), ...earlier.flat()];
});

const mountedDataVolumes = (plans: readonly AppPlanBase[]): ReadonlySet<string> =>
  new Set(
    plans.flatMap(({ services, stores }) => {
      const mounted = mountedStoreNames(services);
      return stores.flatMap(({ kind, name }) => (kind === "data" && mounted.has(name) ? [name] : []));
    }),
  );

/** A missing file is not certain to stay missing: something the operation runs first can write it. */
const unwrittenFileNote = (
  plan: AppPlan,
  { operation }: PreviewAppOptions,
  waves: number,
  secrets: PreviewAppResult["secrets"],
): ReadonlyArray<PreviewNote> => {
  const files = secrets.flatMap(({ name, source, status }) =>
    source === "host-file" && status === "missing" ? [name] : [],
  );
  const canWrite =
    (operation === "start" && waves > 1) ||
    (["pre-init", "post-init", `pre-${operation}`] as const).some((event) => hasActiveStep(plan, event));
  return files.length === 0 || !canWrite
    ? []
    : [
        {
          code: "secret-file-can-appear",
          message: `An event step or an earlier service's build can still write ${files.join(", ")}, so the command may not fail.`,
        },
      ];
};

const eventNote = (
  plan: AppPlan,
  { operation }: PreviewAppOptions,
  scoped: boolean,
): ReadonlyArray<PreviewNote> => {
  const started = LIFECYCLE_COMMAND_EVENTS.get(`app:${operation}`)?.(scoped);
  const events = [...(started?.always ?? []), ...(started?.whileStarted ?? [])].filter((event) =>
    hasActiveStep(plan, event),
  );
  return events.length === 0
    ? []
    : [
        {
          code: "events-not-run",
          message: `The app runs steps for ${events.join(", ")}. The preview does not run them, and they can change what happens.`,
        },
      ];
};

const secretNeeds = (
  request: { readonly afterStop: boolean; readonly everything: boolean; readonly rebuild: boolean },
  services: ReadonlyArray<ServicePlan>,
  previews: Previews | undefined,
  images: { readonly settled: ReadonlySet<ServiceName>; readonly builds: ReadonlyArray<ServicePlan> },
) => {
  const certain: SecretNeed[] = [];
  const possible: SecretNeed[] = [];
  const building = new Set(images.builds.map(({ name }) => name));
  for (const service of services) {
    const preview = previews?.[service.name];
    const open =
      preview === undefined || preview.change.action === "undecided" || preview.idleUnless !== undefined;
    if (request.everything) certain.push({ service, environment: true, files: true });
    else {
      if (preview !== undefined) certain.push(containerNeed(service, preview, request.afterStop));
      if (open) possible.push({ service, environment: true, files: true });
    }
    if (!hasBuildSecrets(service)) continue;
    if (request.rebuild || building.has(service.name)) certain.push({ service, build: true });
    else if (!images.settled.has(service.name)) possible.push({ service, build: true });
  }
  return { certain, possible };
};

/** Only a router answering on its recorded ports fixes the URLs of the next start. */
const previewRouteUrls = Effect.fnUntraced(function* (
  target: DesiredAppTarget,
  selected: AppPlan,
  applied: AppPlanBase | undefined,
  request: {
    readonly operation: PreviewAppOptions["operation"];
    readonly scoped: boolean;
    readonly canPreview: boolean;
  },
) {
  const { operation, scoped, canPreview } = request;
  const retained = scoped ? retainedRouteReferences(applied, selected) : [];
  if (retained.length === 0 && (!canPreview || routeUrlConsumers(selected).length === 0)) return selected;
  const record = scoped ? selectedAppliedRecord(target.plan, selected, applied) : selected;
  if (!routerEnabled(record) || record.routes.length === 0) {
    yield* refuseRetainedRouteConsumers({ retained, runtimePlan: selected, proof: undefined, operation });
    return selected;
  }
  const config = yield* resolveRouterConfigForApp(target.landofile?.document.router);
  const evidence = yield* observePlanRoutes(record, config);
  if (evidence?.previewPortsStable !== true || evidence.observation.status === "unknown") return selected;

  // Use the ports from that observation even when a new hostname isn't published yet.
  const prepared = yield* Effect.result(
    prepareRouteUrlBindings({
      plan: selected,
      routes: record.routes,
      observedAuthorities: evidence.configuredAuthorities,
      appliedPlan: scoped ? applied : undefined,
      retainedTargets: new Set(retained.map(({ service }) => service)),
    }),
  );
  if (Result.isFailure(prepared)) return selected;
  const proof = prepared.success;
  yield* refuseRetainedRouteConsumers({ retained, runtimePlan: selected, proof, operation });
  return yield* Effect.fromResult(lowerRouteUrls(selected, proof));
});

/** One preview of an admitted plan: what is read from the runtime, and what the plan alone tells. */
const previewTarget = Effect.fnUntraced(function* (options: PreviewAppOptions, target: DesiredAppTarget) {
  const { operation } = options;
  const { plan } = target;
  const scoped = (options.services ?? []).length > 0;
  const selected = yield* selectPlan(plan, options);
  const buildIssues = yield* findBuildInputIssues(selected, target);
  if (!stepsCanPrepareBuild(plan, operation)) yield* requireBuildInputs(buildIssues, target);
  // Everything up to the certificates refuses as the real operation does, before it changes anything.
  const waves = yield* activationWaves(selected);
  yield* requireSelectableRouter(plan);
  const routeError = routeUrlRouterError(plan, yield* RouterService);
  if (routeError !== undefined) return yield* routeError;
  const registry = yield* RuntimeProviderRegistry;
  const nameRecord = yield* registry.readAppliedPlanStrict(plan);
  const placement = yield* ensureAppPlacementState(target.app, plan.provider);
  const { superseded } = placement;
  yield* validateSelectedRename(target, superseded, scoped);
  const pending = superseded.length === 0 ? yield* resolvePendingAcceleratedStart(target.app, plan) : null;
  if (pending !== null) yield* requirePendingStartScope(pending, selected, scoped);
  const provider: PreviewProvider | undefined = yield* registry
    .select(plan)
    .pipe(Effect.catchTag("ProviderUnavailableError", () => Effect.succeed(undefined)));
  const runtime = provider === undefined ? "unavailable" : (yield* observeRuntime(provider)).kind;
  const live = runtime === "running" ? provider : undefined;
  if (provider !== undefined) {
    yield* assertParkedServicesSupported(
      plan.provider,
      provider.capabilities,
      parkedServiceNames(selected).map(String),
    );
    yield* requireOwningEngine(provider, target.app.kind, [placement.plan, ...superseded]);
  }
  yield* refuseUnfinishedRename(target.app, superseded);
  let applied: AppliedAppPlan | undefined = placement.plan;
  const recorded = applied === undefined ? [] : [applied];
  if (scoped && operation === "start") yield* preflightSelectedStartFileSync(selected, applied);
  yield* validateDesiredFileSyncEngine(operation === "start" ? selected : plan);
  const overlays =
    provider === undefined
      ? undefined
      : yield* prepareStartOverlays(withTargetPlan(target, selected), provider);
  // Without a running runtime, only Lando's record can show that another app has the name.
  if (applied === undefined) yield* refuseTakenAppId(target, live ?? NOTHING_OBSERVED, nameRecord);
  const volumes =
    live === undefined
      ? undefined
      : yield* judgeVolumeOwners(
          [plan, ...superseded, ...(operation === "start" ? [] : recorded)],
          live,
          applied !== undefined && applied.identity?.dataRoot === undefined,
        ).pipe(withIdCollisionAdvice(target, live));
  if (scoped && operation !== "start")
    applied = yield* preflightSelectedRelaunch(target, selected, { operation, provider: live });
  const appliedPlans = [...(applied === undefined ? [] : [applied]), ...superseded];
  const certificates = yield* projectServiceCertificates(selected);

  const services = Object.values(selected.services);
  const rebuild = operation === "rebuild";
  const afterStop = operation !== "start";
  const reconcile = rebuild || options.reconcile === true;
  const rotated = !scoped && rotatesFileSync(plan, placement.plan);
  const stores = yield* environmentStoreReferences;
  const secretUsers = services.filter(usesSecrets);
  if (secretUsers.length > 0) yield* recheckProjectExposure(plan);
  const session = yield* (yield* EnvironmentValueResolver).openSession();

  let previews: Previews | undefined;
  let images: Effect.Success<ReturnType<typeof projectServiceImages>> = {
    plan: certificates.plan,
    settled: new Set<ServiceName>(),
    builds: [],
  };
  if (live !== undefined && overlays !== undefined) {
    const projected = yield* projectStartOverlays(certificates.plan, target.app, overlays, live, {
      sshVolume: yield* answeringSidecarVolume(selected, overlays.sshIntent),
    });
    images = rebuild
      ? { ...images, plan: projected.plan }
      : yield* projectServiceImages({ provider: live, app: plan }, projected.plan, services);
    previews = yield* judgeServiceChanges(live, {
      images: {
        ...images,
        plan: yield* previewRouteUrls(target, images.plan, applied, {
          operation,
          scoped,
          canPreview: live.previewApply !== undefined,
        }),
      },
      names: services.map(({ name }) => name),
      reconcile,
      afterStop,
      open: projected.open,
      secretFiles: {
        session,
        readable: ({ secretFiles = [] }) =>
          readsOnlyHost(
            secretFiles.map(({ source }) => source),
            stores.readable,
          ),
      },
    });
  }
  const imageBuilds = rebuild
    ? Object.values(artifactBuildTargets(selected.services, plan.services)).filter(dispatchesArtifactBuild)
    : images.builds;
  // A start builds from the image the runtime has. Only a rebuild looks for a newer one first.
  const builds = new Set(images.builds.map(({ name }) => name));
  const versions =
    provider?.capabilities.artifactPull === false
      ? []
      : yield* uncheckedDataVersions({
          plan: withContracts(
            images.plan,
            live === undefined
              ? new Map()
              : yield* readImageContracts(
                  live,
                  services.filter(({ name }) => !images.settled.has(name)),
                ),
          ),
          planned: selected.services,
          applied: appliedPlans,
          located: volumes?.located ?? new Map(),
          pulling: new Set(
            services.flatMap(({ name, pullPolicy }) =>
              pullPolicy === "never" || images.settled.has(name) || builds.has(name) ? [] : [name],
            ),
          ),
        });

  const remaining = scoped ? [{ ...plan, services: { ...applied?.services, ...selected.services } }] : [plan];
  const stillMounted = new Set(remaining.flatMap(({ services: kept }) => [...mountedStoreNames(kept)]));
  const removed = scoped ? [] : yield* removedContainers(plan, live, { applied: placement.plan, superseded });
  const reported = services.map((service) =>
    previewedService(service.name, previews?.[service.name], rotated),
  );
  const secrets =
    secretUsers.length === 0
      ? []
      : yield* describeSecrets(
          session,
          plan,
          secretNeeds(
            { afterStop, everything: reconcile || rotated || superseded.length > 0, rebuild },
            services,
            previews,
            images,
          ),
          stores,
        );
  const notes: PreviewNote[] = [
    ...(live === undefined
      ? [
          {
            code: "runtime-not-observed" as const,
            message:
              "The container runtime is not running, and the preview does not start it. Lando did not read any container or image.",
          },
        ]
      : previews === undefined
        ? [
            {
              code: "provider-cannot-preview" as const,
              message: `The ${plan.provider} provider cannot tell what a command would do to its containers.`,
            },
          ]
        : []),
    ...(pending === null
      ? []
      : [
          {
            code: "unfinished-start" as const,
            message: `Lando first finishes an earlier \`${recordedStartCommand(pending.record)}\`, which can change its services too.`,
          },
        ]),
    ...(versions.length === 0
      ? []
      : [
          {
            code: "data-version-unchecked" as const,
            message: `The preview does not read the stored data of ${versions.join(", ")}, and it downloads no image. The command can do both. If the data is then from another version than the image, Lando moves it to the image's version, or refuses if it cannot.`,
          },
        ]),
    ...(volumes === undefined || volumes.unjudged.length === 0
      ? []
      : [
          {
            code: "volume-owner-unchecked" as const,
            message: `The preview cannot tell which app owns the data in ${volumes.unjudged.join(", ")}. The command checks, and refuses if it is not this one.`,
          },
        ]),
    ...(certificates.due.length === 0
      ? []
      : [
          {
            code: "certificate-renewal" as const,
            message: `Lando issues a new certificate for ${certificates.due.join(", ")}.`,
          },
        ]),
    ...eventNote(plan, options, scoped),
    ...unwrittenFileNote(plan, options, waves.length, secrets),
    ...buildIssues.map(({ message }) => ({
      code: "build-input-can-appear" as const,
      message: `${message} ${STEP_CAN_WRITE_IT}`,
    })),
  ];
  return {
    dryRun: true,
    app: plan.name,
    operation,
    runtime,
    services: reported,
    imageBuilds: imageBuilds.map(({ name }) => String(name)),
    removed,
    volumesLeftUnused: [...mountedDataVolumes(appliedPlans)].filter((name) => !stillMounted.has(name)).sort(),
    secrets,
    notes,
  } satisfies PreviewAppResult;
});

/**
 * What a start, restart, or rebuild would change, by the decisions the real operation makes. It reads
 * the plan, Lando's records, and the containers of a runtime that already runs. It writes, starts,
 * pulls, builds, issues, and asks nothing, and no secret store but the host's environment is read.
 */
export const previewAppChanges = Effect.fn("AppOperation.previewChanges")(
  function* (options: PreviewAppOptions, resolved?: ResolvedAppTarget) {
    const target =
      resolved === undefined
        ? yield* resolveDesiredAppTargetReadOnly(PLANNING.purpose)
        : resolved.phase === "applied"
          ? yield* reloadAppliedTargetAsDesired(resolved, PLANNING)
          : resolved.landofile === undefined
            ? resolved
            : // An app handle plans for containers that exist, which asks for no approval.
              {
                ...resolved,
                ...plannedAppTarget(
                  yield* planLoadedApp(resolved.landofile, PLANNING),
                  resolved.landofile,
                  PLANNING,
                ),
              };
    return yield* previewTarget(options, yield* reconcileDesiredDataIdentity(target, PLANNING));
  },
  Effect.scoped,
  Effect.provideService(ProjectApprovalPrompt, { allowed: false, dryRun: "preview" }),
);
