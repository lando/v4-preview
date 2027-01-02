import { describe, expect, test } from "bun:test";
import { createServer as createHttpServer } from "node:http";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import {
  containerHelperTestOptions,
  fixtureHelperCommandMounts,
  fixtureHelperMount,
  fixtureHelperProfileStubBind,
  resolveBuiltContainerHelperForTest,
} from "@lando/container-runtime/testing/exec-supervision";
import {
  type LiveDataRoot,
  allocateFreePort,
  withLiveDataRoot,
} from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, makePodmanApiClient } from "@lando/provider-lando";
import type { ServiceStartError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { type LandoEvent, RuntimeProvider } from "@lando/sdk/services";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Schema } from "effect";
import { decodeNetworkCreate } from "./network-fixture.ts";
import { bringUp, makeProviderLayer } from "./provider-fixture.ts";
import { snapshotStoragePath, snapshotStorageResponse } from "./snapshot-storage-fixture.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("bringupapp");
const appRoot = AbsolutePath.make("/tmp/lando-bringup-app");
const nodeCommand = [
  "node",
  "-e",
  "require('http').createServer((_,res)=>res.end('lando-bringup-ok')).listen(31080)",
];
const liveProbeDelayMs = 250;
const liveProbeAttempts = 40;

const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const waitForHttpBody = async (url: string, expectedBody: string): Promise<string> => {
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= liveProbeAttempts; attempt += 1) {
    try {
      const response = await fetch(url);
      const body = await response.text();
      if (body === expectedBody) return body;
      lastError = new Error(`Expected ${expectedBody} from ${url}, received ${body}`);
    } catch (error) {
      if (error instanceof Error) {
        lastError = error;
      } else {
        throw error;
      }
    }
    if (attempt < liveProbeAttempts) await sleep(liveProbeDelayMs);
  }
  throw lastError ?? new Error(`Timed out waiting for ${url}`);
};

const waitForTcpPort = async (hostname: string, port: number): Promise<void> => {
  for (let attempt = 1; attempt <= liveProbeAttempts; attempt += 1) {
    try {
      const socket = await Bun.connect({
        hostname,
        port,
        socket: { data() {}, open() {}, close() {} },
      });
      socket.end();
      return;
    } catch (error) {
      if (attempt === liveProbeAttempts) throw error;
      await sleep(liveProbeDelayMs);
    }
  }
};

const servicePlan = (name: "node" | "database"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: name === "node" ? "node" : "postgres",
    provider: providerId,
    artifact: { kind: "ref", ref: name === "node" ? "node:22-alpine" : "postgres:16-alpine" },
    command: name === "node" ? nodeCommand : ["postgres", "-c", "port=55432"],
    environment: name === "node" ? {} : { POSTGRES_PASSWORD: "lando", POSTGRES_DB: "lando" },
    mounts:
      name === "node"
        ? [
            {
              type: "bind",
              role: "app",
              source: appRoot,
              target: PortablePath.make("/app"),
              readOnly: false,
              excludes: [],
              includes: [],
              realization: "passthrough",
            },
          ]
        : [],
    endpoints:
      name === "node"
        ? [
            {
              kind: "published",
              port: 31080,
              protocol: "http",
              name: "http",
              publication: { bindAddress: "127.0.0.1", hostPort: 31080 },
            },
          ]
        : [
            {
              kind: "published",
              port: 55432,
              protocol: "tcp",
              name: "database",
              publication: { bindAddress: "127.0.0.1", hostPort: 55432 },
            },
          ],
    dependsOn:
      name === "node"
        ? [{ service: ServiceName.make("database"), condition: "service_started", required: true }]
        : [],
  });

const database = servicePlan("database");
const node = servicePlan("node");

const plan: AppPlan = makeExecutableAppPlanFixture({
  id: appId,
  name: "BringUp App",
  slug: "bringupapp",
  root: appRoot,
  provider: providerId,
  services: { [database.name]: database, [node.name]: node },
  primaryService: undefined,
});

const makeAliasProbePlan = (root: LiveDataRoot): AppPlan => {
  const slug = root.uniqueName("windows-host-alias");
  return makeExecutableAppPlanFixture({
    id: AppId.make(slug),
    name: "Windows Host Alias Lando",
    slug,
    root: root.appRoot,
    identity: root.identityFor(),
    networking: root.networkingFor(slug, [node.name]),
    provider: providerId,
    services: {
      [node.name]: makeServicePlanFixture({
        name: node.name,
        type: "node",
        provider: providerId,
        artifact: { kind: "ref", ref: "node:22-alpine" },
        command: ["node", "-e", "setInterval(() => {}, 1000)"],
      }),
    },
    primaryService: undefined,
  });
};

const startLoopbackAuthServer = async (expectedToken: string) => {
  let observedAuthorization = "";
  const server = createHttpServer((request, response) => {
    observedAuthorization = request.headers.authorization ?? "";
    response.writeHead(observedAuthorization === `Bearer ${expectedToken}` ? 200 : 401);
    response.end(observedAuthorization === `Bearer ${expectedToken}` ? "alias-ok" : "alias-denied");
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error("expected TCP listener"));
      else resolve(address.port);
    });
  });
  return {
    port,
    authorization: () => observedAuthorization,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const aliasProbeScript = `
const response = await fetch(process.env.LANDO_ALIAS_PROBE_URL, {
  headers: { authorization: \`Bearer \${process.env.LANDO_ALIAS_PROBE_TOKEN}\` },
});
const body = await response.text();
if (response.status !== 200 || body !== "alias-ok") {
  console.error(\`unexpected alias response \${response.status}: \${body}\`);
  process.exit(1);
}
console.log(body);
`;

interface CreateContainerBody {
  readonly Labels?: Readonly<Record<string, string>>;
  readonly Cmd?: ReadonlyArray<string>;
  readonly Env?: ReadonlyArray<string>;
  readonly HostConfig?: {
    readonly Binds?: ReadonlyArray<string>;
    readonly ExtraHosts?: ReadonlyArray<string>;
  };
  readonly NetworkingConfig?: {
    readonly EndpointsConfig?: Readonly<Record<string, { readonly Aliases?: ReadonlyArray<string> }>>;
  };
}

interface FakeApiHooks {
  readonly failStartFor?: ReadonlySet<string>;
  readonly failCreateFor?: ReadonlySet<string>;
  readonly startFailureBody?: string;
  readonly networkCreateFailureBody?: string;
}

const makeFakeApi = (hooks: FakeApiHooks = {}) => {
  const running = new Set<string>();
  const existing = new Set<string>();
  const networks = new Set<string>();
  const networkDetails = new Map<string, object>();
  const volumes = new Set<string>();
  const calls: EngineHttpRequest[] = [];
  const labels = new Map<string, Readonly<Record<string, string>>>();
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        calls.push(request);
        const containerMatch = request.path.match(/^\/containers\/([^/?]+)(?:\/([^?]+))?/u);
        const reference = containerMatch === null ? "" : decodeURIComponent(containerMatch[1] ?? "");
        const name = Array.from(existing).find((name) => `${name}-id` === reference) ?? reference;
        const action = containerMatch?.[2];

        if (request.method === "GET" && request.path.includes("/images/") && request.path.endsWith("/json")) {
          return {
            status: 200,
            body: JSON.stringify({
              Os: "linux",
              Architecture: "amd64",
              RepoDigests: ["img@sha256:test"],
            }),
          };
        }
        if (
          request.method === "POST" &&
          (request.path === "/networks/create" || request.path === "/libpod/networks/create") &&
          hooks.networkCreateFailureBody !== undefined
        ) {
          return { status: 500, body: hooks.networkCreateFailureBody };
        }
        const networkCreate = decodeNetworkCreate(request);
        if (networkCreate !== undefined) {
          networks.add(networkCreate.Name);
          const network = { Id: `${networkCreate.Name}-id`, ...networkCreate };
          networkDetails.set(networkCreate.Name, network);
          return { status: 201, body: JSON.stringify({ Id: network.Id }) };
        }
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const reference = decodeURIComponent(request.path.slice("/networks/".length));
          const network = Array.from(networks).find(
            (name) => name === reference || `${name}-id` === reference,
          );
          return network === undefined
            ? { status: 404, body: "{}" }
            : {
                status: 200,
                body: JSON.stringify(networkDetails.get(network)),
              };
        }
        if (request.path === "/volumes/create") {
          const requestedName = (request.body as { Name?: string }).Name ?? "";
          const existed = volumes.has(requestedName);
          volumes.add(requestedName);
          return { status: existed ? 409 : 201, body: "{}" };
        }
        if (request.method === "DELETE" && request.path.startsWith("/networks/")) {
          const reference = decodeURIComponent(request.path.slice("/networks/".length));
          const network = Array.from(networks).find(
            (name) => name === reference || `${name}-id` === reference,
          );
          const deleted = network !== undefined && networks.delete(network);
          if (network !== undefined) networkDetails.delete(network);
          return { status: deleted ? 204 : 404, body: "" };
        }
        if (request.method === "GET" && action === "json") {
          if (!existing.has(name)) {
            return { status: 404, body: "{}" };
          }
          return {
            status: 200,
            body: JSON.stringify({
              Id: `${name}-id`,
              State: { Running: running.has(name), Status: running.has(name) ? "running" : "created" },
              Config: { Labels: labels.get(name) },
            }),
          };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          const createdName = new URL(`http://localhost${request.path}`).searchParams.get("name") ?? "";
          if (hooks.failCreateFor?.has(createdName) === true) {
            return {
              status: 500,
              body: `forced create failure for ${createdName}: env POSTGRES_PASSWORD=hunter2 rejected`,
            };
          }
          if (existing.has(createdName)) {
            return { status: 409, body: "already exists" };
          }
          existing.add(createdName);
          const body = Schema.decodeUnknownSync(
            Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }),
          )(request.body);
          labels.set(createdName, body.Labels);
          return { status: 201, body: "{}" };
        }
        if (request.method === "POST" && action === "start") {
          if (hooks.failStartFor?.has(name) === true) {
            return {
              status: 500,
              body: hooks.startFailureBody ?? `forced start failure for ${name}`,
            };
          }
          if (running.has(name)) {
            return { status: 304, body: "" };
          }
          running.add(name);
          return { status: 204, body: "" };
        }
        if (request.method === "POST" && action === "stop") {
          running.delete(name);
          return { status: 204, body: "" };
        }
        if (request.method === "DELETE" && request.path.startsWith("/containers/")) {
          const deleted = existing.delete(name);
          running.delete(name);
          return { status: deleted ? 204 : 404, body: "" };
        }
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        return request.method === "GET" && request.path === snapshotStoragePath
          ? snapshotStorageResponse("original")
          : { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
  };
  return { api, calls, running, existing, networks, volumes };
};

describe("provider-lando bringUp", () => {
  test("starts every service, publishes lifecycle events, and is idempotent", async () => {
    const fake = makeFakeApi();
    const events: LandoEvent[] = [];
    const eventService = {
      publish: (event: LandoEvent) => Effect.sync(() => events.push(event)).pipe(Effect.asVoid),
    };

    const first = await Effect.runPromise(bringUp(plan, { api: fake.api, eventService }));
    const second = await Effect.runPromise(bringUp(plan, { api: fake.api, eventService }));

    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(Array.from(fake.running).sort()).toEqual(["lando-bringupapp--database", "lando-bringupapp--node"]);
    expect(events.map((event) => event._tag)).toEqual([
      "pre-service-start",
      "post-service-start",
      "pre-service-start",
      "post-service-start",
      "pre-service-start",
      "post-service-start",
      "pre-service-start",
      "post-service-start",
    ]);
    expect(fake.calls.some((call) => call.path === "/libpod/networks/create")).toBe(true);
    expect(fake.calls.some((call) => call.path.includes("/start"))).toBe(true);
    const nodeCreate = fake.calls.find(
      (call) =>
        call.method === "POST" &&
        call.path.startsWith("/containers/create") &&
        new URL(`http://localhost${call.path}`).searchParams.get("name") === "lando-bringupapp--node",
    );
    const nodeCreateBody = nodeCreate?.body as CreateContainerBody | undefined;
    expect(nodeCreateBody?.Cmd).toEqual(nodeCommand);
    expect(nodeCreateBody?.HostConfig?.Binds).toEqual([
      `${appRoot}:/app`,
      `${fixtureHelperMount.source}:/run/lando/helper:ro`,
      ...fixtureHelperCommandMounts.map((mount) => `${mount.source}:${mount.target}:ro`),
      fixtureHelperProfileStubBind,
    ]);
    expect(nodeCreateBody?.NetworkingConfig?.EndpointsConfig).toEqual({
      "lando-bringupapp": { Aliases: ["node"] },
      lando_bridge_network: { Aliases: ["node.bringupapp.internal"] },
    });
    expect(
      fake.calls
        .filter((call) => call.path === "/networks/create" || call.path === "/libpod/networks/create")
        .slice(0, 2)
        .map((call) => call.body),
    ).toEqual([
      {
        name: "lando-bringupapp",
        driver: "bridge",
        dns_enabled: true,
        options: { metric: "50" },
        labels: {
          "dev.lando.app": plan.id,
          "dev.lando.app-root": appRoot,
          "dev.lando.owner": appIdentityKey("owner", appRoot),
          "dev.lando.provider": providerId,
        },
      },
      { Name: "lando_bridge_network", Driver: "bridge" },
    ]);
  });

  test("uses typed NetworkingPlan names and aliases when creating containers", async () => {
    const fake = makeFakeApi();
    const customPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      networking: {
        perAppBridge: { name: "custom-app-net", driver: "bridge" },
        sharedNetworkMembership: {
          name: "custom-shared-net",
          aliases: { [node.name]: ["node.custom.internal"] },
        },
      },
      primaryService: plan.primaryService,
    });

    await Effect.runPromise(bringUp(customPlan, { api: fake.api }));

    const nodeCreate = fake.calls.find(
      (call) =>
        call.method === "POST" &&
        call.path.startsWith("/containers/create") &&
        new URL(`http://localhost${call.path}`).searchParams.get("name") === "lando-bringupapp--node",
    );
    const nodeCreateBody = nodeCreate?.body as CreateContainerBody | undefined;
    expect(nodeCreateBody?.NetworkingConfig?.EndpointsConfig).toEqual({
      "custom-app-net": { Aliases: ["node"] },
      "custom-shared-net": { Aliases: ["node.bringupapp.internal", "node.custom.internal"] },
    });
    expect(
      fake.calls
        .filter((call) => call.path === "/networks/create" || call.path === "/libpod/networks/create")
        .slice(0, 2)
        .map((call) => call.body),
    ).toEqual([
      {
        name: "custom-app-net",
        driver: "bridge",
        dns_enabled: true,
        options: { metric: "50" },
        labels: {
          "dev.lando.app": plan.id,
          "dev.lando.app-root": appRoot,
          "dev.lando.owner": appIdentityKey("owner", appRoot),
          "dev.lando.provider": providerId,
        },
      },
      { Name: "custom-shared-net", Driver: "bridge" },
    ]);
  });

  test("creates and mounts cache volumes with storage-kind labels", async () => {
    const fake = makeFakeApi();
    const cacheService: ServicePlan = makeServicePlanFixture({
      ...node,
      mounts: [
        ...node.mounts,
        {
          type: "volume",
          store: "lando-cache-npm",
          target: PortablePath.make("/home/node/.npm"),
          readOnly: false,
        },
      ],
    });
    const cachePlan: AppPlan = makeAppPlanFixture({
      ...plan,
      identity: { appRoot: AbsolutePath.make("/canonical/creation-root"), ownerKey: "creation-owner" },
      services: { [database.name]: database, [cacheService.name]: cacheService },
      stores: [{ name: "lando-cache-npm", scope: "global", kind: "cache", key: "npm" }],
      primaryService: plan.primaryService,
    });

    await Effect.runPromise(bringUp(cachePlan, { api: fake.api }));

    const volumeCreate = fake.calls.find((call) => call.method === "POST" && call.path === "/volumes/create");
    expect(volumeCreate?.body).toEqual({
      Name: "lando-cache-npm",
      Labels: {
        "dev.lando.app": appId,
        "dev.lando.provider": "lando",
        "dev.lando.scope": "global",
        "dev.lando.storage-kind": "cache",
        "dev.lando.store": "lando-cache-npm",
        "dev.lando.volume-selector": expect.stringMatching(/^lando:@global-cache:[a-f0-9]+:cache:global$/u),
        "dev.lando.volume-owner": "/.lando/global-cache",
        "dev.lando.volume-instance": expect.stringMatching(/^[0-9a-f-]{36}$/u),
      },
    });
    const nodeCreate = fake.calls.find(
      (call) =>
        call.method === "POST" &&
        call.path.startsWith("/containers/create") &&
        new URL(`http://localhost${call.path}`).searchParams.get("name") === "lando-bringupapp--node",
    );
    const nodeCreateBody = nodeCreate?.body as CreateContainerBody | undefined;
    expect(nodeCreateBody?.HostConfig?.Binds).toContain("lando-cache-npm:/home/node/.npm");
  });

  test("omits shared Podman network membership when typed shared membership is absent", async () => {
    const fake = makeFakeApi();
    const perAppOnlyPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      networking: { perAppBridge: { name: "custom-app-only", driver: "bridge" } },
      primaryService: plan.primaryService,
    });

    await Effect.runPromise(bringUp(perAppOnlyPlan, { api: fake.api }));

    const nodeCreate = fake.calls.find(
      (call) =>
        call.method === "POST" &&
        call.path.startsWith("/containers/create") &&
        new URL(`http://localhost${call.path}`).searchParams.get("name") === "lando-bringupapp--node",
    );
    const nodeCreateBody = nodeCreate?.body as CreateContainerBody | undefined;
    expect(nodeCreateBody?.NetworkingConfig?.EndpointsConfig).toEqual({
      "custom-app-only": { Aliases: ["node", "node.bringupapp.internal"] },
    });
    expect(
      fake.calls
        .filter((call) => call.path === "/networks/create" || call.path === "/libpod/networks/create")
        .slice(0, 1)
        .map((call) => call.body),
    ).toEqual([
      {
        name: "custom-app-only",
        driver: "bridge",
        dns_enabled: true,
        options: { metric: "50" },
        labels: {
          "dev.lando.app": plan.id,
          "dev.lando.app-root": appRoot,
          "dev.lando.owner": appIdentityKey("owner", appRoot),
          "dev.lando.provider": providerId,
        },
      },
    ]);
  });

  test("realizes accelerated appMount and bind mounts as file-sync volumes", async () => {
    const fake = makeFakeApi();
    const acceleratedAppRoot = AbsolutePath.make("/tmp/lando-accel-app");
    const acceleratedNode: ServicePlan = makeServicePlanFixture({
      ...node,
      dependsOn: [],
      mounts: [
        {
          type: "bind",
          role: "app",
          source: acceleratedAppRoot,
          target: PortablePath.make("/app"),
          readOnly: false,
          excludes: [],
          includes: [],
          realization: "accelerated",
          mountKey: "app-mount",
        },
        {
          type: "bind",
          source: AbsolutePath.make("/tmp/lando-accel-cache"),
          target: PortablePath.make("/cache"),
          readOnly: true,
          realization: "accelerated",
          mountKey: "mount-cace0001",
        },
      ],
    });
    const acceleratedPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [acceleratedNode.name]: acceleratedNode },
      stores: [],
      primaryService: plan.primaryService,
    });

    await Effect.runPromise(bringUp(acceleratedPlan, { api: fake.api }));

    const create = fake.calls.find(
      (call) => call.method === "POST" && call.path.startsWith("/containers/create"),
    );
    const body = create?.body as CreateContainerBody | undefined;
    expect(body?.HostConfig?.Binds).toEqual([
      "BringUp-App-node-app-mount:/app",
      "BringUp-App-node-mount-cace0001:/cache:ro",
      `${fixtureHelperMount.source}:/run/lando/helper:ro`,
      ...fixtureHelperCommandMounts.map((mount) => `${mount.source}:${mount.target}:ro`),
      fixtureHelperProfileStubBind,
    ]);
  });

  test("fails accelerated bind mounts without a mountKey before any engine request", async () => {
    const fake = makeFakeApi();
    const invalidNode: ServicePlan = makeServicePlanFixture({
      ...node,
      dependsOn: [],
      mounts: [
        {
          type: "bind",
          source: "/host/cache",
          target: PortablePath.make("/cache"),
          readOnly: false,
          realization: "accelerated",
        },
      ],
    });
    const invalidPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [invalidNode.name]: invalidNode },
      stores: [],
      primaryService: plan.primaryService,
    });

    const exit = await Effect.runPromiseExit(bringUp(invalidPlan, { api: fake.api }));

    expect(Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined).toMatchObject({
      value: { _tag: "ProviderConfigError", operation: "mounts.preflight" },
    });
    expect(fake.calls).toEqual([]);
  });

  test("preserves string command quoting by using shell form", async () => {
    const fake = makeFakeApi();
    const command = "node -e \"console.log('hello world')\"";
    const shellNode: ServicePlan = makeServicePlanFixture({ ...node, dependsOn: [], command });
    const shellPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [shellNode.name]: shellNode },
      stores: [],
      primaryService: plan.primaryService,
    });

    await Effect.runPromise(bringUp(shellPlan, { api: fake.api }));

    const nodeCreate = fake.calls.find(
      (call) => call.method === "POST" && call.path.startsWith("/containers/create"),
    );
    const nodeCreateBody = nodeCreate?.body as CreateContainerBody | undefined;
    expect(nodeCreateBody?.Cmd).toEqual(["sh", "-c", command]);
  });

  test("retains already-started services when cancellation is observed", async () => {
    const fake = makeFakeApi();
    const controller = new AbortController();
    const eventService = {
      publish: (event: LandoEvent) =>
        Effect.sync(() => {
          if (event._tag === "post-service-start") {
            controller.abort();
          }
        }),
    };

    const exit = await Effect.runPromiseExit(
      bringUp(plan, { api: fake.api, eventService, signal: controller.signal }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(fake.running.size).toBe(1);
    expect(fake.calls.some((call) => call.path.includes("/stop"))).toBe(false);
  });

  test("retains the container and networks when the first service start fails", async () => {
    const fake = makeFakeApi({ failStartFor: new Set(["lando-bringupapp--database"]) });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(fake.existing.size).toBe(1);
    expect(fake.running.size).toBe(0);
    expect(fake.networks.has("lando-bringupapp")).toBe(true);
    expect(fake.networks.has("lando_bridge_network")).toBe(true);
    expect(
      fake.calls.some(
        (call) => call.method === "DELETE" && call.path.startsWith("/containers/lando-bringupapp--database"),
      ),
    ).toBe(false);
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/networks/"))).toBe(
      false,
    );
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/volumes/"))).toBe(
      false,
    );
  });

  test("retains both containers and networks when the second service start fails", async () => {
    const fake = makeFakeApi({ failStartFor: new Set(["lando-bringupapp--node"]) });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(fake.existing.size).toBe(2);
    expect(fake.running.size).toBe(1);
    expect(fake.networks.has("lando-bringupapp")).toBe(true);
    expect(fake.networks.has("lando_bridge_network")).toBe(true);
    const databaseDeleted = fake.calls.some(
      (call) => call.method === "DELETE" && call.path.startsWith("/containers/lando-bringupapp--database"),
    );
    const nodeDeleted = fake.calls.some(
      (call) => call.method === "DELETE" && call.path.startsWith("/containers/lando-bringupapp--node"),
    );
    expect(databaseDeleted).toBe(false);
    expect(nodeDeleted).toBe(false);
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/volumes/"))).toBe(
      false,
    );
  });

  test("failure errors include providerId, operation, redacted details, remediation, and cause", async () => {
    const fake = makeFakeApi({ failStartFor: new Set(["lando-bringupapp--database"]) });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const failures = Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error));
    const startError = failures.find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError).toBeDefined();
    if (startError === undefined) return;
    expect(startError.providerId).toBe("lando");
    expect(startError.operation).toBe("bringUp.start");
    expect(startError.service).toBe("database");
    expect(typeof startError.message).toBe("string");
    expect(startError.remediation).not.toMatch(/lando destroy/u);
    expect(startError.remediation).toMatch(/lando start/u);
    expect(startError.details).toEqual({
      status: 500,
      body: "forced start failure for lando-bringupapp--database",
    });
  });

  test("nft-missing network create failures remediate with lando setup instead of lando destroy", async () => {
    const fake = makeFakeApi({
      networkCreateFailureBody: JSON.stringify({
        cause: "netavark",
        message: 'netavark: nftables error: unable to execute "nft": No such file or directory (os error 2)',
        response: 500,
      }),
    });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const failures = Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error));
    const networkError = failures.find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ProviderUnavailableError",
    ) as { message?: string; remediation?: string } | undefined;
    expect(networkError).toBeDefined();
    if (networkError === undefined) return;
    expect(networkError.remediation).toMatch(/lando setup/u);
    expect(networkError.remediation).not.toMatch(/lando destroy/u);
    expect(networkError.message).toMatch(/nft/u);
  });

  test("nft-missing start failures remediate with lando setup instead of lando destroy", async () => {
    const fake = makeFakeApi({
      failStartFor: new Set(["lando-bringupapp--database"]),
      startFailureBody: JSON.stringify({
        cause: "netavark",
        message: 'netavark: nftables error: unable to execute "nft": No such file or directory (os error 2)',
        response: 500,
      }),
    });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const failures = Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error));
    const startError = failures.find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError).toBeDefined();
    if (startError === undefined) return;
    expect(startError.remediation).toMatch(/lando setup/u);
    expect(startError.remediation).not.toMatch(/lando destroy/u);
    expect(startError.message).toMatch(/nft/u);
  });

  test("surfaces the Podman API failure reason in the error message", async () => {
    const fake = makeFakeApi({
      failStartFor: new Set(["lando-bringupapp--database"]),
      startFailureBody: JSON.stringify({
        cause: "bind: permission denied",
        message:
          "rootlessport cannot expose privileged port 80, you can add 'net.ipv4.ip_unprivileged_port_start=80' to /etc/sysctl.conf (currently 1024); APP_SECRET=hunter2",
        response: 500,
      }),
    });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const startError = Array.from(
      exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
    ).find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError).toBeDefined();
    if (startError === undefined) return;
    expect(startError.message).toContain("provider-lando container start failed with HTTP 500.");
    expect(startError.message).toContain("rootlessport cannot expose privileged port 80");
    expect(startError.message).toContain("net.ipv4.ip_unprivileged_port_start=80");
    expect(startError.message).not.toContain("hunter2");
    expect(startError.message).toContain("APP_SECRET=[redacted]");
  });

  test("keeps the base message when the Podman failure body is not JSON", async () => {
    const fake = makeFakeApi({ failStartFor: new Set(["lando-bringupapp--database"]) });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const startError = Array.from(
      exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
    ).find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError).toBeDefined();
    if (startError === undefined) return;
    expect(startError.message).toBe("provider-lando container start failed with HTTP 500.");
  });

  test("redacts credential-like env values in error details", async () => {
    const fake = makeFakeApi({ failCreateFor: new Set(["lando-bringupapp--database"]) });

    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const failures = Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error));
    const startError = failures.find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError).toBeDefined();
    if (startError === undefined) return;
    expect(startError.operation).toBe("bringUp.create");
    expect(startError.service).toBe("database");
    const details = startError.details as { status: number; body: string } | undefined;
    expect(details?.status).toBe(500);
    expect(details?.body).toContain("[redacted]");
    expect(details?.body).not.toContain("hunter2");
  });

  test("RuntimeProvider apply delegates to bringUp", async () => {
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
            podmanApi: fake.api,
          }),
        ),
      ),
    );

    const result = await Effect.runPromise(provider.apply(plan, { reconcile: true }).pipe(Effect.scoped));

    expect(result.changed).toBe(true);
    expect(fake.running.has("lando-bringupapp--node")).toBe(true);
  });

  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "brings up Node and Postgres services against a live Podman socket",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      expect(socketPath).toBeTruthy();
      const api = makePodmanApiClient(socketPath ?? "");
      const liveRequest = api.request;
      if (liveRequest === undefined) {
        throw new Error("missing request client");
      }
      await withLiveDataRoot({ api, prefix: "lando-bringup-live-" }, async (root) => {
        const [nodeHostPort, dbHostPort] = await Promise.all([allocateFreePort(), allocateFreePort()]);
        const slug = root.uniqueName("bringupapp");
        const liveNode: ServicePlan = makeServicePlanFixture({
          ...node,
          mounts: [
            {
              type: "bind",
              role: "app",
              source: root.appRoot,
              target: PortablePath.make("/app"),
              readOnly: false,
              excludes: [],
              includes: [],
              realization: "passthrough",
            },
          ],
          endpoints: [
            {
              kind: "published",
              port: 31080,
              protocol: "http",
              name: "http",
              publication: { bindAddress: "127.0.0.1", hostPort: nodeHostPort },
            },
          ],
        });
        const liveDatabase: ServicePlan = makeServicePlanFixture({
          ...database,
          endpoints: [
            {
              kind: "published",
              port: 55432,
              protocol: "tcp",
              name: "database",
              publication: { bindAddress: "127.0.0.1", hostPort: dbHostPort },
            },
          ],
        });
        const livePlan: AppPlan = makeExecutableAppPlanFixture({
          ...plan,
          id: AppId.make(slug),
          slug,
          root: root.appRoot,
          identity: root.identityFor(),
          networking: root.networkingFor(slug, [liveDatabase.name, liveNode.name]),
          services: { [liveDatabase.name]: liveDatabase, [liveNode.name]: liveNode },
        });
        const helper = await Effect.runPromise(containerHelperTestOptions(api));
        await Effect.runPromise(acquirePlanImages(livePlan, api));
        const result = await Effect.runPromise(bringUp(livePlan, { api, ...helper }));
        expect(result.changed).toBe(true);

        for (const service of Object.values(livePlan.services)) {
          const response = await Effect.runPromise(
            liveRequest({
              method: "GET",
              path: `/containers/${landoServiceContainerName(livePlan.slug, service.name)}/json`,
            }),
          );
          expect(response.status).toBe(200);
          expect(response.body).toContain('"Running":true');
        }

        const responseBody = await waitForHttpBody(`http://127.0.0.1:${nodeHostPort}`, "lando-bringup-ok");
        expect(responseBody).toBe("lando-bringup-ok");
        await waitForTcpPort("127.0.0.1", dbHostPort);
        await Effect.runPromise(
          bringDown(livePlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    // Real Podman create/start/inspect via curl-per-call easily exceeds Bun's
    // default 5s test timeout; allow enough headroom for image-resident
    // services (Node + Postgres) plus stop/delete cleanup.
    60_000,
  );

  test.skipIf(process.platform !== "win32" || resolveLiveProviderSocket() === undefined)(
    "live: Windows provider-lando container reaches host loopback through host.containers.internal",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      expect(socketPath).toBeTruthy();
      const token = "lando-alias-token";
      const server = await startLoopbackAuthServer(token);
      const api = makePodmanApiClient(socketPath ?? "");
      const provider = await Effect.runPromise(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: api,
              platform: "win32",
              resolveContainerHelper: resolveBuiltContainerHelperForTest,
            }),
          ),
        ),
      );
      try {
        await withLiveDataRoot({ api, prefix: "lando-alias-live-" }, async (root) => {
          const aliasPlan = makeAliasProbePlan(root);
          await Effect.runPromise(Effect.scoped(provider.apply(aliasPlan, { reconcile: true })));
          const result = await Effect.runPromise(
            provider.exec(
              { app: aliasPlan.id, service: node.name },
              {
                command: ["node", "-e", aliasProbeScript],
                env: {
                  LANDO_ALIAS_PROBE_URL: `http://host.containers.internal:${server.port}/probe`,
                  LANDO_ALIAS_PROBE_TOKEN: token,
                },
              },
            ),
          );

          expect(result).toEqual({ exitCode: 0, stdout: "alias-ok\n", stderr: "" });
          expect(server.authorization()).toBe(`Bearer ${token}`);
        });
      } finally {
        await server.close();
      }
    },
    120_000,
  );
});
