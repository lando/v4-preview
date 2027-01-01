import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { migrateAppliedPlan } from "@lando/container-runtime/applied-state";
import { withAppStorageActivation } from "@lando/container-runtime/provider-assembly";
import { folderAppName, landofileNameSource } from "@lando/landofile/app-name";
import type { DesiredAppTarget, UserAppResolution } from "@lando/landofile/app-resolution";
import { OperationDiscovery, discoveryCwd, withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { provenanceOf } from "@lando/landofile/provenance";
import { projectSelectedLandofileRootName } from "@lando/landofile/service";
import type { ScratchAcquireError } from "@lando/sdk/app";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AppPlacementError,
  type LandofileVersionConstraintError,
  ScratchAppError,
  type ScratchAppNotFoundError,
  ScratchSourceUnresolvedError,
} from "@lando/sdk/errors";
import {
  PostAppStartEvent,
  PostScratchAcquireEvent,
  PostScratchMaterializeEvent,
  PostScratchStartEvent,
  PostStartEvent,
  PreAppStartEvent,
  PreScratchAcquireEvent,
  PreScratchMaterializeEvent,
  PreScratchStartEvent,
  PreStartEvent,
} from "@lando/sdk/events";
import type { ExecutionPolicy } from "@lando/sdk/execution";
import {
  AbsolutePath,
  type AppPlan,
  type AppPlanBase,
  AppPlanBase as AppPlanSchema,
  type LandofileShape,
  type LoadScopedLandofile,
  type MountPlan,
  type NetworkingPlan,
  type ProviderCapabilities,
  isLandoScratchSlug,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  FileSystem,
  GlobalAppService,
  InteractionService,
  PathsService,
  ProcessRunner,
  type ProviderPlacement,
  RouterService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  type ScratchAcquireInput,
  ScratchAppService,
  type ScratchDestroyOptions,
  type ScratchHandle,
  type ScratchInfo,
  type ScratchLifetimeStatus,
  type ScratchMountPoint,
  type ScratchNetworkMembership,
  type ScratchServiceEndpoints,
  type ScratchSource,
  type ScratchSummary,
  StateStore,
} from "@lando/sdk/services";
import { Context, DateTime, Effect, Layer, Option, Predicate, Schema, type Scope } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { isAdmissionError } from "../execution/admission.ts";
import { globalCreateProviderId } from "../global-app/placement.ts";
import { loadScratchLandofileFile, makeEngineUserAppResolution } from "../landofile/app-resolution.ts";
import { routeOwnerFromPlan } from "../lifecycle/route-owner.ts";
import { routeUrlRouterError } from "../lifecycle/route-url-bindings.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { routeAddress } from "../operations/connection-url.ts";
import { runAppEvent } from "../operations/events.ts";
import {
  type GlobalConsumerAdmissionServices,
  requireSelectableRouter,
} from "../operations/global-consumer-admission.ts";
import { makeSecretCheck } from "../operations/secret-check.ts";
import { publishStartWarnings } from "../operations/start-warnings.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { validateAppPlan } from "../planner/plan-decode.ts";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";
import {
  type RootPin,
  pinProjectApprovalRoot,
  verifyNativeProjectRootPin,
} from "../project-approval/authorize.ts";
import { requireScratchStartApproval } from "../project-approval/plan-exposure.ts";
import {
  CurrentScratchApproval,
  type PinnedRoot,
  type ScratchApproval,
  TrustScratch,
} from "../project-approval/scratch-approval.ts";
import { rememberExplicitScratchCwd } from "../project-approval/scratch-infrastructure.ts";
import { RoutedProjectApprovals, makeHostApprovalStore } from "../project-approval/store.ts";
import { ensureAppPlacementState, requireOwningEngine } from "../providers/app-placement.ts";
import { hostProviderId } from "../providers/host-provider.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { InlineScratchInvocation } from "../services/event-command-executor.ts";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";
import { prepareDebuggerOverlay, projectDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { withScratchAcquisition } from "./acquisition.ts";
import { excludeFromTimeMachine } from "./backup-exclusion.ts";
import {
  type ScratchConfigWorkspace,
  admitScratchConfigSource,
  admitScratchConfigWorkspace,
  summarizeScratchConfigSource,
} from "./config-source.ts";
import { makeScratchReaper } from "./destroy.ts";
import { materializeScratchConfig, materializeScratchFork } from "./fork-copy.ts";
import { reportForkInputError } from "./fork-inputs.ts";
import { admitScratchForkPolicy } from "./fork-policy.ts";
import { pinScratchForkRoot } from "./fork-source.ts";
import { makeScratchGc } from "./gc.ts";
import { ownerPidIsDead } from "./gc-candidates.ts";
import { applyScratchHostnames } from "./hostnames.ts";
import {
  SCRATCH_EXTENSION_KEY,
  decodeScratchExtension,
  isUnsafeScratchId,
  projectIdentity,
  scratchNamedLandofile,
  scratchPathsFor,
  stampScratchExtension,
} from "./identity.ts";
import { type ScratchIsolation, resolveScratchIsolation } from "./isolation-options.ts";
import {
  assertScratchForkLandofile,
  compileScratchConfig,
  compileScratchForkRoot,
  decodeScratchConfig,
  decodeScratchLandofile,
  selectScratchForkSource,
} from "./landofile.ts";
import { makeScratchLifecycleLock } from "./lifecycle-lock.ts";
import {
  addScratchCwdMount,
  assertScratchConfigBindSource,
  assertScratchConfigMounts,
  isolateScratchMounts,
  placeScratchConfigWorkspace,
  rebindScratchAppMounts,
} from "./mount-isolation.ts";
import { openScratchPlan } from "./plan.ts";
import { resolveScratchReference, sanitizeScratchBase, scratchAppNotFoundError } from "./reference.ts";
import { ScratchRegistry, type ScratchRegistryEntry, makeScratchRegistry } from "./registry.ts";
import { scratchRetainedError } from "./retained-resources.ts";
import { applyScratchStartup } from "./startup.ts";

export { scratchProjectRoot } from "./identity.ts";

export interface ScratchInitAppInput {
  /** The invocation's working directory; a relative local recipe ref resolves against it. */
  readonly cwd: string;
  readonly destination: string;
  readonly recipe: string;
  readonly name: string;
  /** Holds `destination`, which is how init recognizes the scratch id in `name` as its owner's. */
  readonly userDataRoot: string;
  readonly answers?: Readonly<Record<string, string>>;
  readonly yes?: boolean;
  readonly nonInteractive?: boolean;
  readonly recipeTsConsent?: ScratchAcquireInput["recipeTsConsent"];
  /**
   * The acquiring fiber's interaction service. Consent for a local recipe.ts is asked through it,
   * never through a service the port captured earlier, so a non-interactive caller stays silent.
   */
  readonly interaction?: Context.Service.Shape<typeof InteractionService>;
}

export interface ScratchInitAppPortShape {
  /** Rejects with a ScratchAppError when it already explains the failure, e.g. a refused recipe.ts. */
  readonly initApp: (input: ScratchInitAppInput) => Promise<unknown>;
}

export class ScratchInitAppPort extends Context.Service<ScratchInitAppPort, ScratchInitAppPortShape>()(
  "@lando/engine/ScratchInitAppPort",
) {}

const RECIPE_PROMPT_ERROR_TAGS = new Set([
  "RecipeMissingAnswerError",
  "RecipePromptValidationError",
  "InteractionRequiredError",
  "PromptValidationError",
]);

export { ScratchAppService } from "@lando/sdk/services";

const retainedScratchIds = new Set<string>();

const scratchRemediationFor = (operation: string): string => {
  switch (operation) {
    case "plan":
    case "planCache":
      return "Correct the scratch source Landofile, then retry `lando apps:scratch:start`.";
    case "materialize":
      return "Fix recipe answers and the source Landofile, then retry scratch acquisition.";
    case "start":
    case "acquire":
      return "Run `lando doctor`, fix the reported provider or plan failure, then retry scratch start.";
    case "ensureRoot":
    case "paths":
      return "Fix permissions on the Lando scratch directory under the user data root, then retry.";
    case "gc":
      return "Fix permissions under the scratch directory, then retry `lando apps:scratch:gc`.";
    case "run":
      return "Pass a valid scratch id and tool command after `--`, e.g. `lando run -- composer install`.";
    case "destroy":
    case "cleanup":
      return "Repair the failed provider or filesystem operation, then run the same command again.";
    default:
      return `Resolve the scratch "${operation}" failure, then retry the scratch command.`;
  }
};

const scratchAppError = (
  operation: string,
  message: string,
  cause: unknown,
  remediation?: string,
): ScratchAppError =>
  new ScratchAppError({
    message,
    operation,
    cause,
    remediation: remediation ?? causeRemediation(cause) ?? scratchRemediationFor(operation),
  });

export const decodeScratchPlan = (raw: unknown): AppPlanBase => {
  if (
    Predicate.isObject(raw) &&
    Predicate.isObject(raw.services) &&
    Object.values(raw.services).some(
      (service) => Predicate.isObject(service) && ("appMount" in service || "storage" in service),
    )
  ) {
    const migrated = migrateAppliedPlan(raw, 1);
    if (migrated === null)
      throw scratchAppError(
        "planCache",
        "Unable to migrate the saved scratch plan's mount layout.",
        undefined,
        "Recover the saved scratch plan, then run the same command again.",
      );
    return migrated;
  }
  return Schema.decodeUnknownSync(AppPlanSchema)(raw);
};

const scratchSourceLabel = (input: ScratchAcquireInput): string => {
  if (input.source === undefined) return "unresolved";
  if (input.source.kind === "fork") return "fork";
  return `recipe:${input.source.ref}`;
};

const scratchSourceRemediation = (input: ScratchAcquireInput): string =>
  input.source?.kind === "recipe"
    ? "Verify the recipe reference and try again, e.g. `lando apps:scratch:start --from empty`."
    : "Scratch source resolution is not available in this build yet, so no scratch app was created.";

const scratchSourceUnresolvedError = (input: ScratchAcquireInput): ScratchSourceUnresolvedError =>
  new ScratchSourceUnresolvedError({
    message: `Unable to resolve scratch source ${scratchSourceLabel(input)}.`,
    source: scratchSourceLabel(input),
    attempts: [],
    remediation: scratchSourceRemediation(input),
  });

const causeRecord = (cause: unknown): Record<string, unknown> | undefined =>
  typeof cause === "object" && cause !== null ? (cause as Record<string, unknown>) : undefined;

const causeTag = (cause: unknown): string | undefined => {
  const record = causeRecord(cause);
  return record !== undefined && "_tag" in record ? String(record._tag) : undefined;
};

const promptInitError = (input: ScratchAcquireInput, cause: unknown): ScratchAppError => {
  const record = causeRecord(cause);
  const promptName = typeof record?.promptName === "string" ? record.promptName : undefined;
  const causeMessage = typeof record?.message === "string" ? record.message : "Recipe prompt failed.";
  const promptLabel = promptName === undefined ? "recipe prompt" : `recipe prompt "${promptName}"`;
  const remediation =
    promptName === undefined
      ? "Provide required recipe prompt values with --answer key=value or --option key=value."
      : `Provide it with --answer ${promptName}=<value> or --option ${promptName}=<value>.`;
  return scratchAppError(
    "materialize",
    `Unable to answer ${promptLabel} for scratch source ${scratchSourceLabel(input)}: ${causeMessage}`,
    cause,
    remediation,
  );
};

const mapInitError = (
  input: ScratchAcquireInput,
  cause: unknown,
): ScratchSourceUnresolvedError | ScratchAppError => {
  if (cause instanceof ScratchAppError) return cause;
  const tag = causeTag(cause);
  if (tag === "RecipeManifestNotFoundError") return scratchSourceUnresolvedError(input);
  if (tag !== undefined && RECIPE_PROMPT_ERROR_TAGS.has(tag)) {
    return promptInitError(input, cause);
  }
  return scratchAppError("materialize", "Unable to render the recipe into the scratch app root.", cause);
};

const applyShareGlobalStorage = <P extends AppPlanBase>(plan: P): P => {
  const built = landoNetworkingPlan({
    slug: plan.slug,
    identity: plan.identity,
    serviceNames: Object.keys(plan.services),
    sharedCrossAppNetwork: true,
  });
  const sharedNetworkMembership = plan.networking?.sharedNetworkMembership ?? built.sharedNetworkMembership;
  const networking: NetworkingPlan = {
    ...plan.networking,
    perAppBridge: plan.networking?.perAppBridge ?? built.perAppBridge,
    ...(sharedNetworkMembership === undefined ? {} : { sharedNetworkMembership }),
  };
  return {
    ...plan,
    networking,
    extensions: {
      ...plan.extensions,
      [SCRATCH_EXTENSION_KEY]: { ...decodeScratchExtension(plan), shareGlobalStorage: true },
    },
  };
};

type ScratchStartRequest = ScratchAcquireInput & {
  readonly isolation: ScratchIsolation;
  readonly cwdMountPin?: RootPin;
};

const applyScratchStartFlags = Effect.fnUntraced(function* <P extends AppPlan>(
  plan: P,
  input: ScratchStartRequest,
  capabilities: ProviderCapabilities,
  hostCwd: string,
  landofile: LoadScopedLandofile,
  /** The project itself, which a full fork copies to another root. */
  sourceRoot: string = landofile.context.appRoot,
): Effect.fn.Return<P, ScratchAppError, EventService> {
  // The planner resolved mount sources against the canonical project root; compare against the same path.
  const { appRoot: projectRoot } = yield* resolveAppIdentity(landofile.context.appRoot).pipe(
    mapFailures((cause) => scratchAppError("plan", cause.message, cause, cause.remediation)),
  );
  const { appRoot: canonicalSource } = yield* resolveAppIdentity(sourceRoot).pipe(
    mapFailures((cause) => scratchAppError("plan", cause.message, cause, cause.remediation)),
  );
  const { mode, cwdTarget } = input.isolation;
  let next =
    mode === "cwd"
      ? rebindScratchAppMounts(plan, hostCwd, projectRoot)
      : yield* isolateScratchMounts(plan, input.source.kind === "fork" && mode === "baked", projectRoot).pipe(
          mapFailures((cause) =>
            cause instanceof ScratchAppError
              ? cause
              : scratchAppError("acquire", "Unable to publish scratch mount isolation warnings.", cause),
          ),
        );
  if (cwdTarget !== undefined) {
    const mounted = addScratchCwdMount(next, cwdTarget, hostCwd);
    if (mounted === undefined) {
      return yield* Effect.fail(
        scratchAppError(
          "start",
          "Unable to mount the current working directory: the scratch app has no default service.",
          undefined,
          "Mark one service as primary in the recipe or Landofile, or omit --mount-cwd.",
        ),
      );
    }
    next = mounted;
  }
  if (input.shareGlobalStorage === true) {
    if (!capabilities.sharedCrossAppNetwork) {
      return yield* Effect.fail(
        scratchAppError(
          "start",
          "The active provider does not support shared cross-app networking, so --share-global-storage cannot be honored.",
          undefined,
          "Switch to a provider that supports shared cross-app networking, or omit --share-global-storage.",
        ),
      );
    }
    next = applyShareGlobalStorage(next);
  }
  const final = yield* finalizeScratchPlan(
    next,
    projectRoot,
    projectIdentity(landofile, canonicalSource),
    input,
  );
  if (cwdTarget !== undefined) {
    if (input.cwdMountPin === undefined)
      return yield* scratchAppError(
        "start",
        "Unable to verify the original working directory for the scratch mount.",
        undefined,
        "Run the scratch command again from the directory you want to mount.",
      );
    yield* rememberExplicitScratchCwd(final, cwdTarget, hostCwd, input.cwdMountPin).pipe(
      mapFailures((cause) => scratchAppError("start", cause.message, cause, cause.remediation)),
    );
  }
  yield* requireScratchStartApproval(final).pipe(
    mapFailures((cause) => scratchAppError("start", cause.message, cause, cause.remediation)),
  );
  return final;
});

const finalizeScratchPlan = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  projectRoot: AbsolutePath,
  identity: string,
  input: Pick<ScratchAcquireInput, "hostnames" | "noHostnameSuffix">,
) {
  const routed = yield* applyScratchHostnames(plan, input);
  const final = stampScratchExtension(routed, { id: plan.id, projectRoot, projectIdentity: identity });
  yield* validateAppPlan(final.root, final).pipe(
    mapFailures((cause) => scratchAppError("plan", cause.message, cause)),
  );
  return final;
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const makeRegistryEntry = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly source: ScratchSource;
  readonly isolate: ScratchRegistryEntry["isolate"];
  readonly detached: boolean;
  readonly rootPath: string;
  readonly status: ScratchRegistryEntry["status"];
  readonly createdAt?: string;
  readonly shareGlobalStorage?: boolean;
}): Effect.fn.Return<ScratchRegistryEntry> {
  const timestamp = yield* nowIso;
  return {
    id: input.id,
    source: input.source,
    isolate: input.isolate,
    detached: input.detached,
    shareGlobalStorage: input.shareGlobalStorage ?? false,
    ...(input.detached ? {} : { ownerPid: process.pid }),
    rootPath: input.rootPath,
    layout: "managed",
    status: input.status,
    createdAt: input.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
});

const lifetimeStatus = (entry: ScratchRegistryEntry): ScratchLifetimeStatus => {
  if (entry.detached) return "detached";
  return ownerPidIsDead(entry) ? "orphan" : "attached";
};

const summaryFromEntry = (entry: ScratchRegistryEntry): ScratchSummary => ({
  id: entry.id,
  app: { kind: "scratch", id: entry.id, root: AbsolutePath.make(entry.rootPath) },
  source: entry.source,
  mode: entry.isolate,
  created: entry.createdAt,
  status: lifetimeStatus(entry),
});

// An inline file is a read-only bind of a private copy: no host source, no content.
const mountPointKind = (mount: MountPlan): Pick<ScratchMountPoint, "kind"> & { readonly source?: string } => {
  switch (mount.type) {
    case "bind":
      return { kind: mount.role === "app" ? "app" : "bind", source: mount.source };
    case "volume":
      return { kind: "volume", source: mount.store };
    case "tmpfs":
      return { kind: "tmpfs" };
    case "inline":
      return { kind: "bind" };
    default:
      return mount satisfies never;
  }
};

const planMountPoints = (plan: AppPlanBase): ReadonlyArray<ScratchMountPoint> => {
  const points: ScratchMountPoint[] = [];
  for (const [name, service] of Object.entries(plan.services)) {
    if (service === undefined) continue;
    for (const mount of service.mounts) {
      points.push({
        service: name,
        target: String(mount.target),
        readOnly: mount.readOnly,
        ...mountPointKind(mount),
      });
    }
  }
  return points;
};

const planNetworkMembership = (plan: AppPlanBase): ScratchNetworkMembership => ({
  ...(plan.networking?.perAppBridge?.name === undefined
    ? {}
    : { perAppBridge: plan.networking.perAppBridge.name }),
  ...(plan.networking?.sharedNetworkMembership?.name === undefined
    ? {}
    : { sharedNetwork: plan.networking.sharedNetworkMembership.name }),
});

const planServiceEndpoints = (plan: AppPlanBase): ReadonlyArray<ScratchServiceEndpoints> =>
  Object.entries(plan.services)
    .filter(([, service]) => service !== undefined)
    .map(([name, service]) => ({
      service: name,
      endpoints: (service?.endpoints ?? []).map((endpoint) => ({
        protocol: endpoint.protocol,
        ...(endpoint.protocol === "unix" ? {} : { port: endpoint.port }),
        ...(endpoint.name === undefined ? {} : { name: endpoint.name }),
      })),
    }));

const scratchPlanDetail = (
  plan: AppPlanBase | undefined,
): Pick<ScratchInfo, "mounts" | "network" | "endpoints"> =>
  plan === undefined
    ? { mounts: [], network: {}, endpoints: [] }
    : {
        mounts: planMountPoints(plan),
        network: planNetworkMembership(plan),
        endpoints: planServiceEndpoints(plan),
      };

/** The source owner admits the input before acquisition, then materializes it under the lifecycle lock. */
interface PreparedScratchInput {
  readonly name: string;
  readonly summary: Extract<ScratchSource, { readonly kind: "config" }>;
  readonly prepare: (instance: { readonly id: string; readonly root: AbsolutePath }) => Effect.Effect<
    {
      readonly landofile: LoadScopedLandofile;
      /** Check the desired and runtime plans. This must not prompt or grant new permissions. */
      readonly admitPlan: (plan: AppPlan) => Effect.Effect<void, ScratchAppError>;
      readonly workspace?: AdmittedWorkspace;
    },
    ScratchAppError | LandofileVersionConstraintError
  >;
}

type AdmittedWorkspace = Effect.Success<ReturnType<typeof admitScratchConfigWorkspace>>;

/** Internal acquisition. No caller plan, implicit cwd mount or detached lifetime. */
interface ConfigScratchInput {
  readonly name: string;
  readonly config: unknown;
  readonly sourceRoot: string;
  readonly workspace?: string;
  readonly shareGlobalStorage?: boolean;
}

type ConfigScratchAuthority = Pick<
  ExecutionPolicy,
  "sourceRoots" | "mountRoots" | "allowAbsoluteMounts" | "allowSharedGlobalStorage"
> & { readonly workspace?: ScratchConfigWorkspace };

interface RetainedScratch {
  readonly handle: ScratchHandle;
  readonly target: DesiredAppTarget & { readonly landofile: LoadScopedLandofile };
}

const makeScratchRuntime = Effect.fnUntraced(function* (
  resolution: Pick<UserAppResolution, "loadScratchLandofileFile"> & {
    readonly inputs: Effect.Effect<LandofileRuntimeInputs>;
  },
) {
  const fileSystem = yield* FileSystem;
  const configuredPaths = yield* PathsService;
  const stateStore = yield* StateStore;
  const events = yield* EventService;
  const environmentResolver = yield* EnvironmentValueResolver;
  const planner = yield* AppPlanner;
  const providerRegistry = yield* RuntimeProviderRegistry;
  const scratchRegistry = yield* ScratchRegistry;
  const dataMover = yield* DataMover;
  const processRunner = Option.getOrUndefined(yield* Effect.serviceOption(ProcessRunner));
  const buildOrchestrator = yield* Effect.serviceOption(BuildOrchestrator);
  const pluginGraph = Option.getOrUndefined(yield* Effect.serviceOption(PluginContributionGraph));
  const initAppPort = yield* ScratchInitAppPort;
  const reapScratch = yield* makeScratchReaper;
  const router = yield* RouterService;
  const withLifecycleLock = yield* makeScratchLifecycleLock;
  const startupOwnership = {
    registry: scratchRegistry,
    fileSystem,
    events,
    reap: reapScratch,
    retainedIds: retainedScratchIds,
    withLock: withLifecycleLock,
  };
  const globalApp = yield* Effect.serviceOption(GlobalAppService);
  const context = yield* Effect.context<never>();
  const admissionContext = Context.makeUnsafe<GlobalConsumerAdmissionServices>(context.mapUnsafe);
  const preflightGlobalPlacement: Effect.Effect<void, AppPlacementError | ScratchAppError> =
    globalApp._tag === "None"
      ? Effect.void
      : globalCreateProviderId().pipe(
          Effect.provideService(GlobalAppService, globalApp.value),
          Effect.provideService(RuntimeProviderRegistry, providerRegistry),
          Effect.provide(context),
          Effect.asVoid,
          mapFailures((cause) =>
            cause instanceof AppPlacementError
              ? cause
              : scratchAppError("start", "Unable to resolve global app placement.", cause),
          ),
        );
  // Starting a scratch app activates it: select its provider once, plan against that provider's
  // capabilities, and apply start flags with the same ones.
  const placeScratch = Effect.fnUntraced(
    function* (landofile: LoadScopedLandofile) {
      const provider = landofile.document.provider ?? (yield* hostProviderId.pipe(Effect.provide(context)));
      const selected = yield* providerRegistry.select(provider);
      return { provider, capabilities: selected.capabilities } satisfies ProviderPlacement;
    },
    mapFailures((cause) =>
      scratchAppError("acquire", "Unable to resolve provider capabilities for the scratch app.", cause),
    ),
  );
  const planScratch = Effect.fnUntraced(function* (id: string, landofile: LoadScopedLandofile, cwd: string) {
    const fork = yield* CurrentScratchApproval;
    const named = scratchNamedLandofile(landofile, id);
    const placement = yield* placeScratch(named);
    const plan = yield* withDiscoveryCwd(
      cwd,
      planner
        .plan(named, { kind: "scratch", purpose: "create", capabilities: { placed: placement } })
        .pipe(Effect.provideService(RuntimeProviderRegistry, providerRegistry)),
    ).pipe(
      mapFailures((cause) =>
        cause instanceof ScratchAppError
          ? cause
          : scratchAppError("start", `Unable to plan scratch app ${id}.`, reportForkInputError(fork, cause)),
      ),
    );
    return { plan, placement };
  });
  const root = Effect.succeed(AbsolutePath.make(configuredPaths.scratchDir));

  const ensureRoot = root.pipe(
    Effect.flatMap((path) =>
      fileSystem.mkdir(path).pipe(
        Effect.as(path),
        mapFailures((cause) =>
          scratchAppError("ensureRoot", `Unable to create the scratch app directory at ${path}.`, cause),
        ),
      ),
    ),
  );

  const synthesizeId = (base: string) =>
    Effect.sync(() => {
      const suffix = sha256Hex(`${base}:${process.pid}:${randomBytes(8).toString("hex")}`).slice(0, 6);
      return `scratch-${sanitizeScratchBase(base)}-${suffix}`;
    });

  const paths = (id: string) =>
    isUnsafeScratchId(id) || !isLandoScratchSlug(id)
      ? Effect.fail(
          scratchAppError("paths", `Refusing to resolve scratch paths for unsafe id "${id}".`, undefined),
        )
      : root.pipe(
          Effect.map((base) => ({
            base,
            ...scratchPathsFor(base, id),
          })),
        );

  const materializeDir = (path: AbsolutePath) =>
    fileSystem
      .mkdir(path)
      .pipe(
        mapFailures((cause) =>
          scratchAppError("materialize", `Unable to create the scratch app directory at ${path}.`, cause),
        ),
      );

  /** Containers bind this root and their users can differ from the host user, so its mode is exact. */
  const shareAppRoot = (path: string) =>
    process.platform === "win32"
      ? Effect.void
      : Effect.tryPromise({
          try: () => chmod(path, 0o755),
          catch: (cause) =>
            scratchAppError("materialize", `Unable to share the scratch app directory at ${path}.`, cause),
        });

  const writeCachedPlan = (planCache: AbsolutePath, plan: AppPlan) =>
    openScratchPlan(planCache).pipe(
      Effect.provideService(StateStore, stateStore),
      Effect.flatMap((bucket) => bucket.set(plan)),
      mapFailures((cause) =>
        scratchAppError("planCache", `Unable to write scratch plan cache at ${planCache}.`, cause),
      ),
    );

  const readCachedPlan = (planCache: AbsolutePath): Effect.Effect<AppPlan | undefined, ScratchAppError> =>
    openScratchPlan(planCache).pipe(
      Effect.provideService(StateStore, stateStore),
      Effect.flatMap((bucket) => bucket.get),
      Effect.map((plan) => plan ?? undefined),
      mapFailures((cause) =>
        scratchAppError("planCache", `Unable to read scratch plan cache at ${planCache}.`, cause),
      ),
    );

  const readCachedPlanForCleanup = (planCache: AbsolutePath) =>
    readCachedPlan(planCache).pipe(
      Effect.catch((failure) =>
        publishCommandWarnings(
          [
            {
              code: "LANDO_SCRATCH_PLAN_CACHE_UNREADABLE",
              message: failure.message,
              remediation: failure.remediation,
            },
          ],
          { events },
        ).pipe(Effect.as(undefined)),
      ),
    );

  const startScratchPlan = Effect.fn("ScratchAppService.startScratchPlan")(function* (
    request: {
      readonly id: string;
      readonly plan: AppPlan;
      readonly planCache: AbsolutePath;
      readonly landofile: LoadScopedLandofile;
      readonly admitPlan?: (plan: AppPlan) => Effect.Effect<void, ScratchAppError>;
      readonly admitWorkspacePlan?: (plan: AppPlan) => Effect.Effect<void, ScratchAppError>;
    },
    recordPlan: (plan: AppPlan) => void,
    hooks: { readonly preStart: PreStartEvent; readonly inline: boolean },
  ) {
    const { id: scratchId, plan: markedPlan, planCache, admitPlan } = request;
    const landofileRouter = request.landofile.document.router;
    // A routed scratch start without a selectable router refuses before placement, builds, or certificates.
    yield* requireSelectableRouter(markedPlan).pipe(
      Effect.provideService(RouterService, router),
      mapFailures((cause) => scratchAppError("start", cause.message, cause)),
    );
    const routeError = routeUrlRouterError(markedPlan, router);
    if (routeError !== undefined) return yield* routeError;
    yield* publishStartWarnings(markedPlan).pipe(
      Effect.provideService(EventService, events),
      Effect.provideService(FileSystem, fileSystem),
      mapFailures((cause) =>
        scratchAppError("start", `Unable to report start warnings for scratch app ${scratchId}.`, cause),
      ),
    );
    const preparedOverlays = yield* prepareDebuggerOverlay(markedPlan);
    const placement = yield* ensureAppPlacementState(
      { kind: "scratch", id: scratchId, root: markedPlan.root },
      markedPlan.provider,
    ).pipe(
      Effect.provideService(RuntimeProviderRegistry, providerRegistry),
      mapFailures((cause) =>
        cause instanceof AppPlacementError
          ? cause
          : scratchAppError("start", `Unable to place scratch app ${scratchId}.`, cause),
      ),
    );
    if (
      (markedPlan.routes.length > 0 && routerEnabled(markedPlan)) ||
      (markedPlan.requires?.globalServices.length ?? 0) > 0
    )
      yield* preflightGlobalPlacement;
    const provider = yield* providerRegistry.select(markedPlan).pipe(
      Effect.tap((selected) =>
        requireOwningEngine(selected, "scratch", [placement.plan], "before-preparation"),
      ),
      Effect.flatMap(prepareProvider),
      Effect.tap((prepared) => requireOwningEngine(prepared, "scratch", [placement.plan])),
      mapFailures((cause) =>
        cause instanceof AppPlacementError
          ? cause
          : scratchAppError("start", `Unable to select a provider for scratch app ${scratchId}.`, cause),
      ),
    );
    const start = Effect.scopedWith(
      Effect.fnUntraced(function* (scope) {
        yield* writeCachedPlan(planCache, markedPlan);
        // A pre-start step can build or run a one-off. The plan locates durable ownership for compensation.
        recordPlan(markedPlan);
        if (request.admitWorkspacePlan !== undefined) yield* request.admitWorkspacePlan(markedPlan);
        yield* runScratchStartStep(markedPlan, hooks.preStart, hooks.inline);
        const { plan: certifiedPlan, certificates } = yield* prepareServiceCertificates(markedPlan).pipe(
          Effect.provide(context),
          mapFailures((cause) =>
            scratchAppError(
              "start",
              `Unable to prepare certificates for scratch app ${scratchId}: ${cause.message}`,
              cause,
            ),
          ),
        );
        const secrets = makeSecretCheck({ provider, app: certifiedPlan, scope });
        yield* secrets
          .changed({ plan: projectDebuggerOverlay(certifiedPlan, preparedOverlays), afterStop: false })
          .pipe(
            Effect.provideService(EnvironmentValueResolver, environmentResolver),
            Effect.provideService(StateStore, stateStore),
            Effect.provideService(PathsService, configuredPaths),
            mapFailures((cause) =>
              isAdmissionError(cause)
                ? cause
                : scratchAppError("start", `Unable to start scratch app ${scratchId}.`, cause),
            ),
          );
        const builtPlan = yield* Option.match(buildOrchestrator, {
          onNone: () => Effect.succeed(certifiedPlan),
          onSome: (orchestrator) =>
            withBuildProvider(orchestrator.build(certifiedPlan), provider).pipe(
              Effect.map((built) => built.plan),
              mapFailures((cause) =>
                isAdmissionError(cause)
                  ? cause
                  : scratchAppError("start", `Unable to build scratch app ${scratchId}.`, cause),
              ),
            ),
        });
        if (admitPlan !== undefined) yield* admitPlan(builtPlan);
        const environment = secrets.session();
        return yield* applyScratchStartup(
          {
            id: scratchId,
            plan: builtPlan,
            certificates,
            preparedOverlays,
            ...(environment === undefined ? {} : { environment }),
            ...(admitPlan === undefined ? {} : { admitRuntimePlan: admitPlan }),
            ...(request.admitWorkspacePlan === undefined
              ? {}
              : { admitWorkspacePlan: request.admitWorkspacePlan }),
            ...(landofileRouter === undefined ? {} : { landofileRouter }),
            ...(placement.plan === undefined ? {} : { volumeBaseline: placement.plan }),
          },
          {
            provider,
            environmentResolver,
            stateStore,
            router,
          },
        ).pipe(Effect.provide(admissionContext), Effect.provideService(RouterService, router));
      }),
    );
    const credentialChanges =
      placement.plan !== undefined
        ? yield* start
        : yield* withAppStorageActivation(provider, markedPlan, Effect.result(start)).pipe(
            mapFailures((cause) =>
              scratchAppError("start", `Unable to verify storage for scratch app ${scratchId}.`, cause),
            ),
            Effect.flatMap(Effect.fromResult),
          );
    return {
      id: scratchId,
      app: { kind: "scratch", id: scratchId, root: markedPlan.root },
      ...(credentialChanges === undefined ? {} : { credentialChanges }),
    } satisfies ScratchHandle;
  });

  const publishAcquisitionEvent = (event: Parameters<typeof events.publish>[0]) =>
    events
      .publish(event)
      .pipe(
        mapFailures((cause) =>
          scratchAppError("acquire", "Unable to publish a scratch lifecycle event.", cause),
        ),
      );

  const runScratchStartStep = (plan: AppPlan, event: PreStartEvent | PostStartEvent, inline: boolean) => {
    const run = runAppEvent(plan, event._tag, event);
    return (inline ? run.pipe(Effect.provideService(InlineScratchInvocation, plan)) : run).pipe(
      mapFailures((cause) =>
        isAdmissionError(cause) ? cause : scratchAppError("start", cause.message, cause, cause.remediation),
      ),
    );
  };

  const acquireRegistered = <E, R>(
    request: Parameters<typeof withScratchAcquisition>[0],
    prepare: Effect.Effect<Parameters<typeof startScratchPlan>[0], E, R>,
  ) =>
    withScratchAcquisition(request, startupOwnership, (recordPlan) =>
      Effect.gen(function* () {
        const { entry } = request;
        const payload = {
          scope: "scratch" as const,
          app: { kind: "scratch" as const, id: entry.id, root: AbsolutePath.make(entry.rootPath) },
          reason: "acquire" as const,
          source: entry.source,
          isolate: entry.isolate,
          detached: entry.detached,
          ...(entry.shareGlobalStorage === undefined ? {} : { shareGlobalStorage: entry.shareGlobalStorage }),
          retainedArtifacts: { volumes: false, snapshots: "none" as const },
        };
        yield* publishAcquisitionEvent(
          PreScratchAcquireEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }),
        );
        yield* publishAcquisitionEvent(
          PreScratchMaterializeEvent.make({ ...payload, timestamp: DateTime.nowUnsafe() }),
        );
        yield* materializeDir(request.instanceRoot);
        yield* Effect.sync(() => excludeFromTimeMachine(request.instanceRoot));
        yield* materializeDir(AbsolutePath.make(request.entry.rootPath));
        yield* shareAppRoot(request.entry.rootPath);
        const startup = yield* prepare;
        const planned = { ...payload, app: { ...payload.app, root: startup.plan.root }, plan: startup.plan };
        yield* publishAcquisitionEvent(
          PostScratchMaterializeEvent.make({ ...planned, timestamp: DateTime.nowUnsafe() }),
        );
        yield* publishAcquisitionEvent(
          PreScratchStartEvent.make({ ...planned, timestamp: DateTime.nowUnsafe() }),
        );
        const appStart = { appRef: planned.app, providerId: startup.plan.provider };
        const start = { scope: "app" as const, app: planned.app, plan: startup.plan };
        yield* publishAcquisitionEvent(
          PreAppStartEvent.make({ ...appStart, eventName: "pre-app-start", timestamp: DateTime.nowUnsafe() }),
        );
        const preStart = PreStartEvent.make({
          ...start,
          triggeredBy: "scratch:acquire",
          timestamp: DateTime.nowUnsafe(),
        });
        yield* publishAcquisitionEvent(preStart);
        const inline = entry.source.kind === "config";
        const handle = yield* startScratchPlan(startup, recordPlan, { preStart, inline });
        yield* publishAcquisitionEvent(
          PostAppStartEvent.make({
            ...appStart,
            eventName: "post-app-start",
            timestamp: DateTime.nowUnsafe(),
          }),
        );
        const postStart = PostStartEvent.make({ ...start, timestamp: DateTime.nowUnsafe() });
        yield* publishAcquisitionEvent(postStart);
        yield* runScratchStartStep(startup.plan, postStart, inline);
        yield* publishAcquisitionEvent(
          PostScratchStartEvent.make({ ...planned, timestamp: DateTime.nowUnsafe() }),
        );
        yield* scratchRegistry.upsert("mark-running", {
          ...request.entry,
          rootPath: String(startup.plan.root),
          updatedAt: yield* nowIso,
        });
        yield* publishAcquisitionEvent(
          PostScratchAcquireEvent.make({ ...planned, timestamp: DateTime.nowUnsafe() }),
        );
        return { handle, plan: startup.plan, landofile: startup.landofile };
      }),
    );

  const acquirePrepared = Effect.fn("ScratchApp.acquirePrepared")(function* (
    input: PreparedScratchInput,
  ): Effect.fn.Return<RetainedScratch, ScratchAcquireError, Scope.Scope> {
    const id = yield* synthesizeId(input.name);
    const { instanceRoot, root, planCache } = yield* paths(id);
    const entry = yield* makeRegistryEntry({
      id,
      source: input.summary,
      isolate: "full",
      detached: false,
      rootPath: root,
      status: "acquiring",
    });
    const { handle, plan, landofile } = yield* acquireRegistered(
      { entry, instanceRoot, keepOnFailure: false },
      Effect.gen(function* () {
        const { appRoot } = yield* resolveAppIdentity(root).pipe(
          mapFailures((cause) => scratchAppError("materialize", cause.message, cause)),
        );
        const prepared = yield* input.prepare({ id, root: appRoot });
        if (
          prepared.landofile.context.appRoot !== appRoot ||
          provenanceOf(prepared.landofile)?.appRoot !== appRoot
        )
          return yield* scratchAppError(
            "materialize",
            "The prepared Landofile must be compiled at the managed scratch root.",
            undefined,
          );
        const { plan } = yield* planScratch(id, prepared.landofile, appRoot);
        if (plan.root !== appRoot || plan.id !== id)
          return yield* scratchAppError(
            "plan",
            "The prepared plan belongs to another scratch instance.",
            undefined,
          );
        const workspace = prepared.workspace;
        const pinnedManaged = workspace === undefined ? undefined : yield* pinScratchForkRoot(appRoot);
        const placement =
          workspace === undefined ? undefined : yield* placeScratchConfigWorkspace(plan, workspace.root);
        const final = yield* finalizeScratchPlan(
          placement?.plan ?? plan,
          appRoot,
          projectIdentity(prepared.landofile, appRoot),
          {},
        ).pipe(Effect.provide(context));
        const admitWorkspacePlan =
          workspace === undefined || placement === undefined || pinnedManaged === undefined
            ? undefined
            : (candidate: AppPlan) =>
                placement
                  .admit(candidate)
                  .pipe(
                    Effect.andThen(pinnedManaged.verify),
                    Effect.andThen(prepared.admitPlan(candidate)),
                    Effect.andThen(workspace.verify),
                  );
        const admitPlan = admitWorkspacePlan ?? prepared.admitPlan;
        yield* admitPlan(final);
        yield* requireScratchStartApproval(final).pipe(
          mapFailures((cause) => scratchAppError("start", cause.message, cause, cause.remediation)),
          Effect.provide(context),
        );
        return {
          id,
          plan: final,
          planCache,
          landofile: prepared.landofile,
          admitPlan,
          ...(admitWorkspacePlan === undefined ? {} : { admitWorkspacePlan }),
        };
      }),
    );
    return {
      handle,
      target: { app: handle.app, root: plan.root, plan, landofile, source: { kind: "inline" as const } },
    };
  });

  const acquireConfig = Effect.fn("ScratchApp.acquireConfig")(function* (
    request: ConfigScratchInput,
    authority: ConfigScratchAuthority,
  ): Effect.fn.Return<RetainedScratch, ScratchAcquireError, Scope.Scope> {
    // Snapshot grants before any suspension. Source admission is never a mount grant.
    const sourceRoots = [...authority.sourceRoots];
    const mounts = {
      allowAbsoluteMounts: authority.allowAbsoluteMounts,
      mountRoots: [...authority.mountRoots],
    };
    const allowSharedGlobalStorage = authority.allowSharedGlobalStorage;
    const workspaceGrant = authority.workspace;
    const { name, sourceRoot, config: authored, shareGlobalStorage, workspace: requestedWorkspace } = request;
    if (shareGlobalStorage === true)
      return yield* scratchAppError(
        "acquire",
        "Shared global storage is not supported by config acquisition.",
        undefined,
      );
    const config = yield* decodeScratchConfig(authored);
    const admittedSource = yield* admitScratchConfigSource(sourceRoot, sourceRoots);
    const summary = summarizeScratchConfigSource(admittedSource, config.wire);
    const workspace =
      requestedWorkspace === undefined
        ? undefined
        : yield* admitScratchConfigWorkspace(requestedWorkspace, workspaceGrant, mounts.allowAbsoluteMounts);
    if (workspace !== undefined) yield* assertScratchConfigBindSource(workspace.root, mounts.mountRoots);
    const policy = workspace === undefined ? yield* admitScratchForkPolicy(admittedSource.root) : undefined;
    const provided = yield* resolution.inputs;
    const inputs = { ...provided, stateStore };
    yield* admittedSource.verify;
    return yield* acquirePrepared({
      name,
      summary,
      prepare: ({ root, id }) =>
        (policy === undefined
          ? compileScratchConfig(config.native, root, inputs)
          : materializeScratchConfig(
              { admittedSource, config: config.native, destination: root, policy, excludes: [], inputs },
              { mover: dataMover, runner: processRunner, events },
            )
        ).pipe(
          Effect.tap(assertScratchForkLandofile),
          // An unnamed config has no folder of its own to be named after, only the scratch id.
          Effect.map((landofile) =>
            landofileNameSource(landofile).kind === "folder"
              ? scratchNamedLandofile(landofile, id)
              : landofile,
          ),
          Effect.map((landofile) => ({
            landofile,
            ...(workspace === undefined ? {} : { workspace }),
            admitPlan: Effect.fnUntraced(function* (plan: AppPlan) {
              if (plan.root !== root || plan.id !== id)
                return yield* scratchAppError(
                  "acquire",
                  "The config plan belongs to another scratch instance.",
                  undefined,
                );
              if (plan.stores.some((store) => store.scope === "global") && !allowSharedGlobalStorage)
                return yield* scratchAppError(
                  "acquire",
                  "Shared global storage is not authorized for config acquisition.",
                  undefined,
                );
              yield* assertScratchConfigMounts(root, mounts, Object.values(plan.services));
            }),
          })),
        ),
    });
  });

  const pinScratchRoot = (path: string) =>
    Effect.tryPromise({
      try: async () => {
        const pin = await pinProjectApprovalRoot(path);
        return { directory: path, root: (await verifyNativeProjectRootPin(pin, path)).root, pin };
      },
      catch: (cause) =>
        scratchAppError(
          "materialize",
          `Unable to verify the directory ${path} for the scratch app.`,
          cause,
          "Check that the directory is readable, then retry.",
        ),
    });

  const acquireFork = Effect.fn("ScratchAppService.acquireFork")(function* (
    input: ScratchStartRequest,
    hostCwd: string,
    source: Extract<ScratchAcquireInput["source"], { readonly kind: "fork" }>,
  ) {
    const isolate = input.isolation.mode;
    const provided = yield* resolution.inputs;
    const inputs = {
      ...provided,
      stateStore,
    };
    const selected = yield* selectScratchForkSource(
      { source, cwd: hostCwd, graph: pluginGraph },
      { inputs, noLocalOverrides: input.noLocalOverrides, full: isolate === "full" },
    ).pipe(
      Effect.provideService(FileSystem, fileSystem),
      Effect.provideService(PathsService, configuredPaths),
    );
    const fork = {
      source: yield* pinScratchRoot(selected.selection.appRoot),
      full: isolate === "full",
      trusted: yield* TrustScratch,
      answered: new Set<string>(),
    } satisfies ScratchApproval;
    const answers = (yield* RoutedProjectApprovals).flatMap(({ canonicalRoot, scope, digest }) =>
      canonicalRoot === fork.source.root ? [{ scope, digests: [digest] as const }] : [],
    );
    return yield* Effect.gen(function* () {
      if (answers.length > 0) {
        yield* makeHostApprovalStore(stateStore).pipe(
          Effect.flatMap((store) => store.approve(fork.source.root, answers, Effect.void)),
          mapFailures((cause) =>
            scratchAppError(
              "acquire",
              "Unable to carry the source project's approvals into the fork.",
              cause,
            ),
          ),
        );
      }
      return yield* acquirePinnedFork(input, hostCwd, { selected, inputs, fork });
    }).pipe(Effect.provideService(CurrentScratchApproval, fork));
  });

  const acquirePinnedFork = Effect.fnUntraced(function* (
    input: ScratchStartRequest,
    hostCwd: string,
    source: {
      readonly selected: Effect.Success<ReturnType<typeof selectScratchForkSource>>;
      readonly inputs: LandofileRuntimeInputs;
      readonly fork: ScratchApproval & { readonly source: PinnedRoot };
    },
  ) {
    const { inputs, fork } = source;
    const { selection, admitted, verify } = source.selected;
    const isolate = input.isolation.mode;
    const atSource = <A, E>(effect: Effect.Effect<A, E>) =>
      admitted === undefined
        ? effect
        : effect.pipe(Effect.provideService(OperationDiscovery, admitted.discovery));
    const sourceConfig =
      isolate === "full" ? undefined : yield* atSource(compileScratchForkRoot(selection, inputs, "defer"));
    const policy =
      isolate === "full" ? yield* admitScratchForkPolicy(selection.appRoot) : { bytes: undefined, rules: [] };
    const base =
      input.name ??
      (sourceConfig === undefined
        ? yield* atSource(projectSelectedLandofileRootName(selection, inputs)).pipe(
            Effect.orElseSucceed(() => undefined),
          )
        : sourceConfig.document.name) ??
      (yield* folderAppName(selection.appRoot));
    yield* verify;
    const scratchId = yield* synthesizeId(base);
    const scratchPaths = yield* paths(scratchId);
    const registryEntry = yield* makeRegistryEntry({
      id: scratchId,
      source: { kind: "fork" },
      isolate,
      detached: input.detached,
      shareGlobalStorage: input.shareGlobalStorage ?? false,
      rootPath: String(scratchPaths.root),
      status: "acquiring",
    });
    return yield* acquireRegistered(
      {
        entry: registryEntry,
        instanceRoot: scratchPaths.instanceRoot,
        keepOnFailure: input.keepOnFailure === true,
      },
      Effect.gen(function* () {
        const managed = yield* pinScratchRoot(scratchPaths.root);
        fork.managed = managed;
        const landofile =
          sourceConfig ??
          (yield* materializeScratchFork(
            {
              source: selection,
              copy: {
                root: scratchPaths.root,
                policy,
                excludes: input.isolation.excludes,
                omitLocalOverrides: input.noLocalOverrides === true,
                admitted,
                verify,
              },
              inputs,
              pins: { source: fork.source, managed },
            },
            { mover: dataMover, runner: processRunner, events },
          ));
        yield* assertScratchForkLandofile(landofile);
        const { plan: forkPlan, placement } = yield* planScratch(
          scratchId,
          landofile,
          landofile.context.appRoot,
        );
        if (isolate !== "full") yield* verify;
        const startPlan = yield* applyScratchStartFlags(
          forkPlan,
          input,
          placement.capabilities,
          hostCwd,
          landofile,
          selection.appRoot,
        ).pipe(Effect.provideService(EventService, events), Effect.provide(context));
        return {
          id: scratchId,
          plan: startPlan,
          planCache: scratchPaths.planCache,
          landofile,
        };
      }),
    );
  });

  const acquireRecipe = Effect.fn("ScratchAppService.acquireRecipe")(function* (
    input: ScratchStartRequest,
    recipeRef: string,
    hostCwd: string,
  ) {
    const ref = recipeRef.trim();
    if (ref.length === 0) return yield* Effect.fail(scratchSourceUnresolvedError(input));

    const base = input.name ?? ref;
    const scratchId = yield* synthesizeId(base);
    const scratchPaths = yield* paths(scratchId);
    const registryEntry = yield* makeRegistryEntry({
      id: scratchId,
      source: { kind: "recipe", ref: recipeRef },
      isolate: input.isolation.mode,
      detached: input.detached,
      shareGlobalStorage: input.shareGlobalStorage ?? false,
      rootPath: String(scratchPaths.root),
      status: "acquiring",
    });
    const approval: ScratchApproval = {
      recipe: ref,
      trusted: yield* TrustScratch,
      answered: new Set(),
    };
    return yield* acquireRegistered(
      {
        entry: registryEntry,
        instanceRoot: scratchPaths.instanceRoot,
        keepOnFailure: input.keepOnFailure === true,
      },
      Effect.gen(function* () {
        approval.managed = yield* pinScratchRoot(scratchPaths.root);
        const interaction = yield* Effect.serviceOption(InteractionService);
        yield* Effect.tryPromise({
          try: () =>
            initAppPort.initApp({
              cwd: hostCwd,
              destination: scratchPaths.root,
              recipe: ref,
              name: scratchId,
              userDataRoot: configuredPaths.roots.userDataRoot,
              ...(input.answers === undefined ? {} : { answers: input.answers }),
              ...(input.yes === undefined ? {} : { yes: input.yes }),
              ...(input.nonInteractive === undefined ? {} : { nonInteractive: input.nonInteractive }),
              ...(input.recipeTsConsent === undefined ? {} : { recipeTsConsent: input.recipeTsConsent }),
              ...(Option.isSome(interaction) ? { interaction: interaction.value } : {}),
            }),
          catch: (cause) => mapInitError(input, cause),
        });

        const landofilePath = join(scratchPaths.root, ".lando.yml");
        const landofile = yield* resolution
          .loadScratchLandofileFile(landofilePath, scratchId)
          .pipe(
            mapFailures((cause) =>
              scratchAppError(
                "materialize",
                `Unable to load the rendered scratch Landofile at ${landofilePath}.`,
                cause,
              ),
            ),
          );
        const { plan: recipePlan, placement } = yield* planScratch(scratchId, landofile, scratchPaths.root);
        const startPlan = yield* applyScratchStartFlags(
          recipePlan,
          input,
          placement.capabilities,
          hostCwd,
          landofile,
        ).pipe(Effect.provideService(EventService, events), Effect.provide(context));
        return {
          id: scratchId,
          plan: startPlan,
          planCache: scratchPaths.planCache,
          landofile,
        };
      }),
    ).pipe(Effect.provideService(CurrentScratchApproval, approval));
  });

  const acquire = Effect.fn("ScratchAppService.acquire")(function* (input: ScratchAcquireInput) {
    const isolation = yield* Effect.fromResult(resolveScratchIsolation(input.source, input));
    // Both runtime entry points capture the cwd before scratch can retarget discovery.
    const runtimeCwd = yield* Effect.serviceOption(RuntimeCwd);
    const hostCwd = Option.isSome(runtimeCwd)
      ? runtimeCwd.value
      : ((yield* HostExecutionDefaults)?.cwd ?? (yield* discoveryCwd()));
    const cwdMountPin =
      isolation.cwdTarget === undefined
        ? undefined
        : yield* Effect.tryPromise({
            try: () => pinProjectApprovalRoot(hostCwd),
            catch: (cause) =>
              scratchAppError(
                "acquire",
                "Unable to verify the working directory for the requested scratch mount.",
                cause,
                "Run the scratch command from an existing directory you want to mount.",
              ),
          });
    const request = { ...input, isolation, ...(cwdMountPin === undefined ? {} : { cwdMountPin }) };
    return yield* withDiscoveryCwd(
      hostCwd,
      input.source.kind === "fork"
        ? acquireFork(request, hostCwd, input.source)
        : acquireRecipe(request, input.source.ref, hostCwd),
    ).pipe(Effect.map(({ handle }) => handle));
  });
  const handleFromEntry = (entry: ScratchRegistryEntry): ScratchHandle => ({
    id: entry.id,
    app: { kind: "scratch", id: entry.id, root: AbsolutePath.make(entry.rootPath) },
  });

  const resolveEntry = (reference: string) =>
    scratchRegistry
      .list()
      .pipe(Effect.flatMap((entries) => Effect.fromResult(resolveScratchReference(entries, reference))));

  const resolveById = (reference: string) => resolveEntry(reference).pipe(Effect.map(handleFromEntry));

  const list = (): Effect.Effect<ReadonlyArray<ScratchSummary>, ScratchAppError> =>
    scratchRegistry.list().pipe(Effect.map((entries) => entries.map(summaryFromEntry)));

  const info = Effect.fn("ScratchAppService.info")(function* (
    reference: string,
  ): Effect.fn.Return<ScratchInfo, ScratchAppNotFoundError | ScratchAppError> {
    const entry = yield* resolveEntry(reference);
    const scratchPaths = yield* paths(entry.id);
    const plan =
      (yield* readCachedPlan(scratchPaths.planCache)) ??
      (yield* providerRegistry
        .resolveAppliedPlan(AbsolutePath.make(entry.rootPath), { kind: "scratch", id: entry.id }, "exact")
        .pipe(
          // Registry details remain useful without a provider. Keep ambiguous or unreadable state visible.
          Effect.catchTag("AppResolveError", (error) =>
            error.reason === "not-found" && error.detail === "provider-evidence"
              ? Effect.succeed(undefined)
              : Effect.fail(error),
          ),
          mapFailures((cause) => scratchAppError("info", cause.message, cause)),
        ));
    const info = { ...summaryFromEntry(entry), ...scratchPlanDetail(plan) };
    if (plan === undefined || plan.routes.length === 0 || !routerEnabled(plan)) return info;
    const observation = yield* router.observeRoutes(routeOwnerFromPlan(plan), plan.routes).pipe(
      Effect.map((evidence) => evidence.observation),
      Effect.catchTag("ProxyError", () => Effect.succeed(undefined)),
    );
    // Declared routes always report a list, so an empty one means none are confirmed yet.
    if (observation?.status !== "present") return { ...info, routes: [] };
    return {
      ...info,
      routes: observation.publications.map(({ route, authority }) => ({
        service: route.service,
        ...routeAddress(route, authority.scheme, authority.port),
      })),
    };
  });

  const start = (id: string) => resolveById(id);

  const destroy = Effect.fn("ScratchAppService.destroy")(function* (
    reference: string,
    options: ScratchDestroyOptions = {},
  ) {
    // Poweroff reaps discovered ids exactly, including ones whose registry entry is gone.
    const id = options.reason === "poweroff" ? reference : (yield* resolveEntry(reference)).id;
    if (options.reason !== "poweroff" && (isUnsafeScratchId(id) || !isLandoScratchSlug(id)))
      return yield* Effect.fail(scratchAppNotFoundError(id));
    const scratchPaths = yield* paths(id);
    return yield* withLifecycleLock(
      { id, instanceRoot: scratchPaths.instanceRoot },
      Effect.gen(function* () {
        const entry = yield* scratchRegistry.get(id);
        if (entry === undefined && options.reason !== "poweroff")
          return yield* Effect.fail(scratchAppNotFoundError(id));
        const handle: ScratchHandle =
          entry === undefined
            ? { id, app: { kind: "scratch", id, root: scratchPaths.instanceRoot } }
            : handleFromEntry(entry);
        const cachedPlan = yield* readCachedPlanForCleanup(scratchPaths.planCache);
        const reaped = yield* reapScratch({
          id,
          instanceRoot: scratchPaths.instanceRoot,
          reason: options.reason ?? "explicit",
          ...(options.keepVolumes === undefined ? {} : { keepVolumes: options.keepVolumes }),
          ...(cachedPlan === undefined ? {} : { plan: cachedPlan }),
        });
        if (!reaped.finalized) {
          if (reaped.skipped.length > 0) return yield* Effect.fail(scratchRetainedError(id, reaped.skipped));
          return yield* Effect.fail(
            new ScratchAppError({
              operation: "destroy",
              scratchId: id,
              message: `Scratch app ${id} was kept because it could not be finalized.`,
              remediation: "Inspect the scratch app, then run the same command again.",
            }),
          );
        }
        return handle;
      }),
    );
  });

  const stop = (id: string) => destroy(id);

  const gc = yield* makeScratchGc({
    paths,
    readCachedPlan: readCachedPlanForCleanup,
    reap: reapScratch,
    withLock: withLifecycleLock,
    isUnsafeId: isUnsafeScratchId,
  });

  const service = ScratchAppService.of({
    kind: "scratch",
    root,
    ensureRoot,
    synthesizeId,
    paths,
    acquire,
    resolveById,
    info,
    list,
    start,
    stop,
    destroy,
    gc,
  });
  return { service, acquirePrepared, acquireConfig };
});

/** Only the SDK service is installed in ordinary runtimes. Prepared acquisition stays engine-private. */
export const scratchRuntime = makeScratchRuntime({
  inputs: scopedLandofileRuntimeInputs,
  loadScratchLandofileFile,
});

const scratchService = (runtime: Effect.Success<typeof scratchRuntime>) => runtime.service;

export const layerWith = (inputs: LandofileRuntimeInputs) =>
  Layer.effect(
    ScratchAppService,
    makeScratchRuntime({ ...makeEngineUserAppResolution(inputs), inputs: Effect.succeed(inputs) }).pipe(
      Effect.map(scratchService),
    ),
  );

export const layer = Layer.effect(ScratchAppService, Effect.map(scratchRuntime, scratchService));

/**
 * Converts a live foreground scratch app to a detached one
 * (`apps:scratch:run --keep`): the registry entry drops its owner pid and the
 * acquire scope's destroy finalizer observes `detached: true` and skips the
 * teardown, leaving lifecycle ownership to `apps:scratch:*` and gc.
 */
export const detachScratchApp = Effect.fnUntraced(function* (
  id: string,
): Effect.fn.Return<void, ScratchAppNotFoundError | ScratchAppError, StateStore> {
  const registry = makeScratchRegistry(yield* StateStore);
  const entry = yield* registry.get(id);
  if (entry === undefined) return yield* Effect.fail(scratchAppNotFoundError(id));
  const { ownerPid: _ownerPid, ...rest } = entry;
  yield* registry.upsert("detach", { ...rest, updatedAt: yield* nowIso });
  retainedScratchIds.add(id);
});

/**
 * Acquires a scratch app and also returns its planned `AppPlanBase`. The plan is
 * read from the scratch instance's own plan cache written during acquisition;
 * the public {@link ScratchAppService.acquire} stays plan-free (returns only the
 * handle). Core-private: keeps plan-cache coupling inside the scratch module.
 */
export const acquireScratchAppWithPlan = Effect.fn("ScratchAppService.acquireScratchAppWithPlan")(function* (
  input: ScratchAcquireInput,
): Effect.fn.Return<
  { readonly handle: ScratchHandle; readonly plan: AppPlan },
  ScratchAcquireError,
  ScratchAppService | StateStore | Scope.Scope
> {
  const service = yield* ScratchAppService;
  const handle = yield* service.acquire(input);
  const scratchPaths = yield* service.paths(handle.id);
  const plan = yield* openScratchPlan(scratchPaths.planCache).pipe(
    Effect.flatMap((bucket) => bucket.get),
    mapFailures((cause) =>
      scratchAppError("acquire", `Unable to read the cached plan for scratch app ${handle.id}.`, cause),
    ),
  );
  if (plan === null)
    return yield* Effect.fail(
      scratchAppError("acquire", `Unable to read the cached plan for scratch app ${handle.id}.`, undefined),
    );
  return { handle, plan };
});

/**
 * Read and decode the rendered Landofile at a scratch instance's root.
 *
 * Exec surfaces (`apps:scratch:run`) use this to honor Landofile-level
 * policy such as the `agentEnv: { enabled: false }` forwarding opt-out; the plan cache
 * intentionally does not carry those fields. Core-private: keeps the
 * rendered-Landofile coupling inside the scratch module.
 */
export const readScratchLandofile = Effect.fnUntraced(function* (
  scratchId: string,
): Effect.fn.Return<LandofileShape, ScratchAppError, ScratchAppService | FileSystem> {
  const service = yield* ScratchAppService;
  const fileSystem = yield* FileSystem;
  const scratchPaths = yield* service.paths(scratchId);
  const landofilePath = join(scratchPaths.root, ".lando.yml");
  const content = yield* fileSystem
    .readText(landofilePath)
    .pipe(
      mapFailures((cause) =>
        scratchAppError("run", `Unable to read the rendered scratch Landofile at ${landofilePath}.`, cause),
      ),
    );
  return (yield* decodeScratchLandofile(landofilePath, content, scratchPaths.root)).document;
});
