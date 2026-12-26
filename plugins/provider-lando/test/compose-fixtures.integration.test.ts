import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { podmanVolumeCreationLabels } from "@lando/container-runtime/podman/bring-up";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import * as EnvironmentValueResolverLayer from "@lando/engine/services/environment-value-resolver";
import * as SecretStoreLayer from "@lando/engine/services/secret-store";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import {
  bringDown,
  bringUp,
  exec,
  introspectProviderCapabilities,
  makePodmanApiClient,
} from "@lando/provider-lando";
import { RedactionService } from "@lando/redaction/service";
import {
  ServiceName,
  landoServiceHomeStoreName as homeStoreName,
  landoAppNetworkName,
  landoAuthoredNetworkName,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { assertServiceContainerRunning } from "./compose-fixture-container-state.ts";
import {
  type ComposeFixtureId,
  composeFixtureIds,
  composeFixtures,
  planComposeFixture,
} from "./compose-fixture-plans.ts";

const liveSocketPath = process.env.LANDO_TEST_PODMAN_SOCKET ?? "";
const secretResolver = EnvironmentValueResolverLayer.layer.pipe(
  Layer.provide(Layer.mergeAll(SecretStoreLayer.layer, RedactionService.layer)),
);

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const arrayField = (value: unknown, key: string): readonly unknown[] => {
  const candidate = field(value, key);
  return Array.isArray(candidate) ? candidate : [];
};

interface LiveExpectation {
  readonly authoredNetworks?: Readonly<Record<string, readonly string[]>>;
  readonly statModes?: Readonly<Record<string, string>>;
  readonly secretFiles?: Readonly<Record<string, string>>;
  readonly assertInspect?: (inspect: unknown, appRoot: string, publishedPort: number) => void;
}

const liveExpectations: Readonly<Record<ComposeFixtureId, LiveExpectation>> = {
  "long-form-mounts-ports": {
    statModes: { "/run/app": "1770" },
    assertInspect: (inspect: unknown, appRoot: string, publishedPort: number) => {
      const hostConfig = field(inspect, "HostConfig");
      expect(field(field(hostConfig, "PortBindings"), "8080/tcp")).toEqual([
        { HostIp: "127.0.0.1", HostPort: String(publishedPort) },
      ]);

      const mounts = arrayField(inspect, "Mounts");
      const bind = mounts.find(
        (mount) => (field(mount, "Destination") ?? field(mount, "Target")) === "/workspace/src",
      );
      const bindSource = join(appRoot, "src");
      const bindSpec = arrayField(hostConfig, "Binds").find(
        (candidate) => typeof candidate === "string" && candidate.startsWith(`${bindSource}:/workspace/src:`),
      );
      expect(bindSpec).toBeDefined();
      expect(bindSpec).toContain(":ro");
      expect(field(bind, "Source")).toBe(bindSource);
      expect(field(bind, "RW")).toBe(false);

      const volume = mounts.find((mount) => field(mount, "Destination") === "/var/cache/app");
      expect(field(volume, "Type")).toBe("volume");
      expect(field(volume, "RW")).toBe(true);

      const tmpfs = String(field(field(hostConfig, "Tmpfs"), "/run/app"));
      expect(tmpfs).toContain("size=67108864");
      expect(tmpfs).toContain("mode=1770");
    },
  },
  healthcheck: {
    assertInspect: (inspect: unknown) => {
      const healthcheck = field(field(inspect, "Config"), "Healthcheck");
      expect(field(healthcheck, "Test")).toEqual([
        "CMD",
        "sh",
        "-c",
        "curl --fail http://localhost:8080/health || exit 1",
      ]);
      expect(field(healthcheck, "Interval")).toBe(30_000_000_000);
      expect(field(healthcheck, "Timeout")).toBe(30_000_000_000);
      expect(field(healthcheck, "Retries")).toBe(5);
      expect(field(healthcheck, "StartPeriod")).toBe(90_000_000_000);
    },
  },
  "service-extensions": {
    assertInspect: (inspect: unknown) => {
      const config = field(inspect, "Config");
      expect(field(config, "Image")).toBe("docker.io/library/node:22-alpine");
      expect(field(config, "Cmd")).toEqual(["node", "-e", "setInterval(() => {}, 1000)"]);
      expect(JSON.stringify(inspect)).not.toContain("x-lando-note");
      expect(JSON.stringify(inspect)).not.toContain("x-vendor");
    },
  },
  "simple-configfile": {
    assertInspect: (inspect: unknown, appRoot: string) => {
      const hostConfig = field(inspect, "HostConfig");
      const bindSource = join(appRoot, "test_config.txt");
      const bindSpec = arrayField(hostConfig, "Binds").find(
        (candidate) =>
          typeof candidate === "string" && candidate.startsWith(`${bindSource}:/volumes/test_config.txt:`),
      );
      expect(bindSpec).toBeDefined();
      expect(bindSpec).toContain(":ro");

      const mounts = arrayField(inspect, "Mounts");
      const bind = mounts.find(
        (mount) => (field(mount, "Destination") ?? field(mount, "Target")) === "/volumes/test_config.txt",
      );
      expect(field(bind, "Source")).toBe(bindSource);
      expect(field(bind, "RW")).toBe(false);
    },
  },
  "simple-secretfile": {
    statModes: { "/volumes/test_secret.txt": "444" },
    secretFiles: { "/volumes/test_secret.txt": "fixture secret canary\n" },
  },
  "different-networks": {
    authoredNetworks: { entry: ["entrynetwork"], target: ["targetnetwork"] },
  },
  "simple-network": {
    authoredNetworks: { entry: ["mynetwork"], target: ["mynetwork"] },
  },
};

const runFixture = async (id: ComposeFixtureId): Promise<void> => {
  const fixture = composeFixtures[id];
  const expected = liveExpectations[id];
  const api = makePodmanApiClient(liveSocketPath);
  const liveRequest = api.request;
  if (liveRequest === undefined) throw new Error("live Podman client exposes no request transport");

  await withLiveDataRoot({ api, prefix: `lando-compose-${id}-` }, async (root) => {
    const appRoot = root.appRoot;
    await mkdir(join(appRoot, "src"));
    const publishedPort = await allocateFreePort();
    const capabilities = await Effect.runPromise(introspectProviderCapabilities(api, "linux"));
    const plan = await Effect.runPromise(
      planComposeFixture({
        fixture,
        appRoot,
        name: root.uniqueName(`compose-fixture-${id}`),
        publishedPort,
        capabilities,
        paths: root.paths,
      }),
    );
    await Effect.runPromise(acquirePlanImages(plan, api));

    for (const service of Object.values(plan.services)) {
      for (const mount of service.mounts) {
        if (mount.type !== "volume" || mount.subpath === undefined) continue;
        const store = plan.stores.find((candidate) => candidate.name === mount.store);
        expect(store, `planned store ${mount.store} is missing`).toBeDefined();
        if (store === undefined) continue;

        const volumeCreate = await Effect.runPromise(
          liveRequest({
            method: "POST",
            path: "/volumes/create",
            body: {
              Name: store.name,
              // Seed the volume exactly as bringUp would create it, so bringUp proves it owns it.
              Labels: podmanVolumeCreationLabels(plan, store),
            },
          }),
        );
        expect([200, 201, 409]).toContain(volumeCreate.status);

        const initializerName = `lando-${plan.slug}-${service.name}-subpath-init`;
        const create = await Effect.runPromise(
          liveRequest({
            method: "POST",
            path: `/containers/create?name=${encodeURIComponent(initializerName)}`,
            body: {
              Image: "node:22-alpine",
              Cmd: ["mkdir", "-p", `/volume/${mount.subpath}`],
              Labels: root.labels,
              HostConfig: { Binds: [`${store.name}:/volume`] },
            },
          }),
        );
        expect(create.status).toBe(201);

        const start = await Effect.runPromise(
          liveRequest({
            method: "POST",
            path: `/containers/${encodeURIComponent(initializerName)}/start`,
          }),
        );
        expect(start.status).toBe(204);

        const wait = await Effect.runPromise(
          liveRequest({
            method: "POST",
            path: `/containers/${encodeURIComponent(initializerName)}/wait`,
          }),
        );
        expect(wait.status).toBe(200);
        expect(field(JSON.parse(wait.body), "StatusCode")).toBe(0);

        const remove = await Effect.runPromise(
          liveRequest({
            method: "DELETE",
            path: `/containers/${encodeURIComponent(initializerName)}?force=true`,
          }),
        );
        expect(remove.status).toBe(204);
      }
    }
    const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
    await Effect.runPromise(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        yield* bringUp(plan, {
          api,
          ...helperOptions,
          resolveSecretFiles: (service) => session.resolveSecretFiles(plan, service),
        });
      }).pipe(Effect.scoped, Effect.provide(secretResolver)),
    );

    const containerName = landoServiceContainerName(plan.slug, fixture.service);
    const response = await Effect.runPromise(
      liveRequest({ method: "GET", path: `/containers/${containerName}/json` }),
    );
    expect(response.status).toBe(200);
    const inspect: unknown = JSON.parse(response.body);
    assertServiceContainerRunning(inspect, containerName);
    const home = arrayField(inspect, "Mounts").find((mount) => field(mount, "Destination") === "/root");
    expect(field(home, "Type")).toBe("volume");
    expect(field(home, "Name")).toBe(homeStoreName(plan.slug, fixture.service, "root"));
    expect(field(home, "RW")).toBe(true);
    expected.assertInspect?.(inspect, appRoot, publishedPort);
    for (const [target, mode] of Object.entries(expected.statModes ?? {})) {
      const result = await Effect.runPromise(
        exec(
          plan,
          { app: plan.id, service: ServiceName.make(fixture.service) },
          {
            command: ["stat", "-c", "%a", target],
          },
          { api, ...helperOptions },
        ),
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: `${mode}\n` });
    }
    for (const [target, text] of Object.entries(expected.secretFiles ?? {})) {
      const result = await Effect.runPromise(
        exec(
          plan,
          { app: plan.id, service: ServiceName.make(fixture.service) },
          { command: ["cat", target] },
          { api, ...helperOptions },
        ),
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: text });
      expect(response.body).not.toContain(text.trim());
    }
    for (const [service, keys] of Object.entries(expected.authoredNetworks ?? {})) {
      const response = await Effect.runPromise(
        liveRequest({
          method: "GET",
          path: `/containers/${landoServiceContainerName(plan.slug, service)}/json`,
        }),
      );
      expect(response.status).toBe(200);
      const serviceInspect: unknown = JSON.parse(response.body);
      assertServiceContainerRunning(serviceInspect, landoServiceContainerName(plan.slug, service));
      const networks = field(field(serviceInspect, "NetworkSettings"), "Networks");
      const names = typeof networks === "object" && networks !== null ? Object.keys(networks) : [];
      const appNetwork = landoAppNetworkName(plan);
      const sharedNetwork = plan.networking?.sharedNetworkMembership?.name;
      if (appNetwork === undefined || sharedNetwork === undefined) {
        throw new Error("Expected app and shared networks in the planned fixture.");
      }
      expect(names).toContain(appNetwork);
      expect(names).toContain(sharedNetwork);
      const slug = plan.slug;
      expect(names.filter((name) => name.startsWith(`lando-${slug}_`)).sort()).toEqual(
        keys.map((key) => landoAuthoredNetworkName(slug, key)).sort(),
      );
      for (const key of keys) {
        const network = field(networks, landoAuthoredNetworkName(plan.slug, key));
        expect(arrayField(network, "Aliases")).toContain(`${service}.${plan.slug}.internal`);
        expect(field(network, "IPAddress")).toMatch(/\S+/);
      }
    }
    await Effect.runPromise(
      bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
    );
  });
};

describe("provider-lando committed Compose fixtures (live)", () => {
  for (const id of composeFixtureIds) {
    test.skipIf(liveSocketPath.length === 0)(
      `Given the ${id} fixture, when production planning creates a live container, then inspect realizes its Compose intent`,
      () => runFixture(id),
      60_000,
    );
  }
});
