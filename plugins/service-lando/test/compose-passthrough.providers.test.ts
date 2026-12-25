import { describe, expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import {
  type LandofileShape,
  PortablePath,
  ProviderId,
  ServiceName,
  serviceAppMount,
} from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { services } from "../src/index.ts";
import { compileTestLandofile } from "./support/compiled-landofile.ts";

const providerLandoCapabilities = {
  artifactBuild: true,
  artifactPull: true,
  buildSecrets: true,
  buildSsh: true,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "native",
  hostReachability: "native",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "native",
  routeProvider: true,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "native",
  providerExtensions: ["compose", "labels", "registryCredentials"],
} as const;

const registryLayer = Layer.merge(services, PluginRegistryLayer.layer);

const planFor = (landofile: LandofileShape, provider: "lando" | "docker") =>
  Effect.runPromise(
    planWithCapabilities(
      compileTestLandofile({ ...landofile, provider: ProviderId.make(provider) }),
      providerLandoCapabilities,
    ).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(registryLayer),
    ),
  );

const composeLandofile: LandofileShape = {
  name: "composeapp",
  runtime: 4,
  services: {
    [ServiceName.make("worker")]: {
      type: "compose",
      home: false,
      image: "ghcr.io/example/worker:latest",
      ports: [{ target: 9000, published: 9000, protocol: "tcp" }],
      volumes: [{ type: "volume", source: "worker-state", target: "/var/state", readOnly: false }],
      environment: { WORKER_ENV: "prod" },
      providers: {
        lando: { labels: { "com.example.team": "platform" } },
        docker: { restart: "unless-stopped" },
      },
    },
  },
};

describe("compose passthrough planning for provider-lando and provider-docker", () => {
  test("compose-declared named volumes follow destroy-preserves-volumes for both providers", async () => {
    const landoPlan = await planFor(composeLandofile, "lando");
    const dockerPlan = await planFor(composeLandofile, "docker");
    expect(landoPlan.stores).toContainEqual({
      name: "lando-composeapp_worker-state",
      scope: "app",
      kind: "data",
    });
    expect(dockerPlan.stores).toContainEqual({
      name: "lando-composeapp_worker-state",
      scope: "app",
      kind: "data",
    });
  });

  test("provider-neutral plans retain Compose bind creation and volume subpath intent", async () => {
    // Given
    const landofile: LandofileShape = {
      name: "composeapp",
      runtime: 4,
      services: {
        [ServiceName.make("worker")]: {
          type: "compose",
          home: false,
          image: "ghcr.io/example/worker:latest",
          appMount: false,
          volumes: [
            {
              type: "bind",
              source: "./existing",
              target: "/existing",
              readOnly: false,
              createHostPath: false,
            },
            {
              type: "volume",
              source: "worker-state",
              target: "/var/state",
              readOnly: false,
              subpath: "tenant",
            },
          ],
        },
      },
    };

    // When
    const plan = await planFor(landofile, "lando");

    // Then
    const worker = plan.services[ServiceName.make("worker")];
    expect(worker?.mounts).toContainEqual({
      type: "bind",
      origin: "authored",
      relativeTo: "app",
      source: expect.stringContaining("/existing"),
      target: PortablePath.make("/existing"),
      readOnly: false,
      createHostPath: false,
      realization: "passthrough",
    });
    expect(worker?.mounts).toContainEqual({
      type: "volume",
      origin: "authored",
      store: "lando-composeapp_worker-state",
      target: PortablePath.make("/var/state"),
      readOnly: false,
      subpath: "tenant",
    });
    expect(worker?.extensions.compose).toBeUndefined();
  });

  test("provider extensions in service.providers.<id> flow through to ServicePlan.extensions", async () => {
    const plan = await planFor(composeLandofile, "lando");
    const worker = plan.services[ServiceName.make("worker")];
    expect(worker?.extensions).toEqual({
      "@lando/core/service-features": {
        featureIds: ["service-lando.compose", "lando.app-mount"],
        dataTrees: [],
        buildSteps: [],
      },
      "@lando/core/environment-settings": { keys: ["WORKER_ENV"] },
      lando: { labels: { "com.example.team": "platform" } },
      docker: { restart: "unless-stopped" },
    });
  });

  test("default compose plan emits app-root bind mount and per-app network membership", async () => {
    const plan = await planFor(composeLandofile, "lando");
    const worker = plan.services[ServiceName.make("worker")];

    expect(worker === undefined ? undefined : serviceAppMount(worker)).toMatchObject({
      target: "/app",
      readOnly: false,
    });
    expect(worker?.mounts.filter((m) => m.type === "bind" && String(m.target) === "/app")).toHaveLength(1);
    // compose is an l337 service and must not inject the LANDO_* env layer.
    expect(
      Object.keys(worker?.environment ?? {}).filter(
        (k) => (k === "LANDO" || k.startsWith("LANDO_")) && k !== "LANDO_HOST_IP",
      ),
    ).toEqual([]);
    expect(worker?.environment.LANDO_HOST_IP).toBe("host.lando.internal");

    expect(plan.networking?.perAppBridge).toEqual({ name: "lando-composeapp", driver: "bridge" });
  });

  test("appMount: false opts out — no appMount, no synthetic /app bind", async () => {
    const optedOut: LandofileShape = {
      ...composeLandofile,
      services: {
        [ServiceName.make("worker")]: {
          type: "compose",
          home: false,
          image: "ghcr.io/example/worker:latest",
          appMount: false,
          ports: [{ target: 9000, published: 9000, protocol: "tcp" }],
        },
      },
    };
    const plan = await planFor(optedOut, "lando");
    const worker = plan.services[ServiceName.make("worker")];

    expect(worker === undefined ? undefined : serviceAppMount(worker)).toBeUndefined();
    expect(worker?.mounts).toEqual([]);
    expect(worker?.environment.LANDO_APP_ROOT).toBeUndefined();
    expect(worker?.environment.LANDO_PROJECT_MOUNT).toBeUndefined();

    expect(plan.networking?.perAppBridge).toEqual({ name: "lando-composeapp", driver: "bridge" });
  });
});
