import { describe, expect, test } from "bun:test";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, inspect, makePodmanApiClient } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { decodeNetworkCreate } from "./network-fixture.ts";
import { bringUp, makeProviderLayer } from "./provider-fixture.ts";
import { snapshotStoragePath, snapshotStorageResponse } from "./snapshot-storage-fixture.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("inspectapp");
const appRoot = AbsolutePath.make("/tmp/lando-inspect-app");

const servicePlan = (name: "node" | "database"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: name === "node" ? "node" : "postgres",
    provider: providerId,
    artifact: { kind: "ref", ref: name === "node" ? "node:22-alpine" : "postgres:16-alpine" },
    command:
      name === "node" ? ["node", "-e", "setInterval(() => {}, 1000)"] : ["postgres", "-c", "port=55434"],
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
              port: 31082,
              protocol: "http",
              name: "http",
              publication: { bindAddress: "127.0.0.1", hostPort: 31082 },
            },
          ]
        : [{ kind: "internal", port: 55434, protocol: "tcp", name: "database" }],
    dependsOn:
      name === "node"
        ? [{ service: ServiceName.make("database"), condition: "service_started", required: true }]
        : [],
  });

const database = servicePlan("database");
const node = servicePlan("node");

const plan: AppPlan = makeExecutableAppPlanFixture({
  id: appId,
  name: "Inspect App",
  slug: "inspectapp",
  root: appRoot,
  provider: providerId,
  services: { [database.name]: database, [node.name]: node },
  primaryService: undefined,
});

const makeFakeApi = () => {
  const running = new Set<string>();
  const existing = new Set<string>();
  const networks = new Map<string, { readonly Id: string }>();
  const calls: EngineHttpRequest[] = [];
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        calls.push(request);
        const containerMatch = request.path.match(/^\/containers\/([^/?]+)(?:\/([^?]+))?/u);
        const name = containerMatch === null ? "" : decodeURIComponent(containerMatch[1] ?? "");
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
        const networkCreate = decodeNetworkCreate(request);
        if (networkCreate !== undefined) {
          networks.set(networkCreate.Name, { Id: `${networkCreate.Name}-id`, ...networkCreate });
          return { status: 201, body: "{}" };
        }
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const reference = decodeURIComponent(request.path.slice("/networks/".length));
          const name = [...networks].find(([, network]) => network.Id === reference)?.[0] ?? reference;
          const network = networks.get(name);
          return { status: network === undefined ? 404 : 200, body: JSON.stringify(network ?? {}) };
        }
        if (request.method === "GET" && action === "json") {
          if (!existing.has(name)) {
            return { status: 404, body: "{}" };
          }
          return {
            status: 200,
            body: JSON.stringify({
              Id: `${name}-id`,
              State: {
                Running: running.has(name),
                Status: running.has(name) ? "running" : "exited",
                StartedAt: running.has(name) ? "2026-05-14T00:00:01Z" : "0001-01-01T00:00:00Z",
              },
            }),
          };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          const createdName = new URL(`http://localhost${request.path}`).searchParams.get("name") ?? "";
          if (existing.has(createdName)) {
            return { status: 409, body: "already exists" };
          }
          existing.add(createdName);
          return { status: 201, body: "{}" };
        }
        if (request.method === "POST" && action === "start") {
          running.add(name);
          return { status: 204, body: "" };
        }
        if (request.method === "POST" && action === "stop") {
          running.delete(name);
          return { status: 204, body: "" };
        }
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        return request.method === "GET" && request.path === snapshotStoragePath
          ? snapshotStorageResponse("original")
          : { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
  };

  return { api, calls, existing, running };
};

describe("provider-lando inspect", () => {
  test("returns one structured snapshot per service without mutating provider state", async () => {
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

    await Effect.runPromise(provider.apply(plan, { reconcile: true }).pipe(Effect.scoped));
    const snapshots = await Effect.runPromise(provider.list({ app: appId }));

    expect(snapshots).toHaveLength(2);
    expect(snapshots.map((snapshot) => String(snapshot.service)).sort()).toEqual(["database", "node"]);
    for (const snapshot of snapshots) {
      expect(snapshot.status).toBe("running");
      expect(snapshot.containerId).toBe(`lando-inspectapp--${snapshot.service}-id`);
      expect(snapshot.publications).toEqual({ status: "unknown" });
    }
    const callsBeforeInspect = fake.calls.length;
    await Effect.runPromise(provider.inspect({ app: appId, service: node.name }));
    const inspectCalls = fake.calls.slice(callsBeforeInspect);
    expect(inspectCalls.every((call) => call.method === "GET")).toBe(true);
    expect(fake.running.size).toBe(2);
  });

  test("reports a stopped service without starting or removing it", async () => {
    const fake = makeFakeApi();
    fake.existing.add("lando-inspectapp--node");

    const snapshot = await Effect.runPromise(
      inspect(plan, { app: appId, service: node.name }, { api: fake.api }),
    );

    expect(snapshot).toMatchObject({
      app: appId,
      service: node.name,
      providerId,
      status: "exited",
      containerId: "lando-inspectapp--node-id",
      publications: { status: "unknown" },
    });
    expect(fake.calls).toEqual([{ method: "GET", path: "/containers/lando-inspectapp--node/json" }]);
  });

  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "inspects live Podman services after bringUp",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      expect(socketPath).toBeTruthy();
      const api = makePodmanApiClient(socketPath ?? "");

      await withLiveDataRoot({ api, prefix: "lando-inspect-live-" }, async (root) => {
        const hostPort = await allocateFreePort();
        const slug = root.uniqueName("inspectapp");
        const liveAppId = AppId.make(slug);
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
              port: 31082,
              protocol: "http",
              name: "http",
              publication: { bindAddress: "127.0.0.1", hostPort },
            },
          ],
        });
        const livePlan: AppPlan = makeExecutableAppPlanFixture({
          ...plan,
          id: liveAppId,
          slug,
          root: root.appRoot,
          identity: root.identityFor(),
          networking: root.networkingFor(slug, [database.name, liveNode.name]),
          services: { [database.name]: database, [liveNode.name]: liveNode },
        });
        const helper = await Effect.runPromise(containerHelperTestOptions(api));
        await Effect.runPromise(acquirePlanImages(livePlan, api));
        await Effect.runPromise(bringUp(livePlan, { api, ...helper }));
        const snapshot = await Effect.runPromise(
          inspect(livePlan, { app: liveAppId, service: liveNode.name }, { api }),
        );

        expect(snapshot.status).toBe("running");
        expect(snapshot.publications).toEqual({
          status: "present",
          bindings: [
            {
              port: 31082,
              transport: "tcp",
              bindAddress: "127.0.0.1",
              hostPort,
            },
          ],
        });
        await Effect.runPromise(
          bringDown(livePlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    60_000,
  );
});
