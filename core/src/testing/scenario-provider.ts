import { realpath } from "node:fs/promises";
import { makeAppliedPlanCache } from "@lando/container-runtime/applied-plan-cache";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { libpodLifecycleDialect } from "@lando/container-runtime/dialect";
import { VOLUME_INSTANCE_LABEL, scratchLabelsForPlan } from "@lando/container-runtime/labels";
import { forgetAppliedPlanUnlessKept, rememberAppliedPlan } from "@lando/container-runtime/provider-assembly";
import { describeServiceCreate } from "@lando/container-runtime/service-create-description";
import { CertificateAuthorityResolver } from "@lando/engine/plugins/certificate-authority-resolver";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { isPathWithin } from "@lando/paths";
import type { ScenarioProps } from "@lando/sdk/docs/components";
import { ProviderUnavailableError, ProxyApplyError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  type AppId,
  type AppPlanBase,
  type AppliedAppPlan,
  ProviderId,
} from "@lando/sdk/schema";
import {
  RouterService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
  UrlScanner,
} from "@lando/sdk/services";
import {
  makeMintingCertificateAuthority,
  makeTestRouterService,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
  makeTestUrlScanner,
} from "@lando/sdk/test";
import { Effect, Layer, Ref } from "effect";

const canonicalPath = (path: string): Effect.Effect<string> =>
  Effect.tryPromise(() => realpath(path)).pipe(
    Effect.catch(() =>
      Effect.logDebug("scenario-provider canonicalPath falling back to lexical path").pipe(
        Effect.annotateLogs({ path }),
        Effect.as(path),
      ),
    ),
  );

const planAppRoot = (plan: AppPlanBase): string => plan.identity?.appRoot ?? plan.root;

const appliedPlanStateRoot = AbsolutePath.make("/lando-scenario-provider-state");

/**
 * A scenario's own runtime provider and registry. The provider keeps its own in-memory data
 * plane, and applied plans go through the same applied-state store real providers persist to,
 * so later commands read the encoded, hook-free record rather than the object that was applied.
 */
export const makeScenarioProvider = (
  faults: ScenarioProps["faults"] = [],
  projectUserMapping?: ScenarioProps["projectUserMapping"],
) => {
  const testProvider = makeTestRuntimeProvider({
    // Default-layer scenarios must carry the same provable volume labels a real provider stamps,
    // with the instance label equal to the double's own generation.
    volumeLabels: (plan, store, generation) => ({
      ...volumeCreationLabels(plan, store),
      [VOLUME_INSTANCE_LABEL]: generation,
    }),
  });
  const stateStore = makeTestStateStore().service;
  const idleFault = faults.includes("provider.idle-when-stopped");
  // `settling`: a stop left no running container; the next status or runtime observation reports idle.
  const runtime = Ref.makeUnsafe<"awake" | "settling" | "idle">("awake");
  const wake = Ref.set(runtime, "awake");
  const settleIdle = (app: AppId) =>
    testProvider
      .list({ includeUnplanned: true, includeScratch: true })
      .pipe(
        Effect.flatMap((services) =>
          services.some((service) => service.app === app && service.status === "running")
            ? Effect.void
            : Ref.update(runtime, (state) => (state === "awake" ? "settling" : state)),
        ),
      );
  const consumeIdle = Ref.modify(runtime, (state) =>
    state === "awake" ? [false, state] : [true, "idle" as const],
  );
  const appliedState: PluginStateStore = {
    open: (spec) => stateStore.open({ ...spec, root: { path: appliedPlanStateRoot } }),
    withLock: (key, body) => stateStore.withLock(key, body),
  };
  const store = makeAppliedPlanStore({ providerId: "lando", layout: "record" });
  const appliedPlanCache = makeAppliedPlanCache({
    providerId: ProviderId.make(testProvider.id),
    providerName: "scenario",
    appliedPlanState: appliedState,
    load: (state, appId) => store.loadAppliedPlanStrict(state, appId),
    persist: (state, plan) => store.persistAppliedPlan(state, plan),
    remove: (state, appId) => store.removeAppliedPlan(state, appId),
  });
  const appliedPlans = store.listAppliedPlans(appliedState).pipe(
    Effect.map((inventory) => inventory.plans),
    Effect.orDie,
  );
  const resolvePlan = (root: string) =>
    Effect.all([canonicalPath(root), appliedPlans]).pipe(
      Effect.map(
        ([canonical, plans]) =>
          plans
            .filter((plan) => isPathWithin(planAppRoot(plan), canonical))
            .sort((left, right) => planAppRoot(right).length - planAppRoot(left).length)[0],
      ),
    );
  const resolveExactPlan = (root: string) =>
    Effect.all([canonicalPath(root), appliedPlans]).pipe(
      Effect.map(([canonical, plans]) => plans.find((plan) => planAppRoot(plan) === canonical)),
    );
  const provider: RuntimeProviderShape = {
    ...testProvider,
    // Guides show resource limits, GPU requests, stop settings, and logging drivers, so the
    // scenario provider realizes those knobs too.
    capabilities: {
      ...testProvider.capabilities,
      artifactBuild: true,
      ...(faults.includes("provider.no-log-files") ? { serviceLogSources: false } : {}),
      ...(faults.includes("provider.slow-app-mounts")
        ? { bindMountPerformance: "slow", fileSyncTargets: "prepared-volume" }
        : {}),
      ...(projectUserMapping === undefined
        ? {}
        : { projectUserMapping, bindOwnership: "root-is-host-user" as const }),
      composeKnobs: {
        supported: [
          ...(testProvider.capabilities.composeKnobs?.supported ?? []),
          "cap_drop",
          "group_add",
          "read_only",
          "security_opt",
          "sysctls",
          "deploy.resources",
          "gpus",
          "stop_signal",
          "stop_grace_period",
          "logging",
        ],
      },
    },
    appliedPlans,
    // The default `lando` provider speaks libpod; guides read its create requests through the same lowering.
    describeCreateConfig: (plan, service) => describeServiceCreate(plan, service, libpodLifecycleDialect),
    apply: (plan, options) => {
      const effect = testProvider
        .apply(plan, options)
        .pipe(Effect.tap(() => rememberAppliedPlan(appliedPlanCache, plan, options)));
      return idleFault ? effect.pipe(Effect.tap(() => wake)) : effect;
    },
    bringDown: (target, options) => {
      const effect = testProvider
        .bringDown(target, options)
        .pipe(Effect.tap(() => forgetAppliedPlanUnlessKept(appliedPlanCache, target.app, options)));
      return idleFault ? effect.pipe(Effect.tap(() => settleIdle(target.app))) : effect;
    },
    ...(idleFault
      ? {
          bringDownObserved: (observed, containers) =>
            testProvider
              .bringDownObserved(observed, containers)
              .pipe(Effect.tap(() => settleIdle(observed.app))),
          ensureReady: wake,
          getStatus: consumeIdle.pipe(
            Effect.flatMap((isIdle) =>
              isIdle
                ? Effect.succeed({ state: "idle" as const, message: "idle (starts on demand)" })
                : testProvider.getStatus,
            ),
          ),
          list: (filter) =>
            Ref.get(runtime).pipe(
              Effect.flatMap((state) =>
                state === "idle"
                  ? Effect.fail(
                      new ProviderUnavailableError({
                        providerId: testProvider.id,
                        operation: "list",
                        message: "The scenario provider is idle; its containers are not being listed.",
                        remediation: "Run `lando start` to start the app again.",
                      }),
                    )
                  : testProvider.list(filter),
              ),
            ),
        }
      : {}),
  };
  const runtimeSnapshot = (
    plans: ReadonlyArray<AppliedAppPlan>,
    services: ReadonlyArray<ServiceRuntimeInfo>,
    state: "running" | "idle",
  ) => [
    {
      providerId: ProviderId.make(provider.id),
      runtimeObservation: { state },
      appliedPlans: plans,
      services: services.map((service) => {
        const plan = plans.find((plan) => plan.id === service.app && planAppRoot(plan) === service.appRoot);
        return {
          ...service,
          // The modeled provider creates no native bind mounts; its applied plans still protect copies.
          mounts: { status: "present" as const, mounts: [] },
          ...(plan === undefined ? {} : { labels: { ...service.labels, ...scratchLabelsForPlan(plan) } }),
        };
      }),
      volumes: [],
    },
  ];
  const registry = makeTestRuntimeProviderRegistry({
    readAppliedPlanStrict: ({ id }) => store.loadAppliedPlanStrict(appliedState, id),
    appliedStateInventory: () => store.listAppliedPlans(appliedState),
    observeRuntime: idleFault
      ? Effect.gen(function* () {
          const isIdle = yield* consumeIdle;
          const plans = yield* appliedPlans;
          if (isIdle) return runtimeSnapshot(plans, [], "idle");
          const services = yield* provider.list({ includeUnplanned: true, includeScratch: true });
          return runtimeSnapshot(plans, services, "running");
        })
      : Effect.all({
          appliedPlans,
          services: provider.list({ includeUnplanned: true, includeScratch: true }),
        }).pipe(
          Effect.map(({ appliedPlans: plans, services }) => runtimeSnapshot(plans, services, "running")),
        ),
    appliedPlansFor: (root) =>
      resolveExactPlan(root).pipe(Effect.map((plan) => (plan === undefined ? [] : [plan]))),
    resolveAppliedPlan: (root, _app, lookup) =>
      lookup === "exact" ? resolveExactPlan(root) : resolvePlan(root),
    list: Effect.succeed([ProviderId.make(provider.id)]),
    select: (target) =>
      Effect.succeed({
        ...provider,
        id: typeof target === "string" ? target : (target?.provider ?? provider.id),
      }),
  });
  // Routes go to an in-memory stand-in for the default Traefik router: the scenario has no
  // containers for a real proxy to reach, and nothing listens on the routed URLs, so the post-start
  // scan has no host to probe. The CA resolver uses an in-memory `mkcert` authority to match
  // the planner's platform default without downloading or trusting a host tool.
  const router = makeTestRouterService();
  const certificateAuthority = makeMintingCertificateAuthority({ id: "mkcert" });
  const hostServices = Layer.mergeAll(
    Layer.succeed(
      RouterService,
      RouterService.of({
        ...router,
        id: "traefik",
        applyRoutes: faults.includes("router.apply-routes")
          ? (_routes, owner) =>
              Effect.fail(
                new ProxyApplyError({
                  app: owner.id,
                  proxyId: "traefik",
                  message: "Scenario injected a route publication failure.",
                  remediation: "Retry with a working router.",
                }),
              )
          : router.applyRoutes,
      }),
    ),
    Layer.succeed(UrlScanner, UrlScanner.of(makeTestUrlScanner())),
    Layer.succeed(
      CertificateAuthorityResolver,
      CertificateAuthorityResolver.of({
        selectedId: certificateAuthority.id,
        resolve: Effect.succeed(certificateAuthority),
      }),
    ),
  );
  return { layer: Layer.succeed(RuntimeProviderRegistry, registry), hostServices, provider, appliedPlans };
};
