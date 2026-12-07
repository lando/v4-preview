import { expect, test } from "bun:test";
import { SCRATCH_LABEL } from "@lando/container-runtime/labels";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer } from "effect";
import { scopeRuntimeSnapshot } from "../../src/operations/data-root-scope.ts";
import { observeHostInventory } from "../../src/operations/host-inventory.ts";
import { deriveRunningTargets } from "../../src/operations/running-inventory.ts";
import { TeardownProvider } from "../../src/providers/app-placement.ts";
import { observeProviderRuntime } from "../../src/providers/applied-state-resolution.ts";

test("selects scratch containers with uncertain status and skips terminal containers", () => {
  const providerId = ProviderId.make("lando");
  const services: ServiceRuntimeInfo[] = (["unknown", "removing", "exited", "dead", "absent"] as const).map(
    (status) => ({
      app: AppId.make(`scratch-${status}`),
      appRoot: AbsolutePath.make(`/scratch/${status}`),
      service: ServiceName.make("web"),
      providerId,
      status,
      labels: { [SCRATCH_LABEL]: "TRUE" },
      publications: { status: "unknown" },
    }),
  );
  const result = deriveRunningTargets(
    [{ providerId, runtimeObservation: { state: "running" }, appliedPlans: [], services, volumes: [] }],
    [],
  );
  expect([...result.scratchObserved.keys()]).toEqual(["scratch-unknown", "scratch-removing"]);
  expect([...result.userTargets]).toEqual([]);
  expect(result.failures).toEqual([]);
});

test("poweroff inventory keeps only the native container proved by an adoption receipt", () => {
  const dataRoot = "/running/data";
  const appRoot = AbsolutePath.make("/running/app");
  const providerId = ProviderId.make("lando");
  const app = AppId.make("app");
  const web = ServiceName.make("web");
  const plan = {
    id: app,
    name: "app",
    slug: "app",
    root: appRoot,
    identity: { appRoot, ownerKey: "owner" },
    provider: providerId,
    services: { [String(web)]: {} as never },
    routes: [],
    stores: [],
    fileSync: [],
    extensions: {},
    metadata: { resolvedAt: DateTime.makeUnsafe("2026-09-16T00:00:00Z"), source: "test", runtime: 4 },
  } satisfies AppPlan;
  const unlabeled = {
    app,
    appRoot,
    service: web,
    providerId,
    status: "running" as const,
    publications: { status: "unknown" as const },
    containerId: "running-web",
    nativeName: "legacy-web",
  };
  const foreign = {
    ...unlabeled,
    containerId: "foreign-web",
    labels: { [LANDO_DATA_ROOT_LABEL]: "/running/foreign" },
  };
  const scoped = scopeRuntimeSnapshot(
    {
      providerId,
      runtimeObservation: { state: "running" as const },
      appliedPlans: [plan],
      services: [unlabeled, foreign],
      volumes: [],
    },
    dataRoot,
    [
      {
        kind: "container",
        nativeName: "legacy-web",
        nativeId: "running-web",
        appRoot,
        appId: app,
        providerId,
        dataRoot,
      },
    ],
  );
  expect(scoped.services.map((service) => service.containerId)).toEqual(["running-web"]);
  const targets = deriveRunningTargets([scoped], []);
  expect([...targets.userTargets.values()].map((target) => String(target.appRoot))).toEqual([
    String(appRoot),
  ]);
});

const observedApp = (provider: string, containerId: string): ServiceRuntimeInfo => ({
  app: AppId.make("app"),
  appRoot: AbsolutePath.make("/running/app"),
  service: ServiceName.make("web"),
  providerId: ProviderId.make(provider),
  status: "running",
  containerId,
  publications: { status: "unknown" as const },
});

const appliedApp = (provider: string): AppPlan => {
  const appRoot = AbsolutePath.make("/running/app");
  return {
    id: AppId.make("app"),
    name: "app",
    slug: "app",
    root: appRoot,
    identity: { appRoot, ownerKey: "owner", dataRoot: AbsolutePath.make("/running/data") },
    provider: ProviderId.make(provider),
    services: {},
    routes: [],
    stores: [],
    fileSync: [],
    extensions: {},
    metadata: { resolvedAt: DateTime.makeUnsafe("2026-09-16T00:00:00Z"), source: "test", runtime: 4 },
  };
};

test("an app two providers see on one engine has one target, for the provider that holds its plan", () => {
  const docker = ProviderId.make("docker");
  const podman = ProviderId.make("podman");
  const result = deriveRunningTargets(
    [
      {
        providerId: docker,
        runtimeObservation: { state: "running" },
        appliedPlans: [],
        services: [observedApp("docker", "shared-web")],
        volumes: [],
      },
      {
        providerId: podman,
        runtimeObservation: { state: "running" },
        appliedPlans: [appliedApp("podman")],
        services: [observedApp("podman", "shared-web")],
        volumes: [],
      },
    ],
    [],
  );
  expect([...result.userTargets.values()]).toEqual([
    { providerId: podman, appRoot: AbsolutePath.make("/running/app"), appId: AppId.make("app") },
  ]);
});

test("an app at one root on two engines keeps a target per engine", () => {
  const result = deriveRunningTargets(
    [
      {
        providerId: ProviderId.make("docker"),
        runtimeObservation: { state: "running" },
        appliedPlans: [],
        services: [observedApp("docker", "docker-web")],
        volumes: [],
      },
      {
        providerId: ProviderId.make("podman"),
        runtimeObservation: { state: "running" },
        appliedPlans: [appliedApp("podman")],
        services: [observedApp("podman", "podman-web")],
        volumes: [],
      },
    ],
    [],
  );
  expect([...result.userTargets.values()].map((target) => String(target.providerId))).toEqual([
    "docker",
    "podman",
  ]);
});

test("observeHostInventory surfaces exact getStatus failure instead of unobservedRuntimeError when runtimeStatus fails", async () => {
  const providerId = ProviderId.make("docker");
  const statusFailure = new ProviderUnavailableError({
    providerId: "docker",
    operation: "getStatus",
    message: "Docker daemon socket /var/run/docker.sock permission denied.",
    remediation: "Fix Docker socket permissions and retry.",
  });
  const plan = appliedApp("docker");
  const failingProvider = {
    ...makeTestRuntimeProvider(),
    id: providerId,
    appliedPlans: Effect.succeed([plan]),
    getStatus: Effect.fail(statusFailure),
    runtimeStatus: Effect.fail(statusFailure),
    isAvailable: Effect.fail(statusFailure),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedStateInventory: () => Effect.succeed({ plans: [plan], unreadable: [] }),
    select: () => Effect.succeed(failingProvider),
    observeRuntime: observeProviderRuntime([failingProvider]),
  });

  const inventory = await Effect.runPromise(
    observeHostInventory({ retryCommand: "lando poweroff" }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(RuntimeProviderRegistry, registry),
          Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/running/data" })),
        ),
      ),
    ),
  );

  expect(inventory.unobservedHoldingsFailures).toEqual([
    {
      kind: "user",
      appId: "docker",
      appRoot: "",
      providerId: "docker",
      error: statusFailure,
    },
  ]);
});

test("observeHostInventory probes installed providers concurrently while preserving providerIds order", async () => {
  const firstId = ProviderId.make("podman");
  const secondId = ProviderId.make("docker");
  let arrived = 0;
  let releaseBarrier: (() => void) | undefined;
  const bothArrived = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([firstId, secondId]),
    appliedStateInventory: (id) =>
      Effect.promise(async () => {
        arrived += 1;
        if (arrived === 2) releaseBarrier?.();
        await bothArrived;
        return { plans: [appliedApp(String(id))], unreadable: [] };
      }),
    observeRuntime: Effect.map(TeardownProvider, (id) => {
      if (id === undefined) return [];
      return [
        {
          providerId: id,
          runtimeObservation: { state: "idle" as const },
          appliedPlans: [],
          services: [],
          volumes: [],
        },
      ];
    }),
  });

  const inventory = await Effect.runPromise(
    observeHostInventory({ retryCommand: "lando list" }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(RuntimeProviderRegistry, registry),
          Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/running/data" })),
        ),
      ),
    ),
  );

  expect(inventory.providerIds).toEqual([firstId, secondId]);
  expect(inventory.appliedPlans.map((plan) => String(plan.provider))).toEqual(["podman", "docker"]);
  expect(inventory.idleProviderIds).toEqual([firstId, secondId]);
});
