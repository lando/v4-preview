import { join } from "node:path";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { AbsolutePath, AppId, ProviderId, ServiceName, planAppIdentity } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect, Layer } from "effect";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

export type WorkerTeardownTopology =
  | {
      readonly scope: "scoped";
      readonly evidence: "inventory" | "foreign-orphan" | "mixed-orphans";
      readonly docker?: never;
    }
  | {
      readonly scope: "unscoped";
      readonly evidence: "mixed-orphans";
      readonly docker?: "inventory" | "orphan";
    };

export const makeWorkerTeardownFixture = async (topology: WorkerTeardownTopology) => {
  const { scope, evidence, docker: dockerEvidence } = topology;
  const mixed = evidence === "mixed-orphans";
  const state = makeTestStateStore();
  const original = podmanStorage("unix:///run/podman.sock").identity;
  const replacement = podmanStorage(original.endpoint, true).identity;
  const pluginState = makePluginStateStore(state.service, plan.root, {
    enforce: async () => undefined,
    verify: async () => undefined,
  });
  const store = makeResourceOwnershipStore(plan.provider, pluginState, original, {});
  const localStore = makeResourceOwnershipStore(plan.provider, pluginState, replacement, {});
  const dockerId = ProviderId.make("docker");
  const dockerStore = makeResourceOwnershipStore(
    dockerId,
    makePluginStateStore(state.service, AbsolutePath.make(join(plan.root, "docker-state")), {
      enforce: async () => undefined,
      verify: async () => undefined,
    }),
  );
  const dockerVolumes = new Set(["docker-data"]);
  const dockerOrphan = {
    app: plan.id,
    appRoot: plan.root,
    providerId: dockerId,
    service: ServiceName.make("docker-web"),
    status: "exited" as const,
    containerId: "docker-orphan",
    publications: { status: "unknown" as const },
    labels: {
      "dev.lando.app": plan.id,
      "dev.lando.app-root": plan.root,
      "dev.lando.provider": dockerId,
      "dev.lando.service": "docker-web",
    },
  };
  const dockerContainers = new Set(dockerEvidence === "orphan" ? [dockerOrphan.containerId] : []);
  const docker = {
    ...makeTestRuntimeProvider(),
    id: dockerId,
    list: () => Effect.sync(() => (dockerContainers.has(dockerOrphan.containerId) ? [dockerOrphan] : [])),
    bringDownObserved: ({ service, containerId }: ServiceRuntimeInfo) =>
      Effect.sync(() =>
        containerId !== undefined && dockerContainers.delete(containerId)
          ? { service, containerId, action: "removed" as const }
          : { service, action: "absent" as const },
      ),
    canCleanupOwnedResources: Effect.succeed(true),
    resourceOwnership: dockerStore.summary,
    cleanupOwnedResources: (root: AbsolutePath, { appIds }: { readonly appIds?: readonly AppId[] }) =>
      Effect.gen(function* () {
        const groups = (yield* dockerStore.load(root))?.groups ?? [];
        const resources = groups.flatMap((group) => group.resources);
        let removed = 0;
        for (const resource of resources) {
          if (!appIds?.includes(resource.appId)) continue;
          if (resource.kind === "volume" && dockerVolumes.delete(resource.nativeName)) removed += 1;
          yield* dockerStore.retire(root, resource);
        }
        return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: { data: removed, cache: 0 } };
      }),
  };
  const localApp = AppId.make("local-app");
  await Effect.runPromise(
    store.prepare({ ...plan, services: {}, stores: [{ name: "data", scope: "app", kind: "data" }] }),
  );
  if (dockerEvidence !== undefined)
    await Effect.runPromise(
      dockerStore.prepare({
        ...plan,
        provider: dockerId,
        services: {},
        stores: [{ name: "docker-data", scope: "app", kind: "data" }],
      }),
    );
  if (mixed)
    await Effect.runPromise(
      localStore.prepare({
        ...plan,
        id: localApp,
        identity: { ...planAppIdentity(plan), dataName: "local-app" },
        services: {},
        stores: [{ name: "local-data", scope: "app", kind: "data" }],
      }),
    );
  const volume = {
    ref: { app: plan.id, store: "data", scope: "app" as const },
    identity: {
      coordinationKey: JSON.stringify(["endpoint:test", "orphan--data"]),
      nativeName: "orphan--data",
      generation: "gen-1",
      ownerRoot: plan.root,
      origin: "created" as const,
    },
  };
  const container = {
    app: plan.id,
    appRoot: plan.root,
    providerId: plan.provider,
    service: ServiceName.make("web"),
    status: "exited" as const,
    containerId: "replacement-container",
    publications: { status: "unknown" as const },
  };
  const ownership = {
    appRoot: plan.root,
    ownerKey: planAppIdentity(plan).ownerKey,
    providerId: plan.provider,
    appIds: mixed ? [plan.id, localApp] : [plan.id],
  };
  const localVolume = {
    ref: { app: localApp, store: "local-data", scope: "app" as const },
    identity: { ...volume.identity, coordinationKey: "local-data", nativeName: "local-data" },
  };
  const nativeRemovals: string[] = [];
  const observed = { nativeRemovals, imageReads: 0, routesWithdrawn: false };
  const harness = makeHarness({
    onRemoveRoutes: () => {
      observed.routesWithdrawn = true;
    },
    stateStore: state,
    appliedPlans: [],
    resourceOwnership: () => store.summary(plan.root),
    resolveTeardownEvidence: () => {
      if (evidence === "inventory") return Effect.succeed({ kind: "owned" as const, ownership: [ownership] });
      return Effect.succeed({
        kind: "orphans",
        ownership: [ownership],
        groups: [
          {
            appId: plan.id,
            providerId: plan.provider,
            services: scope === "unscoped" ? [] : [container],
            volumes: [volume],
          },
          ...(mixed
            ? [{ appId: localApp, providerId: plan.provider, services: [], volumes: [localVolume] }]
            : []),
        ],
      });
    },
    providerOverrides: {
      ...(dockerEvidence === undefined ? {} : { list: () => Effect.succeed([]) }),
      readEngineIdentity: Effect.succeed(replacement),
      bringDown: () => Effect.die("an unrecorded handle does not authorize planful teardown"),
      bringDownObserved: () =>
        Effect.sync(() => {
          observed.nativeRemovals.push("container");
          return { service: container.service, containerId: container.containerId, action: "removed" };
        }),
      removeVolume: ({ store }) =>
        Effect.sync(() => {
          observed.nativeRemovals.push(store);
          return { outcome: "removed" };
        }),
      cleanupOwnedResources: (_root, { appIds }) =>
        store.load(plan.root).pipe(
          Effect.map((inventory) => {
            observed.nativeRemovals.push("networks");
            const skipped = [];
            for (const group of inventory?.groups ?? []) {
              for (const resource of group.resources) {
                if (!appIds?.includes(resource.appId) || resource.kind !== "volume") continue;
                if (group.engine?.fingerprint === replacement.fingerprint)
                  observed.nativeRemovals.push(`inventory:${resource.appId}`);
                else
                  skipped.push({
                    appId: resource.appId,
                    kind: resource.kind,
                    resource: resource.nativeName,
                    reason: "foreign inventory",
                  });
              }
            }
            return {
              servicesRemoved: [],
              networksRemoved: 1,
              volumesRemoved: { data: 0, cache: 0 },
              skipped,
            };
          }),
        ),
      listArtifacts: () =>
        Effect.sync(() => {
          observed.imageReads += 1;
          return [];
        }),
    },
  });
  const records = Layer.succeed(EngineRecords, {
    groups: (providerId, root) =>
      (providerId === dockerId ? dockerStore : store)
        .load(root)
        .pipe(Effect.map((inventory) => inventory?.groups)),
    forget: ({ current, root, appIds }) =>
      makeResourceOwnershipStore(plan.provider, pluginState, current, {}).forgetUnverifiedStorageRecords(
        root,
        appIds,
      ),
    observe: Effect.die("not used"),
  });

  return {
    layer: Layer.merge(harness.layer, records),
    harness,
    state,
    ownerKey: ownership.ownerKey,
    service: container.service,
    localApp,
    original,
    replacement,
    store,
    docker: {
      provider: docker,
      store: dockerStore,
      orphan: dockerOrphan,
      containers: dockerContainers,
      volumes: dockerVolumes,
    },
    observed,
  };
};
