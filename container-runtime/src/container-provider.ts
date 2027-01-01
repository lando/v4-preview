import type {
  AppliedStateVersionError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  ProviderUnavailableError,
} from "@lando/sdk/errors";
import type { LogFileAccess } from "@lando/sdk/log-follow";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type {
  AppId,
  AppPlanBase,
  AppliedAppPlan,
  BringDownOptions,
  DataRootResource,
  EngineIdentity,
  HostPlatform,
  ProviderCapabilities,
  ProviderId,
  ServicePlan,
} from "@lando/sdk/schema";
import type {
  AppNetworkReconcile,
  ApplyOptions,
  ApplyResult,
  CommandSpec,
  EphemeralServiceTarget,
  ExecChunk,
  ExecResult,
  ExecTarget,
  LogChunk,
  PreviewApplyOptions,
  ProviderError,
  RuntimeProviderShape,
  ServiceRuntimeInfo,
  ServiceSelector,
} from "@lando/sdk/services";
import { Effect, type Scope, Stream } from "effect";
import { requireAppVolumePlan } from "./app-volume-reservation.ts";
import type { AppliedPlanCacheOptions } from "./applied-plan-cache.ts";
import type { ProviderDataPlaneOptions } from "./data-plane.ts";
import { type EngineDataRootResource, makeDataRootResources } from "./data-root-resources.ts";
import {
  type LifecycleDialect,
  type PullDialect,
  type WaitDialect,
  libpodLifecycleDialect,
} from "./dialect.ts";
import type { EngineHttpApi, ProviderErrorContext } from "./engine-api.ts";
import { validateHealthcheckExecution } from "./healthcheck-attempt.ts";
import { confirmHelperEngine } from "./helper-engine.ts";
import { buildContainerArtifact } from "./image-build.ts";
import { makeEnsureImage } from "./image-ensure.ts";
import { listContainerArtifacts } from "./image-list.ts";
import { findImage, pullImage } from "./image-pull.ts";
import { removeContainerArtifact } from "./image-remove.ts";
import { type ResolveContainerHelper, makeProviderLogSourceBinding } from "./log-source-binding.ts";
import { serviceContainerName, withAuthoredNetworksOf } from "./plan.ts";
import { reconcileAppNetworks } from "./podman/app-network-attachment.ts";
import {
  type BringUpOptions,
  bringUp,
  prepareEphemeralServiceRun,
  previewBringUp,
  scratchLabelsForPlan,
} from "./podman/bring-up.ts";
import {
  discoverLabeledContainers,
  mergeDiscoveredContainers,
  observeUnplannedContainer,
} from "./podman/discover.ts";
import { exec, execStream } from "./podman/exec.ts";
import { inspect } from "./podman/inspect.ts";
import { containerConsoleLogs, logs } from "./podman/logs.ts";
import {
  appStorageActivationMember,
  bindResolvedProviderOps,
  makeProviderPlanState,
  notImplementedError,
  rememberAppliedPlan,
} from "./provider-assembly.ts";
import { type PodmanStorageIdentity, makeProviderStoragePlacement } from "./provider-storage-placement.ts";
import { redactorFor } from "./redact.ts";
import { inspectEngineResourceNames } from "./resource-names.ts";
import { type ResolvedProviderOpsInput, readContainerSecrets } from "./runtime-provider.ts";
import {
  markSeedVolumePreparation,
  seedBarrierFor,
  seedPreparationRefused,
} from "./seed-volume-preparation.ts";
import { describeServiceCreate } from "./service-create-description.ts";
import { validateServiceCreates } from "./service-create-lowering.ts";
import { BRING_DOWN_NO_OP, postExactServiceLifecycle, postServiceLifecycle } from "./service-lifecycle.ts";
import { confirmPublicationEngine, onPublicationEngine } from "./snapshot-engine.ts";
import { waitForExit } from "./wait-for-exit.ts";

export type CachedPlanResolver = (
  app: AppId,
) => Effect.Effect<AppliedAppPlan | undefined, ProviderUnavailableError | AppliedStateVersionError>;

export interface ContainerProviderDialectConfig {
  readonly lifecycle?: LifecycleDialect;
  readonly pull: PullDialect;
  readonly wait: WaitDialect;
  readonly volumeCreationLabels: NonNullable<ProviderDataPlaneOptions["volumeCreationLabels"]>;
  readonly retryCreateOnMissingImage?: boolean;
  readonly startFailureRemediation?: BringUpOptions["startFailureRemediation"];
}

export interface ContainerProviderAppliedStateConfig {
  readonly store?: PluginStateStore;
  readonly sanitize?: (plan: AppPlanBase) => AppPlanBase;
  readonly load: AppliedPlanCacheOptions["load"];
  readonly persist: AppliedPlanCacheOptions["persist"];
  readonly remove: AppliedPlanCacheOptions["remove"];
  readonly noPlanError: (app: AppId, operation: string) => ProviderError;
}

export interface ContainerProviderLifecycleHooks {
  readonly beforeOperation?: ResolvedProviderOpsInput["before"];
  readonly beforeArtifactWrite?: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderError, R>;
  readonly prepareApplyPlan?: (plan: AppPlanBase) => Effect.Effect<void, ProviderError>;
  readonly transformPlan?: (plan: AppPlanBase) => Effect.Effect<AppPlanBase, ProviderError>;
  /** Lock wrapper applied uniformly to `apply`, `bringDown`, `bringDownObserved`, `restart`, `resume`, and `suspend`. */
  readonly wrap?: <A, E>(
    appId: string,
    operation: string,
    body: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ProviderUnavailableError>;
  readonly beforeRestart?: (
    plan: AppPlanBase,
    target: ServiceSelector,
    helpers: { readonly resolvePlan: CachedPlanResolver },
  ) => Effect.Effect<AppPlanBase, ProviderError>;
  readonly afterRestart?: (
    activePlan: AppPlanBase,
    target: ServiceSelector,
  ) => Effect.Effect<void, ProviderError>;
  readonly afterApply?: (physicalPlan: AppPlanBase) => Effect.Effect<void, ProviderError>;
  readonly afterBringDown?: (physicalPlan: AppPlanBase) => Effect.Effect<unknown>;
  readonly afterBringDownObserved?: (observed: ServiceRuntimeInfo) => Effect.Effect<unknown>;
  readonly resolveBringDownPlan?: (
    target: Parameters<RuntimeProviderShape["bringDown"]>[0],
    helpers: { readonly resolvePlan: CachedPlanResolver },
  ) => Effect.Effect<
    { readonly plan: AppPlanBase | undefined; readonly recordedPlan?: AppPlanBase },
    ProviderError
  >;
}

export interface ContainerProviderServiceOverrides {
  readonly exec?: (
    base: (
      plan: AppPlanBase,
      target: ExecTarget,
      command: CommandSpec,
    ) => Effect.Effect<ExecResult, ProviderError>,
  ) => (
    plan: AppPlanBase,
    target: ExecTarget,
    command: CommandSpec,
  ) => Effect.Effect<ExecResult, ProviderError>;
  readonly execStream?: (
    base: (
      plan: AppPlanBase,
      target: ExecTarget,
      command: CommandSpec,
    ) => Stream.Stream<ExecChunk, ProviderError, Scope.Scope>,
  ) => (
    plan: AppPlanBase,
    target: ExecTarget,
    command: CommandSpec,
  ) => Stream.Stream<ExecChunk, ProviderError, Scope.Scope>;
}

export interface ContainerProviderAssemblyOptions {
  readonly providerId: ProviderId;
  readonly providerName: string;
  readonly platform: HostPlatform;
  readonly ctx: ProviderErrorContext;
  readonly api?: EngineHttpApi;
  readonly capabilities: ProviderCapabilities;
  readonly dialect: ContainerProviderDialectConfig;
  readonly appliedState: ContainerProviderAppliedStateConfig;
  readonly endpointNamespace?: string;
  readonly daemonUrl?: string;
  readonly engineIdentity?: EngineIdentity;
  readonly podmanStorage?: PodmanStorageIdentity;
  readonly userDataRoot?: string | undefined;
  readonly fileModeStagingRoot?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly eventService?: BringUpOptions["eventService"];
  readonly logFileAccess?: LogFileAccess;
  /** Names the helper `resolveContainerHelper` delivers without writing it, for previews. */
  readonly locateContainerHelper?: ResolveContainerHelper;
  readonly resolveContainerHelper?: ResolveContainerHelper;
  readonly crunExecDenied?: boolean;
  readonly serviceLogSources?: (bindingSupported: boolean, base: ProviderCapabilities) => boolean;
  readonly lifecycle?: ContainerProviderLifecycleHooks;
  readonly serviceOverrides?: ContainerProviderServiceOverrides;
  readonly fallbackLogs?: (
    target: Parameters<RuntimeProviderShape["logs"]>[0],
    logOptions: Parameters<RuntimeProviderShape["logs"]>[1],
  ) => Stream.Stream<LogChunk, ProviderError>;
}

export const assembleContainerRuntimeProvider = (options: ContainerProviderAssemblyOptions) => {
  const { appliedState, ctx, dialect, lifecycle, platform, providerId } = options;
  const storage = makeProviderStoragePlacement(options);
  const api = options.api === undefined ? undefined : (storage?.guardApi(options.api) ?? options.api);
  const reservation = {
    providerId,
    api: options.api ?? {},
    podman: storage !== undefined || (dialect.lifecycle ?? libpodLifecycleDialect).engine === "libpod",
  };
  const validateVolumes = (plan: AppPlanBase, operation: string) =>
    requireAppVolumePlan(reservation, operation, plan);
  const onStorage = <A, E, R>(engine: EngineIdentity | undefined, effect: Effect.Effect<A, E, R>) =>
    engine === undefined || storage === undefined ? effect : storage.bind(engine, effect);
  const apiOptions = api === undefined ? {} : { api };
  const logSourceBinding = makeProviderLogSourceBinding({
    ...(ctx.redactor === undefined ? {} : { redactor: ctx.redactor }),
    hostEnv: ctx.env,
    providerId: ctx.providerId,
    logFileAccess: options.logFileAccess,
    helperTarget: options.capabilities.hostProxy?.containerTargets[0],
    resolveHelper: options.resolveContainerHelper,
  });
  const capabilities: ProviderCapabilities = {
    ...options.capabilities,
    serviceLogSources:
      options.serviceLogSources === undefined
        ? logSourceBinding.supported
        : options.serviceLogSources(logSourceBinding.supported, options.capabilities),
  };
  const execHelper = {
    resolveContainerHelper: options.resolveContainerHelper,
    helperTarget: capabilities.hostProxy?.containerTargets[0],
    ...(options.crunExecDenied === undefined ? {} : { crunExecDenied: options.crunExecDenied }),
  };

  const client = {
    providerId,
    podman: reservation.podman,
    redactor: redactorFor(ctx),
    ...(options.endpointNamespace === undefined ? {} : { endpointNamespace: options.endpointNamespace }),
  };
  const onRecoveryEngine = onPublicationEngine({ ...client, api: api ?? {} });
  const planState = makeProviderPlanState({
    ...client,
    ctx,
    // The planner stamps the resolved installation path. On Windows a configured
    // drive path can still contain forward slashes. Convert only those separators
    // on our side, leaving native labels and adoption receipts exact.
    userDataRoot:
      platform === "win32" &&
      options.userDataRoot !== undefined &&
      /^[A-Za-z]:[\\/]/u.test(options.userDataRoot)
        ? options.userDataRoot.replaceAll("/", "\\")
        : options.userDataRoot,
    providerName: options.providerName,
    capabilities,
    volumeCreationLabels: dialect.volumeCreationLabels,
    ...(dialect.lifecycle === undefined ? {} : { dialect: dialect.lifecycle }),
    ...(options.engineIdentity === undefined ? {} : { engineIdentity: options.engineIdentity }),
    storage,
    ...(api === undefined
      ? {}
      : {
          api,
          pullHelperImage: (ref) =>
            pullImage(api, ref, {
              ctx,
              dialect: dialect.pull,
              policy: "missing",
              beforePull: confirmHelperEngine,
            }),
        }),
    ...(appliedState.store === undefined ? {} : { appliedPlanState: appliedState.store }),
    ...(appliedState.sanitize === undefined ? {} : { sanitizeAppliedPlan: appliedState.sanitize }),
    load: appliedState.load,
    persist: appliedState.persist,
    remove: appliedState.remove,
  });

  const transformPlan = lifecycle?.transformPlan ?? ((plan: AppPlanBase) => Effect.succeed(plan));
  const providerBringDown = planState.bringDownWith({
    ...apiOptions,
    ...(dialect.lifecycle === undefined ? {} : { dialect: dialect.lifecycle }),
  });
  // Quiescence resolves its required durable receipt under the same lifecycle lock as teardown.
  const bringDownResolved = Effect.fnUntraced(function* (request: {
    readonly app: AppId;
    readonly plan: AppPlanBase;
    readonly selectedPlan?: AppPlanBase | undefined;
    readonly recordedPlan?: AppPlanBase | undefined;
    readonly options: BringDownOptions;
  }) {
    const { app, plan, recordedPlan, selectedPlan } = request;
    const physicalPlan = yield* transformPlan(plan);
    const physicalRecorded =
      recordedPlan === undefined
        ? undefined
        : recordedPlan === plan
          ? physicalPlan
          : yield* transformPlan(recordedPlan);
    const engine = yield* planState.verifyStorage({
      app,
      plan: selectedPlan ?? plan,
      previous: recordedPlan,
      requireHolding: true,
      removal:
        request.options.containers === "remove" && request.options.removeState !== false
          ? "planful"
          : undefined,
    });
    return yield* onStorage(
      engine,
      providerBringDown.app(
        {
          app,
          plan: physicalPlan,
          options: request.options,
          ...(engine === undefined ? {} : { engine }),
          ...(physicalRecorded === undefined ? {} : { recordedPlan: physicalRecorded }),
        },
        lifecycle?.afterBringDown === undefined ? Effect.void : lifecycle.afterBringDown(physicalPlan),
      ),
    );
  });
  const { appliedPlans } = planState;
  const planHelpers = { resolvePlan: appliedPlans.resolvePlan };
  const verifyAppMutation = Effect.fnUntraced(function* (target: {
    readonly app: AppId;
    readonly plan?: AppPlanBase | undefined;
  }) {
    const previous = yield* appliedPlans.resolveMutationPlan(target.app);
    return yield* planState.verifyStorage({ ...target, previous });
  });
  const onAppMutation = <A, E, R>(
    target: Parameters<typeof verifyAppMutation>[0],
    effect: Effect.Effect<A, E, R>,
  ) => verifyAppMutation(target).pipe(Effect.flatMap((engine) => onStorage(engine, effect)));
  const onSelectedStorage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    storage === undefined
      ? effect
      : storage.read().pipe(Effect.flatMap((engine) => storage.bind(engine, effect)));
  const wrapLifecycle =
    lifecycle?.wrap ?? (<A, E>(_appId: string, _operation: string, body: Effect.Effect<A, E>) => body);
  const beforeArtifactWrite =
    lifecycle?.beforeArtifactWrite ?? (<A, E, R>(effect: Effect.Effect<A, E, R>) => effect);
  const unavailable = (operation: string) => notImplementedError(ctx.providerId, operation);
  const dataRootResources = makeDataRootResources(api ?? {}, ctx, reservation.podman);
  const narrowDataRootResources = (
    resources: ReadonlyArray<EngineDataRootResource>,
  ): ReadonlyArray<DataRootResource> =>
    resources.flatMap((resource): ReadonlyArray<DataRootResource> => {
      switch (resource.kind) {
        case "container":
        case "network":
          return [
            {
              kind: resource.kind,
              id: resource.id,
              name: resource.name,
              dataRoot: resource.dataRoot,
              ...(resource.app === undefined ? {} : { app: resource.app }),
              ...(resource.service === undefined ? {} : { service: resource.service }),
              ...(resource.running === undefined ? {} : { running: resource.running }),
            },
          ];
        case "volume":
          return [];
        default: {
          const exhaustive: never = resource;
          return exhaustive;
        }
      }
    });

  const baseRestart = (plan: AppPlanBase, target: ServiceSelector) =>
    postServiceLifecycle(plan, target, "restart", { ...apiOptions, ctx });
  const baseExec = (plan: AppPlanBase, target: ExecTarget, command: CommandSpec) =>
    exec(plan, target, command, { ...apiOptions, ctx, ...execHelper });
  const baseExecStream = (plan: AppPlanBase, target: ExecTarget, command: CommandSpec) =>
    execStream(plan, target, command, { ...apiOptions, ctx, ...execHelper });

  const resolvedOps = bindResolvedProviderOps(planState, {
    readContainerSecrets: (target, request) => readContainerSecrets(target, request, { api, ctx }),
    ctx,
    noPlanError: appliedState.noPlanError,
    ...(lifecycle?.beforeOperation === undefined ? {} : { before: lifecycle.beforeOperation }),
    ...(storage === undefined
      ? {}
      : {
          onAppMutation,
          onAppMutationStream: (target, stream) =>
            Stream.unwrap(
              verifyAppMutation(target).pipe(
                Effect.map((engine) => (engine === undefined ? stream : storage.bindStream(engine, stream))),
              ),
            ),
        }),
    service: {
      restart: (plan, target) =>
        wrapLifecycle(
          String(plan.id),
          "restart",
          Effect.gen(function* () {
            const activePlan =
              lifecycle?.beforeRestart === undefined
                ? plan
                : yield* lifecycle.beforeRestart(plan, target, planHelpers);
            if (storage !== undefined && activePlan !== plan)
              yield* verifyAppMutation({ ...target, plan: activePlan });
            yield* baseRestart(activePlan, target);
            if (lifecycle?.afterRestart !== undefined) {
              yield* lifecycle.afterRestart(activePlan, target);
            }
          }),
        ),
      resume: (target, identity) =>
        wrapLifecycle(
          String(target.app),
          "resume",
          Effect.suspend(() => postExactServiceLifecycle(target, identity, "start", { ...apiOptions, ctx })),
        ),
      suspend: (target, identity) =>
        wrapLifecycle(
          String(target.app),
          "suspend",
          Effect.suspend(() => postExactServiceLifecycle(target, identity, "stop", { ...apiOptions, ctx })),
        ),
      waitForExit: (plan, target, waitOptions) =>
        waitForExit(plan, target, {
          ...apiOptions,
          ctx,
          dialect: dialect.wait,
          ...(waitOptions?.signal === undefined ? {} : { signal: waitOptions.signal }),
        }),
      exec: options.serviceOverrides?.exec === undefined ? baseExec : options.serviceOverrides.exec(baseExec),
      execStream:
        options.serviceOverrides?.execStream === undefined
          ? baseExecStream
          : options.serviceOverrides.execStream(baseExecStream),
      inspect: Effect.fnUntraced(function* (plan, target) {
        const physical = yield* transformPlan(plan);
        return yield* inspect(physical, target, { ...apiOptions, ctx }).pipe(onRecoveryEngine);
      }),
    },
  });

  const publishPullEvent = (
    event: Parameters<NonNullable<NonNullable<BringUpOptions["eventService"]>["publish"]>>[0],
  ) => options.eventService?.publish(event).pipe(Effect.catch(() => Effect.void)) ?? Effect.void;

  const defaultFallbackLogs = (
    target: Parameters<RuntimeProviderShape["logs"]>[0],
    logOptions: Parameters<RuntimeProviderShape["logs"]>[1],
  ): Stream.Stream<LogChunk, ProviderError> => {
    if (api?.request === undefined) return Stream.fail(appliedState.noPlanError(target.app, "logs"));
    return Stream.fromEffect(discoverLabeledContainers(api, ctx)).pipe(
      Stream.flatMap((containers) => {
        const container = containers.find(
          (entry) => entry.app === target.app && entry.service === target.service,
        );
        return container?.containerId === undefined
          ? Stream.fail(appliedState.noPlanError(target.app, "logs"))
          : containerConsoleLogs(api, ctx, container.containerId, target.service, logOptions);
      }),
    );
  };
  const fallbackLogs = options.fallbackLogs ?? defaultFallbackLogs;

  const ensureImage = api === undefined ? undefined : makeEnsureImage(api, { ctx, dialect: dialect.pull });
  const effectiveUserDataRoot =
    options.userDataRoot ?? options.fileModeStagingRoot ?? options.env?.LANDO_USER_DATA_ROOT;

  const operations = {
    ...resolvedOps,
    ...(storage === undefined
      ? {}
      : appStorageActivationMember(
          (plan, body) =>
            validateVolumes(plan, "apply").pipe(
              Effect.andThen(planState.verifyActivationStorage(plan)),
              Effect.flatMap((identity) => onStorage(identity, body)),
            ),
          (plan, body) => beforeArtifactWrite(onAppMutation({ app: plan.id, plan }, body)),
        )),
    ...(api === undefined
      ? {}
      : {
          inspectResourceNames: Effect.fn("RuntimeProvider.inspectResourceNames")(
            (query: Parameters<NonNullable<RuntimeProviderShape["inspectResourceNames"]>>[0]) =>
              inspectEngineResourceNames(api, query, ctx, reservation.podman),
          ),
        }),
    buildArtifact: Effect.fn("RuntimeProvider.buildArtifact")(
      (spec: Parameters<RuntimeProviderShape["buildArtifact"]>[0]) =>
        api === undefined
          ? Effect.fail(unavailable("buildArtifact"))
          : beforeArtifactWrite(
              buildContainerArtifact(spec, {
                providerId: ctx.providerId,
                engine: (dialect.lifecycle ?? libpodLifecycleDialect).engine,
                api,
                hostEnv: ctx.env,
                buildSecrets: options.capabilities.buildSecrets,
              }),
            ),
    ),
    pullArtifact: Effect.fn("RuntimeProvider.pullArtifact")(
      (
        spec: Parameters<RuntimeProviderShape["pullArtifact"]>[0],
      ): ReturnType<RuntimeProviderShape["pullArtifact"]> =>
        api === undefined
          ? Effect.fail(unavailable("pullArtifact"))
          : beforeArtifactWrite(
              pullImage(api, spec.ref, {
                ctx,
                dialect: dialect.pull,
                ...(spec.policy === undefined ? {} : { policy: spec.policy }),
                ...(spec.platform === undefined ? {} : { platform: spec.platform }),
                ...(spec.readEnv === undefined ? {} : { readEnv: spec.readEnv }),
                ...(spec.readCommand === undefined ? {} : { readCommand: spec.readCommand }),
                publish: publishPullEvent,
                beforePull: confirmPublicationEngine,
              }).pipe(
                onRecoveryEngine,
                Effect.map((result) => ({ providerId, ...result })),
              ),
            ),
    ),
    // Without `beforeArtifactWrite`: a lookup never prepares the runtime it reads.
    findArtifact: ({ ref, ...lookup }: Parameters<RuntimeProviderShape["findArtifact"]>[0]) =>
      api === undefined
        ? Effect.fail(unavailable("findArtifact"))
        : findImage(api, ref, { ...lookup, ctx, dialect: dialect.pull }).pipe(
            Effect.map((found) => (found === undefined ? undefined : { providerId, ...found })),
          ),
    removeArtifact: (request: Parameters<RuntimeProviderShape["removeArtifact"]>[0]) =>
      api === undefined
        ? Effect.fail(unavailable("removeArtifact"))
        : removeContainerArtifact(api, request, ctx, storage === undefined ? undefined : onSelectedStorage),
    listArtifacts: (selector: Parameters<RuntimeProviderShape["listArtifacts"]>[0]) =>
      api === undefined
        ? Effect.fail(unavailable("listArtifacts"))
        : listContainerArtifacts(api, selector, ctx, {
            buildBaseNames: (dialect.lifecycle ?? libpodLifecycleDialect).engine === "docker",
          }),
    adoptDataRoot: Effect.fn("RuntimeProvider.adoptDataRoot")(function* (
      plan: AppPlanBase,
      witness: Parameters<NonNullable<RuntimeProviderShape["adoptDataRoot"]>>[1],
    ): Effect.fn.Return<void, ProviderError> {
      if (plan.identity?.dataRoot === undefined) return;
      yield* validateVolumes(plan, "adoptDataRoot");
      const previous = yield* appliedPlans.resolveMutationPlan(plan.id);
      if (previous === undefined || previous.identity?.dataRoot !== undefined) return;
      const engine = yield* planState.verifyStorage({ app: plan.id, plan, previous });
      yield* onStorage(
        engine,
        planState.ownership.adopt(
          yield* transformPlan(plan),
          yield* transformPlan(previous),
          witness,
          engine,
        ),
      );
    }),
    ...(capabilities.appNetworkAttach !== true || api === undefined
      ? {}
      : {
          reconcileAppNetworks: Effect.fnUntraced(function* (
            target: ServiceSelector,
            apps: ReadonlyArray<AppPlanBase>,
            aliases: ReadonlyArray<string>,
          ): Effect.fn.Return<AppNetworkReconcile, ProviderError> {
            const previous =
              storage === undefined && target.plan !== undefined
                ? undefined
                : yield* appliedPlans.resolvePlan(target.app);
            const plan = target.plan ?? previous;
            if (plan === undefined)
              return yield* Effect.fail(appliedState.noPlanError(target.app, "reconcileAppNetworks"));
            const physicalApps = yield* Effect.forEach(apps, transformPlan);
            const engine = yield* planState.verifyStorage({ app: target.app, plan, previous });
            return yield* onStorage(
              engine,
              reconcileAppNetworks(
                { api, ctx },
                yield* transformPlan(plan),
                target.service,
                physicalApps,
                aliases,
              ),
            );
          }),
        }),
    healthyDependencyContinuation: true as const,
    describeCreateConfig: (plan: AppPlanBase, service: ServicePlan) =>
      describeServiceCreate(
        plan,
        service,
        dialect.lifecycle ?? libpodLifecycleDialect,
        lifecycle?.transformPlan === undefined ? "plan" : "start",
      ),
    previewApply: Effect.fn("RuntimeProvider.previewApply")(function* (
      plan: AppPlanBase,
      { reconcile, ...preview }: PreviewApplyOptions,
    ) {
      const physicalPlan = yield* transformPlan(plan);
      yield* validateVolumes(physicalPlan, "previewApply");
      const recorded = yield* appliedPlans.resolvePlan(plan.id);
      const applied = recorded === undefined ? undefined : yield* transformPlan(recorded);
      return yield* previewBringUp(
        physicalPlan,
        {
          adoptionReceipts: yield* planState.ownership.previewReceipts(
            physicalPlan,
            applied,
            planState.verifyStorage({ app: plan.id, plan, previous: recorded }),
          ),
          ...apiOptions,
          ...(dialect.lifecycle === undefined ? {} : { dialect: dialect.lifecycle }),
          ctx,
          helperTarget: execHelper.helperTarget,
          locateContainerHelper: options.locateContainerHelper,
          reconcile,
          ...(applied === undefined ? {} : { applied }),
          sanitize: appliedState.sanitize,
        },
        preview,
      );
    }),
    apply: Effect.fn("RuntimeProvider.apply")(function* (
      plan: AppPlanBase,
      applyOptions: ApplyOptions,
    ): Effect.fn.Return<ApplyResult, ProviderError | ExecutionPolicyError | ExecutionSessionClosedError> {
      yield* validateVolumes(plan, "apply");
      const seed = yield* seedBarrierFor(plan, ctx.providerId);
      yield* validateHealthcheckExecution(plan, applyOptions.executeReadinessAttempt);
      yield* validateServiceCreates(plan, dialect.lifecycle ?? libpodLifecycleDialect);
      const preflightPrevious = yield* appliedPlans.resolveMutationPlan(plan.id);
      if (lifecycle?.prepareApplyPlan !== undefined) yield* lifecycle.prepareApplyPlan(plan);
      const afterApply = lifecycle?.afterApply;
      return yield* wrapLifecycle(
        String(plan.id),
        "apply",
        Effect.gen(function* () {
          // Re-read under `wrap` so concurrent serialized applies see the latest persisted plan.
          const previous =
            lifecycle?.wrap === undefined
              ? preflightPrevious
              : yield* appliedPlans.resolveMutationPlan(plan.id);
          if (seed !== undefined && previous !== undefined)
            return yield* seedPreparationRefused(ctx.providerId, "This app already has an applied plan.");
          const physicalPlan = yield* transformPlan(plan);
          const previousPhysicalPlan = previous === undefined ? undefined : yield* transformPlan(previous);
          const completion = applyOptions.completionPlan ?? applyOptions.recordedPlan;
          const completionPlan = completion === undefined ? physicalPlan : yield* transformPlan(completion);
          if (physicalPlan !== plan) yield* validateVolumes(physicalPlan, "apply");
          if (completionPlan !== physicalPlan) yield* validateVolumes(completionPlan, "apply");
          const supplied = [
            plan,
            ...[applyOptions.completionPlan, applyOptions.recordedPlan].flatMap((candidate) =>
              candidate === undefined ? [] : [candidate],
            ),
          ];
          const { engine, adoptionReceipts } = yield* planState.ownership.prepare({
            plan: physicalPlan,
            previous: previousPhysicalPlan,
            previousRecord: previous,
            supplied,
          });
          const bringUpPlan = bringUp(physicalPlan, {
            adoptionReceipts,
            ...(applyOptions.executeReadinessAttempt === undefined
              ? {}
              : { executeReadinessAttempt: applyOptions.executeReadinessAttempt }),
            ...apiOptions,
            ...(ensureImage === undefined ? {} : { ensureImage }),
            ...(dialect.lifecycle === undefined ? {} : { dialect: dialect.lifecycle }),
            ...(dialect.retryCreateOnMissingImage === undefined
              ? {}
              : { retryCreateOnMissingImage: dialect.retryCreateOnMissingImage }),
            ...(dialect.startFailureRemediation === undefined
              ? {}
              : { startFailureRemediation: dialect.startFailureRemediation }),
            ctx,
            ...execHelper,
            platform,
            ...(options.daemonUrl === undefined ? {} : { daemonUrl: options.daemonUrl }),
            userDataRoot: effectiveUserDataRoot,
            ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
            ...(applyOptions.signal === undefined ? {} : { signal: applyOptions.signal }),
            ...(applyOptions.resolveServiceEnvironment === undefined
              ? {}
              : { resolveServiceEnvironment: applyOptions.resolveServiceEnvironment }),
            ...(applyOptions.resolveSecretFiles === undefined
              ? {}
              : { resolveSecretFiles: applyOptions.resolveSecretFiles }),
            reconcile: applyOptions.reconcile,
            onVolumeCreated: applyOptions.onVolumeCreated,
            ...(options.endpointNamespace === undefined
              ? {}
              : { endpointNamespace: options.endpointNamespace }),
            ...(planState.dataPlane === undefined ? {} : { locateVolume: planState.dataPlane.locateVolume }),
            continueHealthyDependency: applyOptions.continueHealthyDependency,
            activationServices: applyOptions.activationServices,
            completionPlan,
          });
          return yield* onStorage(
            engine,
            Effect.gen(function* () {
              const result = yield* bringUpPlan;
              if (seed === undefined) {
                yield* planState.removeOrphanedNetworks(physicalPlan, previousPhysicalPlan, engine);
                if (afterApply !== undefined) yield* afterApply(physicalPlan);
              }
              if (storage !== undefined && engine !== undefined) yield* storage.read([engine]);
              yield* rememberAppliedPlan(appliedPlans, plan, applyOptions, engine);
              return result;
            }),
          );
        }),
      );
    }),
    runEphemeralService: (target: EphemeralServiceTarget, command: CommandSpec) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const dataPlane = planState.dataPlane;
          if (dataPlane === undefined) return yield* Effect.fail(unavailable("runEphemeralService"));
          yield* validateVolumes(target.plan, "runEphemeralService");
          if (lifecycle?.prepareApplyPlan !== undefined) yield* lifecycle.prepareApplyPlan(target.plan);
          const engine = storage === undefined ? undefined : yield* verifyAppMutation(target);
          const { spec, create } = yield* onStorage(
            engine,
            prepareEphemeralServiceRun(
              yield* transformPlan(target.plan).pipe(
                Effect.tap((plan) =>
                  plan === target.plan ? Effect.void : validateVolumes(plan, "runEphemeralService"),
                ),
              ),
              { service: target.service, ...(target.user === undefined ? {} : { user: target.user }) },
              command,
              {
                ...apiOptions,
                ...(ensureImage === undefined ? {} : { ensureImage }),
                ...(dialect.lifecycle === undefined ? {} : { dialect: dialect.lifecycle }),
                ...(dialect.startFailureRemediation === undefined
                  ? {}
                  : { startFailureRemediation: dialect.startFailureRemediation }),
                ctx,
                ...execHelper,
                platform,
                userDataRoot: effectiveUserDataRoot,
                ...(target.resolveServiceEnvironment === undefined
                  ? {}
                  : { resolveServiceEnvironment: target.resolveServiceEnvironment }),
                ...(target.resolveSecretFiles === undefined
                  ? {}
                  : { resolveSecretFiles: target.resolveSecretFiles }),
                ...(target.onVolumeCreated === undefined ? {} : { onVolumeCreated: target.onVolumeCreated }),
                ...(options.endpointNamespace === undefined
                  ? {}
                  : { endpointNamespace: options.endpointNamespace }),
                locateVolume: dataPlane.locateVolume,
              },
            ),
          );
          const stream = dataPlane.runServiceStream(spec, create);
          return storage === undefined || engine === undefined ? stream : storage.bindStream(engine, stream);
        }),
      ),
    cleanupOwnedResources: planState.cleanupOwnedResources,
    listDataRootResources: dataRootResources
      .list(["container", "network"])
      .pipe(Effect.map(narrowDataRootResources)),
    removeDataRootResource: (resource, stillOrphaned) =>
      onSelectedStorage(dataRootResources.remove(resource, stillOrphaned)),
    bringDown: Effect.fn("RuntimeProvider.bringDown")(function* (
      target: Parameters<RuntimeProviderShape["bringDown"]>[0],
      bringDownOptions: Parameters<RuntimeProviderShape["bringDown"]>[1],
    ) {
      return yield* wrapLifecycle(
        String(target.app),
        "bringDown",
        Effect.gen(function* () {
          let plan: AppPlanBase | undefined;
          let recordedPlan: AppPlanBase | undefined;
          if (lifecycle?.resolveBringDownPlan !== undefined) {
            const resolved = yield* lifecycle.resolveBringDownPlan(target, planHelpers);
            plan =
              resolved.plan === undefined || target.plan === undefined
                ? resolved.plan
                : withAuthoredNetworksOf(resolved.plan, target.plan);
            recordedPlan = resolved.recordedPlan;
          } else {
            const previous = yield* appliedPlans.resolveMutationPlan(target.app);
            plan = target.plan ?? previous;
            recordedPlan = previous;
          }
          if (plan === undefined) return BRING_DOWN_NO_OP;
          return yield* bringDownResolved({
            app: target.app,
            plan,
            selectedPlan: target.plan,
            recordedPlan,
            options: bringDownOptions,
          });
        }),
      );
    }),
    bringDownObserved: (
      observed: Parameters<RuntimeProviderShape["bringDownObserved"]>[0],
      containers: Parameters<RuntimeProviderShape["bringDownObserved"]>[1],
    ) => {
      const afterBringDownObserved = lifecycle?.afterBringDownObserved;
      return wrapLifecycle(
        String(observed.app),
        "bringDownObserved",
        Effect.gen(function* () {
          const plan = yield* appliedPlans.resolveMutationPlan(observed.app);
          const engine = yield* planState.verifyStorage({
            app: observed.app,
            previous: plan,
            root: observed.appRoot,
            removal: containers === "remove" ? "observed" : undefined,
          });
          const outcome = yield* onStorage(
            engine,
            providerBringDown.observed({ observed, containers, plan, engine }),
          );
          if (afterBringDownObserved !== undefined) yield* afterBringDownObserved(observed);
          return outcome;
        }),
      );
    },
    logs: (
      target: Parameters<RuntimeProviderShape["logs"]>[0],
      logOptions: Parameters<RuntimeProviderShape["logs"]>[1],
    ) => {
      if (target.containerId !== undefined && api !== undefined)
        return containerConsoleLogs(api, ctx, target.containerId, target.service, {
          ...logOptions,
          sources: [],
        });
      return Stream.unwrap(
        appliedPlans.resolvePlan(target.app).pipe(
          Effect.map((recorded) => target.plan ?? recorded),
          Effect.map((plan) => {
            if (plan !== undefined) {
              const service = plan.services[target.service];
              return logs(plan, target, logOptions, {
                ...apiOptions,
                ctx,
                ...logSourceBinding.bind(
                  api,
                  service === undefined ? undefined : serviceContainerName(plan, service.name),
                ),
              });
            }
            return fallbackLogs(target, logOptions);
          }),
        ),
      );
    },
  } satisfies Pick<
    RuntimeProviderShape,
    | Exclude<keyof typeof resolvedOps, "exactVolumeTeardown">
    | "inspectResourceNames"
    | "buildArtifact"
    | "pullArtifact"
    | "findArtifact"
    | "removeArtifact"
    | "listArtifacts"
    | "adoptDataRoot"
    | "healthyDependencyContinuation"
    | "describeCreateConfig"
    | "previewApply"
    | "apply"
    | "runEphemeralService"
    | "cleanupOwnedResources"
    | "listDataRootResources"
    | "removeDataRootResource"
    | "bringDown"
    | "bringDownObserved"
    | "logs"
  > & { readonly exactVolumeTeardown: boolean };

  markSeedVolumePreparation(operations);
  return {
    capabilities,
    bringDownResolved,
    planState,
    operations,
  };
};

/** Inventory inspects are independent reads; bound how many reach the engine at once. */
const INVENTORY_INSPECT_CONCURRENCY = 8;

export interface ListAppliedPlanServicesOptions {
  readonly api?: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
  readonly providerId?: ProviderId;
  readonly loadPlans: Effect.Effect<ReadonlyArray<AppliedAppPlan>, ProviderError>;
  /** Probe `discoverLabeledContainers` on an empty list to surface daemon unavailability. */
  readonly probeWhenEmpty?: boolean;
}

export const makeAppliedPlanServiceList = (
  options: ListAppliedPlanServicesOptions,
): RuntimeProviderShape["list"] =>
  Effect.fn("RuntimeProvider.list")(function* (filter) {
    const allPlans = yield* options.loadPlans;
    const inspected = filter.app === undefined ? allPlans : allPlans.filter((plan) => plan.id === filter.app);
    const apiOptions = options.api === undefined ? {} : { api: options.api };
    const targets = inspected.flatMap((plan) =>
      Object.values(plan.services).map((service) => ({ plan, service })),
    );
    const snapshots = yield* Effect.forEach(
      targets,
      ({ plan, service }) =>
        inspect(plan, { app: plan.id, service: service.name }, { ...apiOptions, ctx: options.ctx }).pipe(
          // Inspected labels prove ownership; a row without a container keeps the plan's scratch identity.
          Effect.map((snapshot) => ({
            ...snapshot,
            appRoot: plan.root,
            ...(options.providerId === undefined ? {} : { providerId: options.providerId }),
            labels: snapshot.labels ?? scratchLabelsForPlan(plan),
          })),
        ),
      { concurrency: INVENTORY_INSPECT_CONCURRENCY },
    );

    if (filter.includeUnplanned !== true) {
      // Discovering only surfaces an unreachable engine; its rows are not reported.
      if (options.probeWhenEmpty === true && snapshots.length === 0) {
        yield* discoverLabeledContainers(options.api, options.ctx);
      }
      return snapshots;
    }

    // The engine filters by app far faster than it describes every container on the host.
    const discovered = yield* discoverLabeledContainers(options.api, options.ctx, filter.app);
    const merged = mergeDiscoveredContainers(snapshots, discovered, filter.includeScratch === true);
    const plannedIds = new Set(snapshots.flatMap((snapshot) => snapshot.containerId ?? []));
    const scoped =
      filter.app === undefined ? merged : merged.filter((snapshot) => snapshot.app === filter.app);
    return yield* Effect.forEach(
      scoped,
      (snapshot) => {
        const { containerId } = snapshot;
        return containerId === undefined || plannedIds.has(containerId)
          ? Effect.succeed(snapshot)
          : observeUnplannedContainer(options.api, options.ctx, { ...snapshot, containerId });
      },
      { concurrency: INVENTORY_INSPECT_CONCURRENCY },
    );
  });
