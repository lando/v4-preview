import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { withAppRootProvenance } from "@lando/landofile/provenance";
import { canonicalJson } from "@lando/sdk/digest";
import { observeEnginePlacement } from "@lando/sdk/engine-placement";
import { type AppPlacementError, GlobalAppError, type LandofileParseError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, type LoadScopedLandofile } from "@lando/sdk/schema";
import {
  type AppPlanPurpose,
  AppPlanner,
  type AppPlannerError,
  FileSystem,
  type FileSystemError,
  type GlobalAppPaths,
  GlobalAppService,
  type ProviderPlacement,
  type ProviderSelectionError,
  RuntimeProviderRegistry,
  type StateStore,
} from "@lando/sdk/services";
import { Effect, Schema, type Scope } from "effect";

import { type RootPin, missingProjectApproval } from "../project-approval/authorize.ts";
import {
  pinManagedGlobalRoot,
  rememberGeneratedGlobalDefaults,
} from "../project-approval/global-defaults.ts";
import { hostProviderId } from "../providers/host-provider.ts";
import { loadLandofileLayers } from "../services/landofile-live.ts";
import { loadPastOlderGlobalDist } from "./dist-content.ts";
import { commitGlobalPolicy, prepareGlobalPolicy } from "./enablement.ts";
import { resolveGlobalPlacement, selectGlobalCreateProvider, withGlobalMutation } from "./placement.ts";
import { prepareGlobalConfiguration } from "./preparation.ts";
import { recordGlobalGeneration } from "./reconciliation.ts";
import {
  type GlobalResolution,
  assertGlobalResolution,
  projectEffectiveGlobalResolution,
  readGlobalResolution,
  withGlobalPrimaryExclusions,
  withGlobalResolutionCapabilities,
} from "./resolution.ts";
import { GLOBAL_APP_ID } from "./service.ts";

export interface MissingGlobalPlanResult {
  readonly materialized: false;
  readonly paths: GlobalAppPaths;
}

export interface LoadedGlobalPlanResult {
  readonly materialized: true;
  readonly paths: GlobalAppPaths;
  readonly landofile: LoadScopedLandofile;
  readonly plan: AppPlan;
}

export type LoadGlobalPlanResult = MissingGlobalPlanResult | LoadedGlobalPlanResult;

export type LoadGlobalPlanError =
  | AppPlacementError
  | AppPlannerError
  | Effect.Error<ReturnType<typeof loadLandofileLayers>>
  | ProviderSelectionError
  | FileSystemError
  | GlobalAppError
  | LandofileParseError
  | Effect.Error<ReturnType<typeof readGlobalLandofile>>;

export type LoadGlobalPlanServices =
  | AppPlanner
  | FileSystem
  | GlobalAppService
  | RuntimeProviderRegistry
  | StateStore
  | import("@lando/sdk/services").PathsService
  | import("@lando/sdk/services").PluginRegistry;

export const readGlobalLandofile = Effect.fn("GlobalApp.readLandofile")(function* (
  options: { readonly resolution?: GlobalResolution; readonly services?: ReadonlyArray<string> } = {},
) {
  const globalApp = yield* GlobalAppService;
  const fileSystem = yield* FileSystem;
  const paths = yield* globalApp.paths;
  const exists = yield* fileSystem.exists(paths.distLandofile);
  if (!exists) return { materialized: false as const, paths };

  const rootPin = yield* pinManagedGlobalRoot(paths.root);
  const resolution = options.resolution ?? (yield* readGlobalResolution());
  const provider = yield* hostProviderId;
  const landofile = yield* loadPastOlderGlobalDist(
    paths.distLandofile,
    resolution.composableServices,
    (generatedLayer) =>
      loadLandofileLayers(paths.root, paths.userLandofile, {
        name: "global",
        provider,
        excludedServices: resolution.directlyExcludedIds,
        generatedLayer,
      }),
  );
  const effective = projectEffectiveGlobalResolution(
    resolution,
    landofile.document.services ?? {},
    landofile.pendingSites,
  );
  const issue = effective.errors.find(
    (issue) =>
      (issue.kind === "dependency" || issue.kind === "cycle") &&
      (!options.services?.length || options.services.includes(issue.id)),
  );
  if (issue !== undefined) return yield* Effect.fail(issue.cause);
  const excluded = new Set(effective.excludedIds);
  const admitted = withAppRootProvenance(
    {
      ...landofile,
      document: { ...landofile.document, services: effective.services },
      pendingSites: landofile.pendingSites.filter(
        (site) => site.path[0] !== "services" || !excluded.has(String(site.path[1])),
      ),
    },
    paths.root,
  );
  return { materialized: true as const, paths, landofile: admitted, resolution: effective, rootPin };
});

const planGlobalLandofile = Effect.fnUntraced(function* <L extends LoadScopedLandofile>(
  loaded: {
    readonly paths: GlobalAppPaths;
    readonly landofile: L;
    readonly resolution: GlobalResolution;
    readonly rootPin?: RootPin | undefined;
  },
  placed: ProviderPlacement,
  purpose: AppPlanPurpose,
) {
  const { paths, landofile, resolution } = loaded;
  const planner = yield* AppPlanner;
  const pin = loaded.rootPin ?? (yield* pinManagedGlobalRoot(paths.root));
  if (pin === undefined)
    return yield* missingProjectApproval(paths.root, [{ kind: "project-root", file: paths.root, path: [] }]);
  rememberGeneratedGlobalDefaults(landofile, paths.distLandofile, resolution.composableServices, pin);
  const plan = yield* withDiscoveryCwd(
    paths.root,
    withGlobalPrimaryExclusions(
      resolution,
      planner.plan(landofile, { kind: "global", capabilities: { placed }, purpose }),
    ),
  );
  return { materialized: true, paths, landofile, plan } satisfies LoadedGlobalPlanResult;
});

export const loadGlobalPlan = Effect.fnUntraced(function* (options: {
  readonly purpose: AppPlanPurpose;
  readonly services?: ReadonlyArray<string>;
}): Effect.fn.Return<LoadGlobalPlanResult, LoadGlobalPlanError, LoadGlobalPlanServices> {
  const { providerId, provider } = yield* selectGlobalCreateProvider();
  const { capabilities } = provider;
  const loaded = yield* withGlobalResolutionCapabilities(
    providerId,
    capabilities,
    readGlobalLandofile(options),
  );
  if (!loaded.materialized) return loaded;
  return yield* planGlobalLandofile(loaded, { provider: providerId, capabilities }, options.purpose);
});

export const loadObservedGlobalPlan = Effect.fn("GlobalApp.loadObservedPlan")(function* () {
  const globalApp = yield* GlobalAppService;
  const paths = yield* globalApp.paths;
  const { plan } = yield* resolveGlobalPlacement();
  if (plan !== undefined) return { materialized: true as const, recorded: true, paths, plan };
  return { ...(yield* loadGlobalPlan({ purpose: "existing" })), recorded: false };
});

export type LoadObservedGlobalPlanError = Effect.Error<ReturnType<typeof loadObservedGlobalPlan>>;

export interface GlobalInstallOptions {
  readonly services?: ReadonlyArray<string>;
}

const GlobalAppPathsResultSchema = Schema.Struct({
  root: AbsolutePath,
  distLandofile: AbsolutePath,
  userLandofile: AbsolutePath,
});

export const GlobalDistResultSchema = Schema.Struct({
  path: AbsolutePath,
  status: Schema.Literals(["created", "updated", "unchanged"]),
  serviceIds: Schema.Array(Schema.String),
});

export const GlobalInstallResultSchema = Schema.Struct({
  paths: GlobalAppPathsResultSchema,
  dist: GlobalDistResultSchema,
  userLandofileCreated: Schema.Boolean,
});
export type GlobalInstallResult = typeof GlobalInstallResultSchema.Type;

type GlobalCreateSelection = Effect.Success<ReturnType<typeof selectGlobalCreateProvider>>;
type LoadPreparedPlan = Effect.Effect<
  LoadedGlobalPlanResult,
  LoadGlobalPlanError,
  LoadGlobalPlanServices | Scope.Scope
>;
type VerifyPreparedInputs = Effect.Effect<void, import("@lando/sdk/errors").LandofileWriteValidationError>;

/** Reconcile defaults and generated configuration without changing explicit user policy. */
const installPreparedConfiguration = Effect.fn("AppOperation.installPreparedConfiguration")(function* <
  E = never,
  R = never,
>(
  options: GlobalInstallOptions,
  preflight?: (
    selection: GlobalCreateSelection,
    prepared: { readonly loadPlan: LoadPreparedPlan; readonly verify: VerifyPreparedInputs },
  ) => Effect.Effect<void, E, R>,
) {
  const globalApp = yield* GlobalAppService;
  const selection = yield* selectGlobalCreateProvider();
  const { providerId, provider } = selection;
  const preparation = yield* prepareGlobalConfiguration({
    providerId,
    providerCapabilities: provider.capabilities,
  });
  const current = yield* preparation.resolve();
  const prepared = yield* prepareGlobalPolicy(current.policy, current.contributions);
  const resolved = yield* preparation.resolve(prepared.policy);
  yield* assertGlobalResolution(resolved, options.services?.length ? options.services : undefined, {
    directOnly: true,
  });
  const candidate = yield* preparation.compile(resolved, options.services);
  const loadPlan = yield* Effect.cached(
    Effect.gen(function* () {
      if (candidate.rootPin === undefined) yield* globalApp.ensureRoot;
      return yield* planGlobalLandofile(
        candidate,
        { provider: providerId, capabilities: provider.capabilities },
        "create",
      );
    }),
  );
  yield* candidate.verify;
  if (preflight !== undefined) {
    yield* preflight(selection, { loadPlan, verify: candidate.verify });
    yield* candidate.verify;
  }
  const policy = yield* commitGlobalPolicy(current.policy.revision, prepared.policy);
  yield* candidate.verify;
  const dist = yield* globalApp.regenerateDist({
    services: resolved.composableServices,
    content: candidate.content,
  });
  const user = yield* globalApp.ensureUserLandofile;
  yield* candidate.publishIncludes;
  if (candidate.resolution.errors.length === 0) yield* recordGlobalGeneration(policy.revision);
  return {
    candidate,
    loadPlan,
    result: {
      paths: yield* globalApp.paths,
      dist,
      userLandofileCreated: user.created,
    } satisfies GlobalInstallResult,
  };
});

export const globalInstall = Effect.fn("AppOperation.reconcileGlobalConfiguration")(
  (options: GlobalInstallOptions = {}) =>
    withGlobalMutation(installPreparedConfiguration(options)).pipe(Effect.map(({ result }) => result)),
);

export const installAndLoadGlobalPlan = <E = never, R = never>(
  options: GlobalInstallOptions = {},
  admitIdle?: (plan: AppPlan) => Effect.Effect<boolean, E, R>,
) =>
  withGlobalMutation(
    Effect.gen(function* () {
      const { candidate, loadPlan } = yield* installPreparedConfiguration(
        options,
        ({ providerId, provider, plan }, { loadPlan, verify }) =>
          Effect.gen(function* () {
            const registry = yield* RuntimeProviderRegistry;
            const recorded = yield* registry.readAppliedPlanStrict({
              id: AppId.make(GLOBAL_APP_ID),
              provider: providerId,
            });
            const ensureReady = provider.ensureReady;
            const context = yield* Effect.context<LoadGlobalPlanServices | Scope.Scope | R>();
            const prepareIdle =
              ensureReady === undefined || admitIdle === undefined
                ? undefined
                : Effect.gen(function* () {
                    if (!(yield* admitIdle((yield* loadPlan).plan))) return;
                    yield* verify;
                    yield* ensureReady;
                  }).pipe(Effect.provide(context));
            // Refuse unproved existing ownership before publishing generated configuration.
            const mismatch = yield* observeEnginePlacement({
              provider,
              kind: "global",
              records: [recorded, plan],
              prepareIdle,
            });
            if (mismatch !== undefined) return yield* mismatch;
          }),
      );
      const providerId = candidate.landofile.document.provider ?? (yield* hostProviderId);
      const { capabilities } = yield* (yield* RuntimeProviderRegistry).select(providerId);
      if (canonicalJson(capabilities) !== canonicalJson(candidate.providerCapabilities))
        return yield* Effect.fail(
          new GlobalAppError({
            operation: "loadPlan",
            message: "Provider capabilities changed after global configuration preparation.",
            remediation: "Retry explicitly to prepare and validate the current provider configuration.",
          }),
        );
      return yield* loadPlan;
    }),
  );
