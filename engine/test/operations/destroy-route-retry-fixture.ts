import { expect } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { AbsolutePath, AppId, ServiceName, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import {
  RouterService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect, Layer } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { type GlobalDestroyOptions, globalDestroy } from "../../src/operations/global-destroy.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { globalTeardownHarness } from "../../src/testing/global-teardown.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { routeRetryNative } from "./destroy-route-retry-native.ts";
import { observedRouteRetryOrphan, routeRetryRouter } from "./destroy-route-retry-router.ts";
import { makeHarness, plan as userPlan } from "./start-progress-topology-support.ts";

type Evidence =
  | "foreign applied"
  | "foreign inventory"
  | "mixed inventory"
  | "mixed orphan"
  | "mixed applied"
  | "foreign applied with connected sibling"
  | "foreign applied with connected inventory";

type FixtureOptions = {
  readonly kind: "user" | "global";
  readonly evidence: Evidence;
  readonly connectedData?: boolean;
};

const routeRetryFixture = async (base: string, { kind, evidence, connectedData }: FixtureOptions) => {
  const foreignPlanWithConnectedInventory = evidence === "foreign applied with connected inventory";
  const siblingInventory = evidence === "foreign applied with connected sibling";
  const foreignApplied =
    evidence === "foreign applied" || foreignPlanWithConnectedInventory || siblingInventory;
  const mixed = evidence !== "foreign applied" && evidence !== "foreign inventory";
  const observedOrphan = evidence === "mixed orphan";
  const connectedApplied = evidence === "mixed applied";
  const root = AbsolutePath.make(join(base, kind === "global" ? "global" : "app"));
  await mkdir(root);
  const id = AppId.make(kind === "global" ? "global" : "app");
  const providerId = userPlan.provider;
  const serviceName = ServiceName.make("web");
  const ownerKey = appIdentityKey("owner", root);
  const plan = makeAppPlanFixture({
    root,
    id,
    provider: providerId,
    identity: { appRoot: root, ownerKey },
    services: {},
    stores: [{ name: "data", kind: "data", scope: "app" }],
  });
  const original = podmanStorage("unix:///fixture.sock").identity;
  const replacement = podmanStorage(original.endpoint, true).identity;
  const drift = {
    endpoint: original.endpoint,
    fingerprint: `podman-storage-v1:${engineIdentityFor(["third fixture store"], original.endpoint).fingerprint}`,
  };
  let current = replacement;
  const state = makeTestStateStore();
  const plugin = makePluginStateStore(state.service, root, {
    enforce: async () => undefined,
    verify: async () => undefined,
  });
  const store = makeResourceOwnershipStore(providerId, plugin, original, {});
  const connected = makeResourceOwnershipStore(providerId, plugin, replacement, {});
  let applied =
    foreignApplied || connectedApplied
      ? appliedPlanRecord({ ...plan, engineIdentity: connectedApplied ? replacement : original })
      : undefined;
  if (!foreignApplied || mixed) await Effect.runPromise(store.prepare(plan));
  const connectedPlan = {
    ...plan,
    ...(siblingInventory ? { id: AppId.make("sibling"), slug: "sibling" } : {}),
    services: { [serviceName]: makeServicePlanFixture({ name: serviceName, provider: providerId }) },
    stores: connectedData === true ? plan.stores : [],
  };
  if (mixed) await Effect.runPromise(connected.prepare(connectedPlan));

  const noNativeCleanup = () => Effect.die("fixture has no native resources to mutate");
  const native = routeRetryNative(
    connectedPlan,
    serviceName,
    evidence === "mixed inventory" || foreignPlanWithConnectedInventory || siblingInventory,
  );
  let observed: ServiceRuntimeInfo | undefined = observedOrphan
    ? observedRouteRetryOrphan({ plan, service: serviceName, dataRoot: base })
    : undefined;
  const providerOverrides = {
    readEngineIdentity: Effect.sync(() => current),
    list: () => Effect.sync(() => (observed === undefined ? [] : [observed])),
    listVolumes: () => Effect.succeed([]),
    bringDown: connectedApplied
      ? (_target, options) =>
          Effect.sync(() => {
            if (options.removeState !== false) applied = undefined;
            return { kind: "removed", containers: [], volumesRemoved: { data: 0, cache: 0 } };
          })
      : noNativeCleanup,
    bringDownObserved: observedOrphan
      ? (target) =>
          Effect.sync(() => {
            expect(target.containerId).toBe(observed?.containerId);
            observed = undefined;
            return { service: target.service, action: "removed" };
          })
      : noNativeCleanup,
    cleanupOwnedResources: mixed ? native.cleanup(connected) : noNativeCleanup,
    removeVolume: noNativeCleanup,
  } satisfies Partial<RuntimeProviderShape>;
  const currentPlans = Effect.sync(() => (applied === undefined ? [] : [applied]));
  const summary = () => store.summary(root);
  const user = makeHarness({
    plannedApp: { ...userPlan, id, root, identity: { appRoot: root, ownerKey }, services: {} },
    appliedPlans: [],
    stateStore: state,
    providerOverrides,
    resourceOwnership: summary,
    resolveTeardownEvidence: (root, app) =>
      resolveTeardownEvidence(
        root,
        [
          {
            ...TestRuntimeProvider,
            ...providerOverrides,
            id: providerId,
            isAvailable: Effect.succeed(true),
            runtimeOnline: Effect.succeed(true),
            appliedStateInventory: currentPlans.pipe(Effect.map((plans) => ({ plans, unreadable: [] }))),
            canCleanupOwnedResources: Effect.succeed(true),
            requiresStorageMarker: Effect.succeed(true),
            ownershipGroups: (root) => store.load(root).pipe(Effect.map((value) => value?.groups)),
            resourceOwnership: summary,
          },
        ],
        app,
      ),
  });
  const global = await globalTeardownHarness(base);
  const routing = routeRetryRouter({
    ownerKey,
    mixed: mixed && !siblingInventory,
    checkReconciliation: () => expect(applied).toBeUndefined(),
  });
  let driftOnWithdrawal = false;
  const router = Layer.succeed(RouterService, {
    ...routing.service,
    removeRoutes: (owner) =>
      routing.service.removeRoutes(owner).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (driftOnWithdrawal) current = drift;
          }),
        ),
      ),
  });
  const records = Layer.succeed(EngineRecords, {
    groups: () => store.load(root).pipe(Effect.map((inventory) => inventory?.groups)),
    forget: ({ current, root, appIds }) =>
      makeResourceOwnershipStore(providerId, plugin, current, {}).forgetUnverifiedStorageRecords(
        root,
        appIds,
      ),
    observe: Effect.die("not used"),
  });
  const registryLayer = Layer.effect(
    RuntimeProviderRegistry,
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const provider = yield* registry.select(providerId);
      return makeTestRuntimeProviderRegistry({
        base: registry,
        appliedPlansFor: () => currentPlans,
        select: () => Effect.succeed({ ...provider, ...providerOverrides }),
        readAppliedPlanStrict: () => Effect.sync(() => applied),
        pruneAppliedPlan: () =>
          Effect.sync(() => {
            applied = undefined;
            return { status: "removed" };
          }),
        resourceOwnership: summary,
      });
    }),
  ).pipe(Layer.provideMerge(kind === "user" ? user.layer : Layer.merge(user.layer, global.layer)));
  const layers = Layer.mergeAll(registryLayer, router, records);
  const run = (options: Pick<GlobalDestroyOptions, "volumes" | "purge"> = {}) =>
    kind === "user"
      ? Effect.runPromise(
          withResolvedCwd(
            root,
            destroyApp({
              providerId,
              yes: true,
              volumes: options.volumes === true,
              purgeSnapshots: options.purge === true,
            }),
          ).pipe(Effect.provide(layers), Effect.result),
        )
      : Effect.runPromise(
          globalDestroy({ providerId, ...options }).pipe(Effect.provide(layers), Effect.result),
        );
  const holdings = async () => ({
    applied: applied?.engineIdentity?.fingerprint,
    orphan: observed !== undefined,
    engines:
      (await Effect.runPromise(store.load(root)))?.groups.map(({ engine }) => engine?.fingerprint).sort() ??
      [],
  });
  const driftDuringWithdrawal = (enabled: boolean) => {
    driftOnWithdrawal = enabled;
    if (!enabled) current = replacement;
  };
  return {
    run,
    holdings,
    routing,
    original,
    replacement,
    native,
    serviceName,
    driftDuringWithdrawal,
  };
};

export const withRouteRetryFixture = async (
  options: FixtureOptions,
  use: (fixture: Awaited<ReturnType<typeof routeRetryFixture>>) => Promise<void>,
) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-route-retry-")));
  try {
    await use(await routeRetryFixture(base, options));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};
