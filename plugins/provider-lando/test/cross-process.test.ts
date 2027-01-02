import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import {
  HOST_PROXY_CONTAINER_LANDO,
  HOST_PROXY_CONTAINER_SOCKET,
  stripHostProxyRunLando,
} from "@lando/engine/subsystems/host-proxy/transport-feature";
import { appliedPlanPath, loadAppliedPlanStrict } from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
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
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import type { PodmanServiceRunner } from "../src/podman-service-runner.ts";
import { decodeNetworkCreate } from "./network-fixture.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { makeProviderLayer, podmanMarkerResponseFor } from "./provider-fixture.ts";
import { installLinuxRuntimeFixture } from "./support/installed-runtime-fixture.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("crossprocessapp");
const appRoot = AbsolutePath.make("/tmp/lando-crossprocess-app");

const servicePlan = (name: "web" | "database"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: name === "web" ? "node" : "postgres",
    provider: providerId,
    artifact: { kind: "ref", ref: name === "web" ? "node:22-alpine" : "postgres:16-alpine" },
    command: name === "web" ? ["node", "-e", "setInterval(() => {}, 1000)"] : ["postgres"],
    environment: name === "web" ? {} : { POSTGRES_PASSWORD: "lando", POSTGRES_DB: "lando" },
    mounts:
      name === "database"
        ? [
            {
              type: "volume",
              store: "crossprocessapp_database_data",
              target: PortablePath.make("/var/lib/postgresql/data"),
              readOnly: false,
            },
          ]
        : [],
    endpoints:
      name === "web"
        ? [{ kind: "internal", port: 31082, protocol: "http", name: "http" }]
        : [{ kind: "internal", port: 55434, protocol: "tcp", name: "database" }],
    dependsOn:
      name === "web"
        ? [{ service: ServiceName.make("database"), condition: "service_started", required: true }]
        : [],
  });

const web = servicePlan("web");
const database = servicePlan("database");
const plan: AppPlan = makeExecutableAppPlanFixture({
  id: appId,
  name: "Cross Process App",
  slug: "crossprocessapp",
  root: appRoot,
  provider: providerId,
  services: { [database.name]: database, [web.name]: web },
  stores: [{ name: "crossprocessapp_database_data", scope: "app", kind: "data" }],
  primaryService: undefined,
});

const hostProxyPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    ...plan.services,
    [web.name]: makeServicePlanFixture({
      ...web,
      environment: {
        LANDO_APP_NAME: "demo",
        LANDO_HOST_PROXY_TRANSPORT: "unix-socket",
        LANDO_HOST_PROXY_SOCKET: HOST_PROXY_CONTAINER_SOCKET,
        LANDO_HOST_PROXY_TOKEN: "secret-token",
        LANDO_HOST_PROXY_SESSION: "session-id",
        LANDO_HOST_PROXY_APP: "crossprocessapp",
        LANDO_HOST_PROXY_DEPTH: "0",
      },
      mounts: [
        {
          type: "bind",
          source: "/tmp/run/container",
          target: PortablePath.make("/run/lando/host-proxy"),
          readOnly: true,
          realization: "passthrough",
        },
        {
          type: "bind",
          source: "/tmp/lando-shim",
          target: PortablePath.make(HOST_PROXY_CONTAINER_LANDO),
          readOnly: true,
          realization: "passthrough",
        },
      ],
    }),
  },
  primaryService: plan.primaryService,
});

const fileExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

type RuntimeServiceCall =
  | ["launch", string]
  | ["isAlive", number]
  | ["isServiceProcess", number, string]
  | ["terminate", number];

const unavailable = () =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "podman-api",
    message: "unreachable",
    remediation: "test remediation",
  });

const runtimePaths = (dir: string) => ({
  runtimeBinDir: join(dir, "bin"),
  runtimeStorageDir: join(dir, "storage"),
  runtimeRunDir: join(dir, "run"),
  runtimeConfigDir: join(dir, "config"),
  providerSocketPath: join(dir, "podman.sock"),
  providerPidPath: join(dir, "podman.pid"),
});

const canonicalRuntimeArgs = (paths: ReturnType<typeof runtimePaths>) =>
  JSON.stringify([
    "--root",
    paths.runtimeStorageDir,
    "--runroot",
    paths.runtimeRunDir,
    "--config",
    paths.runtimeConfigDir,
    "--storage-opt",
    `overlay.mount_program=${paths.runtimeBinDir}/fuse-overlayfs`,
    "system",
    "service",
    "--time=0",
    `unix://${paths.providerSocketPath}`,
  ]);

const fakeServiceRunner = (
  calls: RuntimeServiceCall[],
  isAlive: (pid: number) => boolean,
  onLaunch: (pid: number) => void,
): PodmanServiceRunner => ({
  launch: (spec) =>
    Effect.sync(() => {
      calls.push(["launch", JSON.stringify(spec.args)]);
      const pid = 9999 + calls.filter((call) => call[0] === "launch").length;
      onLaunch(pid);
      return pid;
    }),
  isAlive: (pid) =>
    Effect.sync(() => {
      calls.push(["isAlive", pid]);
      return isAlive(pid);
    }),
  isServiceProcess: (pid, spec) =>
    Effect.sync(() => {
      calls.push(["isServiceProcess", pid, JSON.stringify(spec.args)]);
      return isAlive(pid);
    }),
  terminate: (pid) =>
    Effect.sync(() => {
      calls.push(["terminate", pid]);
    }),
});

const makeFakePodmanState = (options: { readonly failVolumeRemove?: () => boolean } = {}) => {
  const running = new Set<string>();
  const existing = new Set<string>();
  const networks = new Set<string>();
  const networkDetails = new Map<string, object>();
  const containerLabels = new Map<string, Readonly<Record<string, string>>>();
  const volumes = new Set<string>(plan.stores.map((store) => store.name));
  const volumeLabels = new Map<string, Readonly<Record<string, string>>>(
    plan.stores.map((store): readonly [string, Readonly<Record<string, string>>] => [
      store.name,
      volumeCreationLabels(plan, store),
    ]),
  );
  const calls: EngineHttpRequest[] = [];

  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        const marker = podmanMarkerResponseFor(request);
        if (marker !== undefined) return marker;
        calls.push(request);
        if (request.path === "/info") return { status: 200, body: '{"ID":"test-daemon"}' };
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
          const body = request.body as { Name?: string; Labels?: Readonly<Record<string, string>> };
          const requested = body.Name ?? "";
          const existed = volumes.has(requested);
          volumes.add(requested);
          if (!existed && body.Labels !== undefined) volumeLabels.set(requested, body.Labels);
          return { status: existed ? 409 : 201, body: "{}" };
        }
        if (request.path === "/volumes")
          return {
            status: 200,
            body: JSON.stringify({
              Volumes: [...volumes].map((Name) => ({ Name, Labels: volumeLabels.get(Name) })),
            }),
          };
        if (request.method === "POST" && request.path.startsWith("/libpod/volumes/prune")) {
          return { status: 200, body: "[]" };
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
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          const created = new URL(`http://localhost${request.path}`).searchParams.get("name") ?? "";
          if (existing.has(created)) {
            return { status: 409, body: "already exists" };
          }
          existing.add(created);
          const body = Schema.decodeUnknownSync(
            Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }),
          )(request.body);
          containerLabels.set(created, body.Labels);
          return { status: 201, body: JSON.stringify({ Id: `${created}-id` }) };
        }
        if (request.method === "GET" && action === "json") {
          if (!existing.has(name)) {
            return { status: 404, body: "{}" };
          }
          return {
            status: 200,
            body: JSON.stringify({
              Id: `${name}-id`,
              Config: { Labels: containerLabels.get(name) },
              State: { Running: running.has(name), Status: running.has(name) ? "running" : "created" },
            }),
          };
        }
        if (request.method === "POST" && action === "start") {
          running.add(name);
          return { status: 204, body: "" };
        }
        if (request.method === "POST" && action === "stop") {
          if (!existing.has(name)) {
            return { status: 404, body: "" };
          }
          const stopped = running.delete(name);
          return { status: stopped ? 204 : 304, body: "" };
        }
        if (request.method === "DELETE" && request.path.startsWith("/containers/")) {
          const deleted = existing.delete(name);
          running.delete(name);
          containerLabels.delete(name);
          return { status: deleted ? 204 : 404, body: "" };
        }
        if (request.method === "GET" && request.path.startsWith("/volumes/")) {
          const volume = decodeURIComponent(request.path.slice("/volumes/".length));
          return {
            status: volumes.has(volume) ? 200 : 404,
            body: JSON.stringify({ Name: volume, Labels: volumeLabels.get(volume) ?? {} }),
          };
        }
        if (request.method === "DELETE" && request.path.startsWith("/volumes/")) {
          if (options.failVolumeRemove?.() === true) return { status: 500, body: "volume busy" };
          const volume = decodeURIComponent(request.path.slice("/volumes/".length));
          const deleted = volumes.delete(volume);
          volumeLabels.delete(volume);
          return { status: deleted ? 204 : 404, body: "" };
        }
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
  };

  return { api, calls, existing, running, networks, networkDetails, volumes };
};

const withStateDir = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-crossprocess-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runOnce = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const appliedPlanState = (stateDir: string) =>
  makePluginStateStore(
    makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
    AbsolutePath.make(stateDir),
    ownerOnlyFileAccess,
  );

describe("provider-lando cross-process state", () => {
  test("persists a host-proxy-sanitized applied plan while applying the runtime plan", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();

      const provider = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );
      await runOnce(provider.apply(hostProxyPlan, { reconcile: false }).pipe(Effect.scoped));

      const persisted = await readFile(appliedPlanPath(stateDir, hostProxyPlan.id), "utf8");
      expect(persisted).not.toContain("LANDO_HOST_PROXY_TOKEN");
      expect(persisted).not.toContain("LANDO_HOST_PROXY_SESSION");
      expect(persisted).not.toContain("LANDO_HOST_PROXY_SOCKET");
      expect(persisted).not.toContain("LANDO_HOST_PROXY_DEPTH");
      expect(persisted).not.toContain("host-proxy.sock");
      expect(persisted).not.toContain("/tmp/run/container");
      expect(persisted).not.toContain(HOST_PROXY_CONTAINER_LANDO);

      const createdBodies = fake.calls
        .filter((call) => call.method === "POST" && call.path.startsWith("/containers/create"))
        .map((call) => JSON.stringify(call.body));
      expect(createdBodies.join("\n")).toContain("LANDO_HOST_PROXY_TOKEN");
    });
  });

  test("sequential non-reconciling global service applies retain both services in persisted state", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();
      const provider = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              appliedPlanStateDir: stateDir,
              platform: "linux",
            }),
          ),
        ),
      );
      const first = { ...plan, services: { [database.name]: database } };
      const second = { ...plan, services: { [web.name]: { ...web, dependsOn: [] } } };
      await runOnce(provider.apply(first, { reconcile: false }).pipe(Effect.scoped));
      await runOnce(provider.apply(second, { reconcile: false }).pipe(Effect.scoped));

      const freshProvider = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              appliedPlanStateDir: stateDir,
              platform: "linux",
            }),
          ),
        ),
      );
      const services = await runOnce(freshProvider.list({ app: plan.id }));
      expect(services.map((service) => String(service.service)).sort()).toEqual(["database", "web"]);

      // Forced recreation alone still merges; only a complete apply replaces the record.
      await runOnce(provider.apply(first, { reconcile: true }).pipe(Effect.scoped));
      const recreated = await runOnce(loadAppliedPlanStrict(appliedPlanState(stateDir), plan.id));
      expect(Object.keys(recreated?.services ?? {}).sort()).toEqual(["database", "web"]);

      await runOnce(provider.apply(first, { reconcile: false, complete: true }).pipe(Effect.scoped));
      const replaced = await runOnce(loadAppliedPlanStrict(appliedPlanState(stateDir), plan.id));
      expect(Object.keys(replaced?.services ?? {})).toEqual(["database"]);
    });
  });

  test("concurrent non-reconciling service applies retain both services", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();
      const makeProvider = () =>
        runOnce(
          RuntimeProvider.pipe(
            Effect.provide(
              makeProviderLayer({
                sanitizeAppliedPlan: stripHostProxyRunLando,
                podmanApi: fake.api,
                stateDir,
                appliedPlanState: appliedPlanState(stateDir),
                appliedPlanStateDir: stateDir,
                platform: "linux",
              }),
            ),
          ),
        );
      const [providerA, providerB] = await Promise.all([makeProvider(), makeProvider()]);
      const first = { ...plan, services: { [database.name]: database } };
      const second = { ...plan, services: { [web.name]: { ...web, dependsOn: [] } } };

      await Promise.all([
        runOnce(providerA.apply(first, { reconcile: false }).pipe(Effect.scoped)),
        runOnce(providerB.apply(second, { reconcile: false }).pipe(Effect.scoped)),
      ]);

      const persisted = await runOnce(loadAppliedPlanStrict(appliedPlanState(stateDir), plan.id));
      expect(Object.keys(persisted?.services ?? {}).sort()).toEqual(["database", "web"]);
    });
  });

  test("a fresh provider layer can list an app applied by an earlier layer", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();

      const providerA = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              appliedPlanStateDir: stateDir,
              platform: "linux",
            }),
          ),
        ),
      );
      await runOnce(providerA.apply(plan, { reconcile: false }).pipe(Effect.scoped));

      const providerB = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              appliedPlanStateDir: stateDir,
              platform: "linux",
            }),
          ),
        ),
      );

      const snapshots = await runOnce(providerB.list({}));
      expect(snapshots.map((snapshot) => String(snapshot.app))).toContain(String(plan.id));
      expect(snapshots.map((snapshot) => String(snapshot.service)).sort()).toEqual(["database", "web"]);
    });
  });

  test("a fresh provider layer can inspect and destroy an app applied by an earlier layer", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();

      const providerA = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );
      await runOnce(providerA.apply(plan, { reconcile: false }).pipe(Effect.scoped));

      expect(await fileExists(appliedPlanPath(stateDir, plan.id))).toBe(true);
      expect(fake.existing.has("lando-crossprocessapp--database")).toBe(true);
      expect(fake.existing.has("lando-crossprocessapp--web")).toBe(true);

      const providerB = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );

      const snapshot = await runOnce(providerB.inspect({ app: plan.id, service: web.name }));
      expect(snapshot.app).toBe(plan.id);
      expect(snapshot.service).toBe(web.name);
      expect(snapshot.status).toBe("running");

      await runOnce(providerB.bringDown({ app: plan.id }, { containers: "remove", volumes: false }));

      expect(fake.existing.size).toBe(0);
      expect(Array.from(fake.networks)).toEqual(["lando_bridge_network"]);
      expect(fake.volumes.has("crossprocessapp_database_data")).toBe(true);
      expect(await fileExists(appliedPlanPath(stateDir, plan.id))).toBe(false);
    });
  });

  test("destroy with volumes=true removes app-scoped volumes", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();

      const providerA = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );
      await runOnce(providerA.apply(plan, { reconcile: false }).pipe(Effect.scoped));

      const providerB = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );

      await runOnce(providerB.bringDown({ app: plan.id }, { containers: "remove", volumes: true }));

      expect(fake.volumes.has("crossprocessapp_database_data")).toBe(false);
      expect(await fileExists(appliedPlanPath(stateDir, plan.id))).toBe(false);
    });
  });

  test("#2312 teardown after a partial apply removes every network the record and the new plan name", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();
      const provider = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );
      const withNetwork = (services: AppPlan["services"], key: string): AppPlan => ({
        ...plan,
        services,
        networking: {
          perAppBridge: null,
          authoredNetworks: [
            {
              key,
              name: `lando-crossprocessapp_${key}`,
              external: false,
              driver: "bridge",
              members: { [web.name]: { aliases: [] }, [database.name]: { aliases: [] } },
            },
          ],
        },
      });
      const apply = (target: AppPlan) =>
        runOnce(provider.apply(target, { reconcile: false }).pipe(Effect.scoped));
      // Only `database` was applied; `web` is a member of the network but was never recorded.
      await apply(withNetwork({ [database.name]: database }, "old"));
      fake.networks.add("lando-crossprocessapp_new");
      fake.networkDetails.set("lando-crossprocessapp_new", {
        ...fake.networkDetails.get("lando-crossprocessapp_old"),
        Id: "lando-crossprocessapp_new-id",
        Name: "lando-crossprocessapp_new",
      });

      await runOnce(
        provider.bringDown(
          { app: plan.id, plan: withNetwork(plan.services, "new") },
          { containers: "remove", volumes: false, removeState: false },
        ),
      );

      expect([...fake.networks].filter((name) => name.includes("_"))).toEqual([]);
    });
  });

  test("failed volume teardown keeps the applied plan for a fresh-provider retry", async () => {
    await withStateDir(async (stateDir) => {
      let failVolumeRemove = true;
      const fake = makeFakePodmanState({ failVolumeRemove: () => failVolumeRemove });
      const makeProvider = () =>
        runOnce(
          RuntimeProvider.pipe(
            Effect.provide(
              makeProviderLayer({
                sanitizeAppliedPlan: stripHostProxyRunLando,
                podmanApi: fake.api,
                stateDir,
                appliedPlanState: appliedPlanState(stateDir),
                platform: "linux",
              }),
            ),
          ),
        );
      const providerA = await makeProvider();
      await runOnce(providerA.apply(plan, { reconcile: false }).pipe(Effect.scoped));

      const failed = await runOnce(
        Effect.result(providerA.bringDown({ app: plan.id }, { containers: "remove", volumes: true })),
      );
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") {
        expect(failed.failure).toBeInstanceOf(ProviderUnavailableError);
        if (!(failed.failure instanceof ProviderUnavailableError)) throw new Error("expected volume failure");
        expect(failed.failure.operation).toBe("bringDown.volume");
        expect(failed.failure.details).toEqual({
          shutdownObservations: [
            {
              appId: plan.id,
              providerId,
              service: web.name,
              containerId: "lando-crossprocessapp--web-id",
              status: "unknown",
              reason: "not-exited",
            },
            {
              appId: plan.id,
              providerId,
              service: database.name,
              containerId: "lando-crossprocessapp--database-id",
              status: "unknown",
              reason: "not-exited",
            },
          ],
        });
        expect(failed.failure.cause).toBeInstanceOf(ProviderUnavailableError);
        if (!(failed.failure.cause instanceof ProviderUnavailableError))
          throw new Error("expected volume cause");
        expect(failed.failure.cause.providerId).toBe(providerId);
        expect(failed.failure.cause.operation).toBe("bringDown.volume");
        expect(failed.failure.cause.details).toEqual({
          name: "crossprocessapp_database_data",
          body: "volume busy",
        });
      }
      expect(
        fake.calls.filter(
          (call) => call.method === "DELETE" && call.path === "/volumes/crossprocessapp_database_data",
        ),
      ).toHaveLength(1);
      expect(fake.existing.size).toBe(0);
      expect(fake.volumes.has("crossprocessapp_database_data")).toBe(true);
      expect(await fileExists(appliedPlanPath(stateDir, plan.id))).toBe(true);
      expect((await runOnce(loadAppliedPlanStrict(appliedPlanState(stateDir), plan.id)))?.stores).toEqual(
        plan.stores,
      );

      failVolumeRemove = false;
      const providerB = await makeProvider();
      await runOnce(providerB.bringDown({ app: plan.id }, { containers: "remove", volumes: true }));
      expect(fake.volumes.has("crossprocessapp_database_data")).toBe(false);
      expect(await fileExists(appliedPlanPath(stateDir, plan.id))).toBe(false);
      expect(
        fake.calls.filter(
          (call) => call.method === "DELETE" && call.path === "/volumes/crossprocessapp_database_data",
        ),
      ).toHaveLength(2);
    });
  });

  test("stop-style destroy keeps applied state for a later fresh-process inspect", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();

      const providerA = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );
      await runOnce(providerA.apply(plan, { reconcile: false }).pipe(Effect.scoped));

      const providerB = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );
      await runOnce(
        providerB.bringDown({ app: plan.id }, { containers: "remove", volumes: false, removeState: false }),
      );

      expect(await fileExists(appliedPlanPath(stateDir, plan.id))).toBe(true);

      const providerC = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );
      const snapshot = await runOnce(providerC.inspect({ app: plan.id, service: web.name }));

      expect(snapshot.app).toBe(plan.id);
      expect(snapshot.service).toBe(web.name);
      expect(snapshot.status).toBe("absent");
    });
  });

  test("inspect reports an unavailable killed managed runtime without repairing it", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();
      const paths = runtimePaths(stateDir);
      await installLinuxRuntimeFixture(paths.runtimeBinDir);
      const serviceCalls: RuntimeServiceCall[] = [];
      const livePids = new Set<number>();
      const launchCount = () => serviceCalls.filter((call) => call[0] === "launch").length;
      const serviceRunner = fakeServiceRunner(
        serviceCalls,
        (pid) => livePids.has(pid),
        (pid) => livePids.add(pid),
      );
      let runtimeAvailable = true;
      let downloads = 0;
      const pingObservations: string[] = [];
      const requestApi = fake.api.request;
      if (requestApi === undefined) throw new Error("expected request-capable fixture");
      const podmanApi: PodmanApiClient = {
        ...fake.api,
        ping: Effect.gen(function* () {
          if (runtimeAvailable) {
            pingObservations.push("reachable");
            return;
          }
          pingObservations.push("unreachable-after-kill");
          return yield* Effect.fail(unavailable());
        }),
        request: (request) =>
          Effect.suspend(() => (runtimeAvailable ? requestApi(request) : Effect.fail(unavailable()))),
      };

      const provider = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi,
              podmanService: serviceRunner,
              artifactDownload: () => {
                downloads += 1;
                return Effect.fail(unavailable());
              },
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
              ...paths,
            }),
          ),
        ),
      );
      await runOnce(provider.apply(plan, { reconcile: false }).pipe(Effect.scoped));

      const firstLaunches = launchCount();
      expect(firstLaunches).toBe(1);
      expect(serviceCalls).toContainEqual(["launch", canonicalRuntimeArgs(paths)]);
      const firstPid = Number(await readFile(paths.providerPidPath, "utf8"));
      expect(livePids.has(firstPid)).toBe(true);

      const serviceCallsBeforeInspect = [...serviceCalls];
      const pingCountBeforeInspect = pingObservations.length;
      const configFiles = await readdir(paths.runtimeConfigDir);
      const configStats = await Promise.all(
        configFiles.map((file) => stat(join(paths.runtimeConfigDir, file))),
      );
      runtimeAvailable = false;
      livePids.delete(firstPid);

      const result = await runOnce(Effect.result(provider.inspect({ app: plan.id, service: web.name })));

      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") throw new Error("expected unavailable inspection");
      expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
      if (!(result.failure instanceof ProviderUnavailableError)) throw new Error("expected provider failure");
      expect(result.failure.providerId).toBe(providerId);
      expect(result.failure.operation).toBe("podman-api");
      expect(launchCount()).toBe(firstLaunches);
      expect(serviceCalls).toEqual(serviceCallsBeforeInspect);
      expect(downloads).toBe(0);
      expect(pingObservations).toHaveLength(pingCountBeforeInspect);
      expect(await readFile(paths.providerPidPath, "utf8")).toBe(String(firstPid));
      expect(await readdir(paths.runtimeConfigDir)).toEqual(configFiles);
      const afterStats = await Promise.all(
        configFiles.map((file) => stat(join(paths.runtimeConfigDir, file))),
      );
      expect(afterStats.map((info) => info.mtimeMs)).toEqual(configStats.map((info) => info.mtimeMs));
    });
  });

  test("destroy is idempotent across a missing applied-state file", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakePodmanState();

      const provider = await runOnce(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              podmanApi: fake.api,
              stateDir,
              appliedPlanState: appliedPlanState(stateDir),
              platform: "linux",
            }),
          ),
        ),
      );

      await runOnce(provider.bringDown({ app: plan.id }, { containers: "remove", volumes: false }));
    });
  });
});
