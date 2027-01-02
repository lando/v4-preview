import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppId,
  type AppPlanBase,
  type BringDownOptions,
  type BringDownOutcome,
  type ContainerDisposition,
  type EngineIdentity,
  type ObservedBringDown,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  type ApplyOptions,
  ContainerHelperAssets,
  EventService,
  HostEnvironment,
  PathsService,
  type ProviderError,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { priorAppVolumes } from "./app-volume-reservation.ts";
import { type AppliedPlanCacheOptions, makeAppliedPlanCache } from "./applied-plan-cache.ts";
import { adoptLegacyDataRoot, judgeLegacyDataRoot } from "./data-root-adoption.ts";
import { refuseOtherAppsResources } from "./foreign-owner.ts";
import { volumeCoordinationKey } from "./native-volume-identity.ts";
import { removeOrphanedNetworks } from "./orphaned-networks.ts";
import {
  type InventoryRemoval,
  activePodmanStorageIdentity,
  inventoryStorageClaims,
  type makeProviderStoragePlacement,
  storageIdentityRefusal,
} from "./provider-storage-placement.ts";
import { makeOwnedResourcesCleanup } from "./resource-cleanup.ts";
import { makeResourceOwnershipStore } from "./resource-ownership.ts";
import { bringDownObservedContainer } from "./service-lifecycle.ts";

export {
  activePodmanStorageIdentity,
  guardActivePodmanStorage,
  guardDockerStorage,
  withTeardownStorage,
} from "./provider-storage-placement.ts";
export { makeOwnedResourcesCleanup } from "./resource-cleanup.ts";
export { CleanupForgetInstruction, unknownOwnerForgetCommand } from "./resource-cleanup-placement.ts";
export { makeResourceOwnershipStore } from "./resource-ownership.ts";
export {
  type InventoryGroup,
  inventoryResources,
} from "./resource-ownership-inventory.ts";
export { hasResourceOwnershipRecords, listResourceOwnershipRecords } from "./resource-ownership-records.ts";
export { PlanfulVolumeCoverage } from "./teardown-volumes.ts";
export const hasExactVolumeTeardown = (provider: object): boolean =>
  "exactVolumeTeardown" in provider && provider.exactVolumeTeardown === true;

const appStorageActivation = Symbol("container-runtime.appStorageActivation");
type AppStorageScope = <A, E, R>(
  plan: AppPlanBase,
  body: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | ProviderError, R>;

class AppStorageScopes {
  constructor(
    readonly activate: AppStorageScope,
    readonly mutate?: AppStorageScope,
  ) {}
}

/** Enumerable so provider wrappers retain the capability without a public SDK member. */
export const appStorageActivationMember = (activate: AppStorageScope, mutate?: AppStorageScope): object => ({
  [appStorageActivation]: new AppStorageScopes(activate, mutate),
});

const appStorageScope = (provider: object) => {
  const scope = appStorageActivation in provider ? provider[appStorageActivation] : undefined;
  return scope instanceof AppStorageScopes ? scope : undefined;
};

/** Runs an already admitted fresh activation on one proven store, if the provider needs it. */
export const withAppStorageActivation = <A, E, R>(
  provider: object,
  plan: AppPlanBase,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ProviderError, R> => appStorageScope(provider)?.activate(plan, body) ?? body;

/** Admits an app mutation on an existing store without creating its marker. */
export const withAppStorageMutation = <A, E, R>(
  provider: object,
  plan: AppPlanBase,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ProviderError, R> | undefined => appStorageScope(provider)?.mutate?.(plan, body);

import { type ProviderDataPlaneOptions, makeProviderDataPlane } from "./data-plane.ts";
import type { LifecycleDialect } from "./dialect.ts";
import type { EngineHttpApi, ProviderErrorContext } from "./engine-api.ts";
import { bringDown, stopAppContainers } from "./podman/bring-down.ts";
import { type ResolvedProviderOpsInput, makeResolvedProviderOps } from "./runtime-provider.ts";

/**
 * Host inputs for provider factories. Container helper resolution is lazy via
 * `resolveContainerHelper` — no helper bytes are read at construction.
 */
export const providerHostInputs = Effect.gen(function* () {
  const paths = yield* PathsService;
  const hostEnv = yield* HostEnvironment;
  const assets = yield* ContainerHelperAssets;
  const appPlanSanitizer = yield* AppPlanSanitizer;
  const eventService = yield* Effect.serviceOption(EventService);
  const withHostEnv = (use: typeof assets.resolve): typeof assets.resolve =>
    hostEnv === undefined
      ? use
      : (target) => use(target).pipe(Effect.provideService(HostEnvironment, hostEnv));
  return {
    paths,
    platform: paths.platform,
    env: hostEnv ?? process.env,
    locateContainerHelper: withHostEnv(assets.locate),
    resolveContainerHelper: withHostEnv(assets.resolve),
    sanitizeAppliedPlan: appPlanSanitizer.sanitizeForPersistence,
    ...Option.match(eventService, { onNone: () => ({}), onSome: (eventService) => ({ eventService }) }),
  };
});

type ProviderPlanStateOptions = AppliedPlanCacheOptions &
  Omit<ProviderDataPlaneOptions, "api" | "providerId" | "redactorFor"> & {
    readonly ctx: ProviderErrorContext;
    readonly userDataRoot?: string | undefined;
    readonly api?: ProviderDataPlaneOptions["api"];
    readonly storage?: ReturnType<typeof makeProviderStoragePlacement>;
  };

const makeOwnershipStore = (options: ProviderPlanStateOptions) => (engine?: EngineIdentity) =>
  makeResourceOwnershipStore(
    options.ctx.providerId,
    options.appliedPlanState,
    options.storage === undefined ? options.engineIdentity : engine,
    options.storage === undefined
      ? undefined
      : engine === undefined
        ? {}
        : { confirm: options.storage.read([engine]).pipe(Effect.asVoid) },
  );

const makeOwnership = (
  options: ProviderPlanStateOptions,
  storeFor: ReturnType<typeof makeOwnershipStore>,
) => {
  const store = storeFor();
  const reservation = {
    providerId: options.ctx.providerId,
    api: options.api ?? {},
    podman: options.podman === true,
  };
  const receiptsAt = (root: AppPlanBase["root"], engine?: EngineIdentity) =>
    storeFor(engine)
      .loadOwned(root)
      .pipe(Effect.map((inventory) => inventory?.adoptions.flatMap((batch) => batch.receipts) ?? []));
  const receiptsFor = Effect.fnUntraced(function* (plan: AppPlanBase, engine: EngineIdentity | undefined) {
    if (plan.identity?.dataRoot === undefined) return [];
    return yield* receiptsAt(planAppIdentity(plan).appRoot, engine);
  });
  const adopt = Effect.fn("ProviderOwnership.adopt")(function* (
    plan: AppPlanBase,
    previous: AppPlanBase | undefined,
    witness: Parameters<NonNullable<RuntimeProviderShape["adoptDataRoot"]>>[1],
    engine?: EngineIdentity,
  ) {
    const api = options.api;
    if (api?.request === undefined) return;
    yield* adoptLegacyDataRoot(plan, yield* priorAppVolumes(reservation, previous), {
      request: api.request,
      store: storeFor(engine),
      volumeWitness: (name) =>
        volumeCoordinationKey({ ...options, api, providerId: options.ctx.providerId }, name).pipe(
          Effect.flatMap((key) => (key === undefined ? Effect.succeed(undefined) : witness(key))),
        ),
    });
  });
  /** The receipts a launch would judge containers and networks with, once it has adopted them. */
  const previewReceipts = Effect.fnUntraced(function* (
    plan: AppPlanBase,
    previous: AppPlanBase | undefined,
    verifyStorage: Effect.Effect<EngineIdentity | undefined, ProviderError>,
  ) {
    const { appRoot, dataRoot } = planAppIdentity(plan);
    if (dataRoot === undefined) return [];
    const inventory = options.storage === undefined ? undefined : yield* store.load(appRoot);
    const hasReceipts = inventory?.groups.some((group) =>
      group.adoptions?.some(
        (batch) => batch.dataRoot === dataRoot && batch.receipts.some((receipt) => receipt.appId === plan.id),
      ),
    );
    const engine = hasReceipts ? yield* verifyStorage : undefined;
    const recorded = yield* receiptsFor(plan, engine);
    const request = options.api?.request;
    if (request === undefined) return recorded;
    const adoption = yield* judgeLegacyDataRoot(plan, yield* priorAppVolumes(reservation, previous), {
      request,
      store: storeFor(engine),
    });
    // Only a launch can compare a volume with the generation Lando initialized.
    const adopted = adoption?.batch.receipts.filter(({ kind }) => kind !== "volume") ?? [];
    return [...recorded, ...adopted];
  });
  return {
    ...store,
    adopt,
    previewReceipts,
    receiptsFor,
    receiptsAt,
    prepare: Effect.fn("ProviderOwnership.prepare")(function* (input: {
      readonly plan: AppPlanBase;
      readonly previous?: AppPlanBase | undefined;
      readonly previousRecord?: AppPlanBase | undefined;
      readonly supplied: readonly AppPlanBase[];
    }) {
      const { plan, previous, previousRecord, supplied } = input;
      const { storage } = options;
      yield* refuseOtherAppsResources(plan, previous, {
        ctx: options.ctx,
        ...(options.api === undefined ? {} : { api: options.api }),
      });
      const owner = planAppIdentity(plan);
      if (
        owner.dataRoot !== undefined &&
        previous !== undefined &&
        previous.root === plan.root &&
        previous.identity?.dataRoot === undefined
      ) {
        const engine =
          storage === undefined
            ? undefined
            : yield* storage.read([
                previousRecord === undefined ? undefined : appliedPlanRecord(previousRecord).engineIdentity,
              ]);
        const inventory = yield* storeFor(engine).loadOwned(owner.appRoot);
        if (
          !inventory?.adoptions.some(
            (batch) => batch.dataRoot === owner.dataRoot && batch.previousAppId === previous.id,
          )
        ) {
          return yield* new ProviderUnavailableError({
            providerId: options.ctx.providerId,
            operation: "data-root-adoption",
            message: "The legacy applied plan has not been checked for data-root adoption.",
            remediation:
              "Start the app through Lando so it can verify legacy resources and volume initialization before applying the new plan.",
          });
        }
      }
      const engine = yield* store.prepare(
        plan,
        yield* priorAppVolumes(reservation, previous),
        storage === undefined
          ? undefined
          : (inventory) => storage.forApply(previousRecord, inventory?.groups ?? [], supplied),
      );
      return {
        engine: storage === undefined ? undefined : engine,
        adoptionReceipts: yield* receiptsFor(plan, engine),
      };
    }),
  };
};

export interface ProviderBringDownRuntime {
  readonly api?: EngineHttpApi;
  readonly dialect?: LifecycleDialect;
}

/**
 * Shared bring-down for one provider engine client. `app` runs one disposition over a resolved plan:
 * `stop` keeps every owned container, `remove` deletes them with networks and requested volumes,
 * then forgets the applied plan unless it is kept. `observed` proves the live container's ownership
 * against the provider's data root (or the recorded plan's) and the adoption receipts at the
 * observed root before acting.
 */
const makeProviderBringDown =
  (
    options: ProviderPlanStateOptions,
    ownership: ReturnType<typeof makeOwnership>,
    appliedPlans: ReturnType<typeof makeAppliedPlanCache>,
  ) =>
  (runtime: ProviderBringDownRuntime) => ({
    app: Effect.fn("RuntimeProvider.bringDownApp")(function* (
      request: {
        readonly app: AppId;
        readonly plan: AppPlanBase;
        readonly options: BringDownOptions;
        /** The same app's recorded plan; it supplies edges and network users only, never extra services. */
        readonly recordedPlan?: AppPlanBase;
        readonly engine?: EngineIdentity;
      },
      /** Runs after the containers were brought down, before applied state is forgotten. */
      afterContainers: Effect.Effect<unknown> = Effect.void,
    ): Effect.fn.Return<Exclude<BringDownOutcome, { readonly kind: "no-op" }>, ProviderError> {
      const { plan, options: bringDownOptions, recordedPlan } = request;
      const containerRuntime = {
        adoptionReceipts: yield* ownership.receiptsFor(plan, request.engine),
        ctx: options.ctx,
        ...(options.podman === undefined ? {} : { podman: options.podman }),
        ...(recordedPlan === undefined ? {} : { recordedPlan }),
        ...(runtime.api === undefined ? {} : { api: runtime.api }),
        ...(runtime.dialect === undefined ? {} : { dialect: runtime.dialect }),
      };
      if (bringDownOptions.containers === "stop") {
        const stopped = yield* stopAppContainers(plan, containerRuntime);
        yield* afterContainers;
        return {
          kind: "stopped",
          containers: stopped.receipts,
          shutdownObservations: stopped.shutdownObservations,
        };
      }
      const removed = yield* bringDown(plan, {
        ...containerRuntime,
        ...(options.endpointNamespace === undefined ? {} : { endpointNamespace: options.endpointNamespace }),
        volumes: bringDownOptions.volumes,
        ...(bringDownOptions.removeState === undefined ? {} : { removeState: bringDownOptions.removeState }),
        ...(bringDownOptions.purgeCaches === undefined ? {} : { purgeCaches: bringDownOptions.purgeCaches }),
      });
      yield* afterContainers;
      if (
        request.engine !== undefined &&
        options.storage !== undefined &&
        bringDownOptions.removeState !== false
      )
        yield* options.storage.read([request.engine]);
      yield* forgetAppliedPlanUnlessKept(appliedPlans, request.app, bringDownOptions);
      return {
        kind: "removed",
        containers: removed.receipts,
        volumesRemoved: removed.volumesRemoved,
        shutdownObservations: removed.shutdownObservations,
        ...(removed.skipped === undefined ? {} : { skipped: removed.skipped }),
      };
    }),
    observed: Effect.fn("RuntimeProvider.bringDownObserved")(function* ({
      observed,
      containers,
      plan,
      engine,
    }: {
      readonly observed: ServiceRuntimeInfo;
      readonly containers: ContainerDisposition;
      readonly plan: AppPlanBase | undefined;
      readonly engine: EngineIdentity | undefined;
    }): Effect.fn.Return<ObservedBringDown, ProviderError> {
      // The live inspect by id supplies the native name the receipts are matched against, so a
      // listed row without one still gets them.
      const receipts =
        observed.appRoot === undefined ? [] : yield* ownership.receiptsAt(observed.appRoot, engine);
      return yield* bringDownObservedContainer(observed, containers, {
        ctx: options.ctx,
        ...(runtime.api === undefined ? {} : { api: runtime.api }),
        dataRoot: options.userDataRoot ?? plan?.identity?.dataRoot,
        receipts,
      });
    }),
  });

export const makeProviderPlanState = (options: ProviderPlanStateOptions) => {
  const store = makeOwnershipStore(options);
  const ownership = makeOwnership(options, store);
  const appliedPlans = makeAppliedPlanCache(options);
  const verifyActivationStorage = Effect.fnUntraced(function* (plan: AppPlanBase) {
    const storage = options.storage;
    if (storage === undefined) return undefined;
    const previous = yield* appliedPlans.resolveMutationPlan(plan.id);
    const owner = planAppIdentity(plan);
    if (
      plan.provider !== options.ctx.providerId ||
      owner.appRoot !== plan.root ||
      owner.ownerKey !== planAppIdentity({ root: plan.root }).ownerKey ||
      (previous !== undefined &&
        (previous.id !== plan.id || previous.provider !== plan.provider || previous.root !== plan.root))
    )
      return yield* storageIdentityRefusal(options.ctx.providerId);
    const inventory = yield* store().load(owner.appRoot);
    // Activation can build or run a one-off without ever applying a service. Only apply records inventory.
    return yield* storage.forApply(previous, inventory?.groups ?? [], [plan]);
  });
  const verifyStorage = Effect.fnUntraced(function* (input: {
    readonly app: AppId;
    readonly previous: AppPlanBase | undefined;
    readonly plan?: AppPlanBase | undefined;
    readonly root?: AppPlanBase["root"] | undefined;
    readonly requireHolding?: boolean;
    readonly removal?: InventoryRemoval | undefined;
  }) {
    const storage = options.storage;
    if (storage === undefined) return undefined;
    const { plan, previous, removal, root = plan?.root ?? previous?.root } = input;
    for (const candidate of [previous, plan]) {
      if (
        candidate !== undefined &&
        (candidate.id !== input.app ||
          candidate.provider !== options.ctx.providerId ||
          candidate.root !== root)
      )
        return yield* storageIdentityRefusal(options.ctx.providerId);
    }
    const recordedClaim = previous === undefined ? undefined : appliedPlanRecord(previous).engineIdentity;
    const suppliedClaim = plan === undefined ? undefined : appliedPlanRecord(plan).engineIdentity;
    const claims = previous === undefined ? [] : [recordedClaim];
    if (root !== undefined && options.appliedPlanState !== undefined) {
      const inventory = yield* store().load(root);
      const observedClaim =
        removal === "observed" && previous === undefined && plan === undefined
          ? yield* activePodmanStorageIdentity(options.ctx.providerId)
          : undefined;
      const removalClaim = removal === "planful" ? recordedClaim : observedClaim;
      claims.push(
        ...inventoryStorageClaims(
          inventory?.groups ?? [],
          input.app,
          removal !== undefined && removalClaim !== undefined
            ? { kind: removal, identity: removalClaim }
            : undefined,
        ),
      );
    }
    if (input.requireHolding === true && claims.length === 0)
      return yield* storageIdentityRefusal(options.ctx.providerId);
    if (suppliedClaim !== undefined) claims.push(suppliedClaim);
    return yield* storage.read(claims);
  });
  return {
    ownership,
    appliedPlans,
    verifyActivationStorage,
    verifyStorage,
    bringDownWith: makeProviderBringDown(options, ownership, appliedPlans),
    ...makeProviderResources(options, store),
  };
};

const makeProviderResources = (
  options: ProviderPlanStateOptions,
  store: ReturnType<typeof makeOwnershipStore>,
) => {
  const cleanupWith = (engine?: EngineIdentity) =>
    makeOwnedResourcesCleanup({
      userDataRoot: options.userDataRoot,
      checkAppliedState: (app) =>
        options.appliedPlanState === undefined
          ? Effect.void
          : options
              .load(options.appliedPlanState, app)
              .pipe(
                Effect.flatMap((previous) =>
                  options.storage !== undefined &&
                  previous !== undefined &&
                  (engine === undefined || previous.engineIdentity?.fingerprint !== engine.fingerprint)
                    ? Effect.fail(
                        storageIdentityRefusal(options.ctx.providerId, previous.engineIdentity, engine),
                      )
                    : Effect.void,
                ),
              ),
      store: store(engine),
      ctx: options.ctx,
      ...(options.podman === undefined ? {} : { podman: options.podman }),
      ...(options.endpointNamespace === undefined ? {} : { endpointNamespace: options.endpointNamespace }),
      ...(options.api === undefined ? {} : { api: options.api }),
    });
  return {
    removeOrphanedNetworks: (plan: AppPlanBase, previous: AppPlanBase | undefined, engine?: EngineIdentity) =>
      removeOrphanedNetworks(plan, previous, {
        ctx: options.ctx,
        ...(options.api === undefined ? {} : { api: options.api }),
        store: store(engine),
      }),
    cleanupOwnedResources: Effect.fnUntraced(function* (...args: Parameters<ReturnType<typeof cleanupWith>>) {
      const storage = options.storage;
      if (storage === undefined || options.appliedPlanState === undefined)
        return yield* cleanupWith()(...args);
      const inventory = yield* store().load(args[0]);
      if (inventory === undefined) return yield* cleanupWith()(...args);
      const engine = yield* storage.read();
      return yield* storage.bind(engine, cleanupWith(engine)(...args));
    }),
    ...(options.api === undefined
      ? {}
      : {
          dataPlane: makeProviderDataPlane({
            providerId: options.ctx.providerId,
            ...(options.podman === undefined ? {} : { podman: options.podman }),
            ...(options.dialect === undefined ? {} : { dialect: options.dialect }),
            api: options.api,
            capabilities: options.capabilities,
            redactor: options.redactor,
            ...(options.ctx.redactorFor === undefined ? {} : { redactorFor: options.ctx.redactorFor }),
            ...(options.pullHelperImage === undefined ? {} : { pullHelperImage: options.pullHelperImage }),
            ...(options.volumeCreationLabels === undefined
              ? {}
              : { volumeCreationLabels: options.volumeCreationLabels }),
            ...(options.endpointNamespace === undefined
              ? {}
              : { endpointNamespace: options.endpointNamespace }),
          }),
        }),
  };
};

export const bindResolvedProviderOps = (
  state: ReturnType<typeof makeProviderPlanState>,
  input: Omit<ResolvedProviderOpsInput, "resolvePlan" | "dataPlane">,
) => ({
  exactVolumeTeardown: true,
  ...makeResolvedProviderOps({
    ...input,
    beforeMutation:
      input.beforeMutation ?? ((app) => state.appliedPlans.resolveMutationPlan(app).pipe(Effect.asVoid)),
    resolvePlan: state.appliedPlans.resolvePlan,
    ...(state.dataPlane === undefined ? {} : { dataPlane: state.dataPlane }),
  }),
});

export const rememberAppliedPlan = (
  appliedPlans: Pick<ReturnType<typeof makeAppliedPlanCache>, "rememberPlan">,
  plan: AppPlanBase,
  applyOptions: Pick<ApplyOptions, "recordedPlan" | "complete">,
  storageIdentity?: EngineIdentity,
) =>
  appliedPlans.rememberPlan(applyOptions.recordedPlan ?? plan, {
    complete: applyOptions.complete === true,
    ...(storageIdentity === undefined ? {} : { storageIdentity }),
  });

/** A `remove` bring-down forgets the applied plan unless `removeState: false` keeps it; `stop` never does. */
export const forgetAppliedPlanUnlessKept = (
  appliedPlans: Pick<ReturnType<typeof makeAppliedPlanCache>, "forgetPlan">,
  app: AppId,
  options: BringDownOptions,
) =>
  options.containers === "stop" || options.removeState === false ? Effect.void : appliedPlans.forgetPlan(app);

export const noPlanErrorFactory =
  (options: { readonly providerId: string; readonly implementer: string; readonly remediation: string }) =>
  (appId: AppId, operation: string) =>
    new ProviderUnavailableError({
      providerId: options.providerId,
      operation,
      message: `No applied plan found for app "${appId}". ${options.implementer} does implement ${operation}, but the app must be started first.`,
      remediation: options.remediation,
    });

export const notImplementedError = (providerId: string, operation: string) =>
  new ProviderUnavailableError({
    providerId,
    operation,
    message: `provider-${providerId} does not implement ${operation}.`,
    remediation: "Install or start the selected runtime provider, then re-run the failed command.",
  });
