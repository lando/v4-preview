import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { podmanVolumeCreationLabels } from "@lando/container-runtime/podman/bring-up";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as EnvironmentValueResolverLayer from "@lando/engine/services/environment-value-resolver";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { loadLandofileFile } from "@lando/engine/services/landofile-live";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import * as SecretStoreLayer from "@lando/engine/services/secret-store";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { type LandoPaths, makeLandoPaths } from "@lando/paths";
import {
  bringDown,
  bringUp,
  exec,
  introspectProviderCapabilities,
  makePodmanApiClient,
  providerLandoCapabilitiesForPlatform,
} from "@lando/provider-lando";
import { RedactionService } from "@lando/redaction/service";
import { CapabilityError } from "@lando/sdk/errors";
import {
  ServiceName,
  landoServiceHomeStoreName as homeStoreName,
  landoAppNetworkName,
  landoAuthoredNetworkName,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver, PathsService } from "@lando/sdk/services";
import { planWithCapabilities } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Stream } from "effect";
import { assertServiceContainerRunning } from "./compose-fixture-container-state.ts";

const liveSocketPath = process.env.LANDO_TEST_PODMAN_SOCKET ?? "";
const fixturesRoot = resolve(import.meta.dir, "../../../core/test/fixtures/compose");
const makePlannerLayer = (paths: LandoPaths) =>
  AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        BunFileSystem.layer,
        PluginRegistryLayer.layerWith({ app: false, user: false }),
        Layer.succeed(PathsService, paths),
      ),
    ),
  );

const secretResolver = EnvironmentValueResolverLayer.layer.pipe(
  Layer.provide(Layer.mergeAll(SecretStoreLayer.layer, RedactionService.layer)),
);

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const arrayField = (value: unknown, key: string): readonly unknown[] => {
  const candidate = field(value, key);
  return Array.isArray(candidate) ? candidate : [];
};

interface FixtureCase {
  readonly id: string;
  readonly file: string;
  readonly service: string;
  readonly seedFiles?: Readonly<Record<string, string>>;
  readonly authoredNetworks?: Readonly<Record<string, readonly string[]>>;
  readonly statModes?: Readonly<Record<string, string>>;
  readonly secretFiles?: Readonly<Record<string, string>>;
  readonly assertInspect?: (inspect: unknown, appRoot: string, publishedPort: number) => void;
}

const fixtures = [
  {
    id: "long-form-mounts-ports",
    file: "corpus/long-form-mounts-ports.compose.yaml",
    service: "web",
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
  {
    id: "healthcheck",
    file: "corpus/healthcheck.compose.yaml",
    service: "gateway",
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
  {
    id: "service-extensions",
    file: "corpus/service-extensions.compose.yaml",
    service: "worker",
    assertInspect: (inspect: unknown) => {
      const config = field(inspect, "Config");
      expect(field(config, "Image")).toBe("docker.io/library/node:22-alpine");
      expect(field(config, "Cmd")).toEqual(["node", "-e", "setInterval(() => {}, 1000)"]);
      expect(JSON.stringify(inspect)).not.toContain("x-lando-note");
      expect(JSON.stringify(inspect)).not.toContain("x-vendor");
    },
  },
  {
    id: "simple-configfile",
    file: "upstream/simple_configfile.compose.yaml",
    service: "entry",
    seedFiles: { "test_config.txt": "fixture-config\n" },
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
  {
    id: "simple-secretfile",
    file: "upstream/simple_secretfile.compose.yaml",
    service: "entry",
    seedFiles: { "test_secret.txt": "fixture secret canary\n" },
    statModes: { "/volumes/test_secret.txt": "444" },
    secretFiles: { "/volumes/test_secret.txt": "fixture secret canary\n" },
  },
  {
    id: "different-networks",
    file: "upstream/different_networks.compose.yaml",
    service: "entry",
    authoredNetworks: { entry: ["entrynetwork"], target: ["targetnetwork"] },
  },
  {
    id: "simple-network",
    file: "upstream/simple_network.compose.yaml",
    service: "entry",
    authoredNetworks: { entry: ["mynetwork"], target: ["mynetwork"] },
  },
] satisfies readonly FixtureCase[];

interface RejectedFixtureCase {
  readonly id: string;
  readonly file: string;
  readonly service: string;
  readonly key: "profiles";
}

const rejectedFixtures = [
  {
    id: "service-profiles",
    file: "corpus/service-profiles.compose.yaml",
    service: "debugger",
    key: "profiles",
  },
] satisfies readonly RejectedFixtureCase[];

const rewritePublishedPorts = (fixture: string, publishedPort: number): string =>
  fixture
    .replace(/^(\s*published:\s*["']?)8443(["']?\s*)$/gmu, `$1${publishedPort}$2`)
    .replace(/^(\s*-\s*)8080:8080(\s*)$/gmu, `$1${publishedPort}:8080$2`);

// The harness supplies node:22-alpine, whose default root user lives at /root.
// Keep home persistence enabled without asking the planner to guess image metadata.
const makeRunnableLandofile = (name: string, fixture: string, publishedPort?: number): string => {
  const rewritten = publishedPort === undefined ? fixture : rewritePublishedPorts(fixture, publishedPort);
  return `name: ${name}\nprovider: lando\n${rewritten.replace(
    /^(\s*)image:.*$/gmu,
    '$1type: compose\n$1image: node:22-alpine\n$1user: root\n$1home:\n$1  path: /root\n$1command: ["node", "-e", "setInterval(() => {}, 1000)"]',
  )}`;
};

const runFixture = async (fixture: FixtureCase): Promise<void> => {
  const api = makePodmanApiClient(liveSocketPath);
  const liveRequest = api.request;
  if (liveRequest === undefined) throw new Error("live Podman client exposes no request transport");

  await withLiveDataRoot({ api, prefix: `lando-compose-${fixture.id}-` }, async (root) => {
    const appRoot = root.appRoot;
    await mkdir(join(appRoot, "src"));
    if (fixture.seedFiles !== undefined) {
      for (const [relativePath, contents] of Object.entries(fixture.seedFiles)) {
        await writeFile(join(appRoot, relativePath), contents);
      }
    }
    const publishedPort = await allocateFreePort();
    const fixtureSource = await Bun.file(join(fixturesRoot, fixture.file)).text();
    const landofilePath = join(appRoot, ".lando.yml");
    await writeFile(
      landofilePath,
      makeRunnableLandofile(root.uniqueName(`compose-fixture-${fixture.id}`), fixtureSource, publishedPort),
    );

    const landofile = await Effect.runPromise(
      loadLandofileFile(landofilePath).pipe(Effect.provide(makeTestStateStore().layer)),
    );
    const capabilities = await Effect.runPromise(introspectProviderCapabilities(api, "linux"));
    const plan = await Effect.runPromise(
      planWithCapabilities(landofile, capabilities).pipe(Effect.provide(makePlannerLayer(root.paths))),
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
    fixture.assertInspect?.(inspect, appRoot, publishedPort);
    for (const [target, mode] of Object.entries(fixture.statModes ?? {})) {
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
    for (const [target, text] of Object.entries(fixture.secretFiles ?? {})) {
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
    for (const [service, keys] of Object.entries(fixture.authoredNetworks ?? {})) {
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

const rejectFixtureBeforeProviderCall = async (fixture: RejectedFixtureCase): Promise<void> => {
  const appRoot = await realpath(await mkdtemp(join(tmpdir(), `lando-compose-${fixture.id}-`)));
  let providerCallCount = 0;

  try {
    const fixtureSource = await Bun.file(join(fixturesRoot, fixture.file)).text();
    const landofilePath = join(appRoot, ".lando.yml");
    await writeFile(landofilePath, makeRunnableLandofile(`compose-fixture-${fixture.id}`, fixtureSource));
    const landofile = await Effect.runPromise(
      loadLandofileFile(landofilePath).pipe(Effect.provide(makeTestStateStore().layer)),
    );
    const api = makePodmanApiClient(liveSocketPath);
    const guardedApi = {
      ...api,
      request: () => {
        providerCallCount += 1;
        return Effect.die(new Error("Capability gate reached the provider request boundary."));
      },
      stream: () => {
        providerCallCount += 1;
        return Stream.die(new Error("Capability gate reached the provider stream boundary."));
      },
    };

    const exit = await Effect.runPromiseExit(
      planWithCapabilities(landofile, providerLandoCapabilitiesForPlatform("linux")).pipe(
        Effect.flatMap((plan) => bringUp(plan, { api: guardedApi })),
        Effect.provide(makePlannerLayer(makeLandoPaths())),
      ),
    );
    const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
    const error = failure?._tag === "Some" ? failure.value : undefined;

    expect(providerCallCount).toBe(0);
    expect(error).toBeInstanceOf(CapabilityError);
    if (!(error instanceof CapabilityError)) return;
    expect(error.service).toBe(fixture.service);
    expect(error.key).toBe(fixture.key);
    expect(error.capability).toBe("composeSpec");
    expect(error.providerId).toBe("lando");
    expect(error.remediation).toBeDefined();
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

describe("provider-lando committed Compose fixtures (live)", () => {
  for (const fixture of fixtures) {
    test.skipIf(liveSocketPath.length === 0)(
      `Given the ${fixture.id} fixture, when production planning creates a live container, then inspect realizes its Compose intent`,
      () => runFixture(fixture),
      60_000,
    );
  }

  for (const fixture of rejectedFixtures) {
    test.skipIf(liveSocketPath.length === 0)(
      `Given the ${fixture.id} fixture, when planning precedes provider execution, then ${fixture.key} fails closed without a provider call`,
      () => rejectFixtureBeforeProviderCall(fixture),
      60_000,
    );
  }
});
