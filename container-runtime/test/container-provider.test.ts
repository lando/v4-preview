import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  type VolumeCreationFact,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Deferred, Effect, Schema, Stream } from "effect";
import { buildProviderCapabilities } from "../src/capabilities.ts";
import {
  type ContainerProviderAssemblyOptions,
  assembleContainerRuntimeProvider,
  makeAppliedPlanServiceList,
} from "../src/container-provider.ts";
import {
  dockerLifecycleDialect,
  libpodLifecycleDialect,
  libpodPullDialect,
  libpodWaitDialect,
} from "../src/dialect.ts";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "../src/engine-api.ts";
import { networkOwnershipLabels } from "../src/native-ownership.ts";
import { podmanVolumeCreationLabels } from "../src/podman/bring-up.ts";
import { makePodmanStorageIdentity } from "../src/podman/storage-identity.ts";
import { noPlanErrorFactory, withAppStorageActivation } from "../src/provider-assembly.ts";
import { fixtureHelperOptions } from "./support/exec-supervision.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { storageMarkerName } from "./support/fake-engine-assets.ts";

const providerId = ProviderId.make("test-provider");
const ctx: ProviderErrorContext = {
  providerId: "test-provider",
  remediation: "Retry after inspecting the runtime.",
  env: {},
};
const baseCapabilities = buildProviderCapabilities({
  bindMounts: true,
  bindMountPerformance: "native",
  serviceHealth: "none",
  tlsCertificates: "none",
  rootless: true,
  composeSpec: "none",
  providerExtensions: [],
});
const makeNoPlanError = noPlanErrorFactory({
  providerId: "test-provider",
  implementer: "test-provider",
  remediation: "Run `lando start` first.",
});

const makePlan = (appName = "demo-app", serviceName = "web"): AppliedAppPlan => ({
  id: AppId.make(appName),
  name: appName,
  slug: appName,
  root: AbsolutePath.make(`/tmp/${appName}`),
  provider: providerId,
  services: {
    [ServiceName.make(serviceName)]: {
      name: ServiceName.make(serviceName),
      type: "generic",
      provider: providerId,
      artifact: { kind: "ref", ref: "alpine:3.20" },
      environment: {},
      processUser: { source: "image" },
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: {
        resolvedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
        source: "container-provider.test",
        runtime: 4,
      },
      extensions: {},
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    source: "container-provider.test",
    runtime: 4,
  },
  extensions: {},
});

const dockerLogFrame = (line: string): Uint8Array => {
  const payload = new TextEncoder().encode(line);
  const frame = new Uint8Array(8 + payload.length);
  frame[0] = 1;
  frame[4] = (payload.length >>> 24) & 0xff;
  frame[5] = (payload.length >>> 16) & 0xff;
  frame[6] = (payload.length >>> 8) & 0xff;
  frame[7] = payload.length & 0xff;
  frame.set(payload, 8);
  return frame;
};

const assemble = (
  api: EngineHttpApi | undefined,
  overrides: Partial<Pick<ContainerProviderAssemblyOptions, "lifecycle" | "serviceOverrides">> & {
    readonly events?: unknown[];
    readonly containerHelper?: true;
    readonly virginPodman?: true;
    readonly dockerCompat?: true;
  } = {},
) => {
  const events = overrides.events ?? [];
  const memory = overrides.virginPodman === true ? makeTestStateStore().service : undefined;
  return assembleContainerRuntimeProvider({
    providerId,
    providerName: "test-provider",
    platform: "linux",
    ctx,
    ...(api === undefined ? {} : { api }),
    ...(api === undefined || overrides.virginPodman !== true
      ? {}
      : { podmanStorage: makePodmanStorageIdentity(api, "unix:///test.sock", ctx) }),
    ...(overrides.containerHelper === undefined
      ? { capabilities: baseCapabilities }
      : {
          capabilities: {
            ...baseCapabilities,
            hostProxy: { containerTargets: [fixtureHelperOptions.helperTarget] },
          },
          resolveContainerHelper: fixtureHelperOptions.resolveContainerHelper,
        }),
    dialect: {
      ...(overrides.dockerCompat === true ? { lifecycle: dockerLifecycleDialect } : {}),
      pull: libpodPullDialect,
      wait: libpodWaitDialect,
      volumeCreationLabels: podmanVolumeCreationLabels,
    },
    appliedState: {
      ...(memory === undefined
        ? {}
        : {
            store: {
              ...makePluginStateStore(memory, AbsolutePath.make("/fixture-state"), {
                enforce: async () => undefined,
                verify: async () => undefined,
              }),
              withLock: memory.withLock,
            },
          }),
      load: () => Effect.succeed(undefined),
      persist: () => Effect.void,
      remove: () => Effect.void,
      noPlanError: makeNoPlanError,
    },
    eventService: {
      publish: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
    },
    ...(overrides.lifecycle === undefined ? {} : { lifecycle: overrides.lifecycle }),
    ...(overrides.serviceOverrides === undefined ? {} : { serviceOverrides: overrides.serviceOverrides }),
  });
};

test.each([
  ["activation", true],
  ["apply", true],
  ["ephemeral service", true],
  ["apply", false],
] as const)(
  "Podman refuses authored marker storage before initializing it: %s (compatibility=%s)",
  async (operation, dockerCompat) => {
    const service = ServiceName.make("web");
    const plan = {
      ...makePlan("reserved-app", service),
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          provider: providerId,
          mounts:
            operation === "apply"
              ? []
              : [
                  {
                    type: "volume",
                    store: storageMarkerName,
                    target: PortablePath.make("/data"),
                    readOnly: true,
                  },
                ],
        }),
      },
      ...(operation === "apply"
        ? { stores: [{ name: storageMarkerName, scope: "app", kind: "data" }] as const }
        : {}),
    };
    const engine = new FakeEngine();
    engine.assets.storageIdentity = undefined;
    const { operations } = assemble(
      { request: (input) => engine.request(input).pipe(Effect.orDie) },
      { virginPodman: true, ...(dockerCompat ? { dockerCompat: true } : {}) },
    );
    const action = () => {
      switch (operation) {
        case "activation":
          return withAppStorageActivation(operations, plan, Effect.void);
        case "apply":
          return operations.apply(plan, { reconcile: false }).pipe(Effect.asVoid);
        case "ephemeral service":
          return Effect.scoped(
            Stream.runDrain(
              operations.runEphemeralService({ app: plan.id, service, plan }, { command: ["true"] }),
            ),
          );
        default:
          return operation satisfies never;
      }
    };
    const result = await Effect.runPromise(action().pipe(Effect.result));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "VolumeOperationError", store: storageMarkerName },
    });
    expect(engine.httpRequests.filter(({ method }) => method !== "GET")).toEqual([]);
    expect(engine.assets.storageIdentity).toBeUndefined();
  },
);

describe("assembleContainerRuntimeProvider", () => {
  test("wires inspectResourceNames when an engine API is present and omits it when absent", async () => {
    const withoutApi = assemble(undefined);
    expect("inspectResourceNames" in withoutApi.operations).toBe(false);

    const requests: EngineHttpRequest[] = [];
    const withApi = assemble({
      request: (req) => {
        requests.push(req);
        if (req.path.startsWith("/volumes")) {
          return Effect.succeed({
            status: 200,
            body: JSON.stringify({ Volumes: [{ Name: "lando_vol_a" }, { Name: "lando_vol_b" }] }),
          });
        }
        return Effect.succeed({ status: 404, body: "" });
      },
    });

    const inspect = withApi.operations.inspectResourceNames;
    expect(inspect).toBeDefined();
    if (inspect === undefined) return;
    const names = await Effect.runPromise(inspect({ kind: "volume", limit: 4 }));
    expect(names).toEqual(["lando_vol_a", "lando_vol_b"]);
    expect(requests.some((req) => req.path.startsWith("/volumes"))).toBe(true);
  });

  test("publishes pull progress events through eventService and runs beforeArtifactWrite on pullArtifact", async () => {
    const events: unknown[] = [];
    const trace: string[] = [];
    const api: EngineHttpApi = {
      request: (req) => {
        if (req.method === "GET" && req.path.includes("/images/")) {
          return Effect.succeed({
            status: 200,
            body: JSON.stringify({
              Id: "sha256:1111",
              RepoDigests: ["docker.io/library/alpine@sha256:abcdef"],
            }),
          });
        }
        return Effect.succeed({ status: 200, body: "{}" });
      },
      stream: () =>
        Stream.make(
          new TextEncoder().encode(
            `${JSON.stringify({ stream: "Trying to pull docker.io/library/alpine:3.20...\n" })}\n${JSON.stringify({ id: "sha256:1111" })}\n`,
          ),
        ),
    };
    const assembled = assemble(api, {
      events,
      lifecycle: {
        beforeArtifactWrite: (effect) =>
          Effect.sync(() => {
            trace.push("beforeArtifactWrite");
          }).pipe(Effect.andThen(effect)),
      },
    });

    const result = await Effect.runPromise(
      assembled.operations.pullArtifact({ ref: "docker.io/library/alpine:3.20", policy: "always" }),
    );

    expect(trace).toEqual(["beforeArtifactWrite"]);
    expect(result).toEqual({
      providerId,
      ref: "docker.io/library/alpine:3.20",
      digest: "sha256:abcdef",
      imageId: "sha256:1111",
    });
    expect(events.length).toBeGreaterThan(0);
  });

  test("findArtifact reads the engine's copy without beforeArtifactWrite", async () => {
    const reference = "docker.io/library/alpine:3.20";
    const requests: string[] = [];
    let status = 200;
    const { operations } = assemble(
      {
        request: ({ method, path }) => {
          requests.push(`${method} ${path}`);
          return Effect.succeed({
            status,
            body: JSON.stringify({ RepoDigests: ["docker.io/library/alpine@sha256:abcdef"] }),
          });
        },
        stream: () => Stream.die("a lookup must not pull"),
      },
      { lifecycle: { beforeArtifactWrite: () => Effect.die("a lookup must not prepare the runtime") } },
    );
    const { findArtifact: find } = operations;

    expect(await Effect.runPromise(find({ ref: reference }))).toEqual({
      providerId,
      ref: reference,
      digest: "sha256:abcdef",
    });
    status = 404;
    expect(await Effect.runPromise(find({ ref: reference }))).toBeUndefined();
    status = 500;
    expect(await Effect.runPromise(Effect.flip(find({ ref: reference })))).toMatchObject({
      _tag: "ProviderUnavailableError",
      operation: "findArtifact",
    });
    expect(requests).toHaveLength(3);
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
  });

  test("falls back to labeled container discovery for logs when no applied plan exists", async () => {
    const app = AppId.make("unplanned-app");
    const service = ServiceName.make("web");
    const api: EngineHttpApi = {
      request: (req) => {
        if (req.path.startsWith("/containers/json")) {
          return Effect.succeed({
            status: 200,
            body: JSON.stringify([
              {
                Id: "cid-unplanned",
                Names: ["/lando-unplanned-app--web"],
                State: "running",
                Labels: {
                  "dev.lando.app": app,
                  "dev.lando.service": service,
                  "dev.lando.app-root": AbsolutePath.make("/tmp/unplanned"),
                },
              },
            ]),
          });
        }
        return Effect.succeed({ status: 404, body: "" });
      },
      stream: (req) => {
        if (req.path.startsWith("/containers/cid-unplanned/logs")) {
          return Stream.make(dockerLogFrame("hello from unplanned container\n"));
        }
        return Stream.empty;
      },
    };
    const assembled = assemble(api);

    const chunks = await Effect.runPromise(
      Stream.runCollect(assembled.operations.logs({ app, service }, { follow: false })),
    );

    expect([...chunks].map((chunk) => chunk.line)).toEqual(["hello from unplanned container"]);
  });

  test("logs of one container by id keep since and tail, and a removed container has none", async () => {
    const requested: string[] = [];
    const api: EngineHttpApi = {
      request: () => Effect.succeed({ status: 404, body: "" }),
      stream: (req) => {
        requested.push(req.path);
        return req.path.startsWith("/containers/cid-stopped/logs")
          ? Stream.make(dockerLogFrame("stopped line\n"))
          : Stream.fail(
              new ProviderUnavailableError({
                providerId: String(providerId),
                operation: "logs",
                message: "no such container",
                remediation: "Start the service.",
                details: { status: 404 },
              }),
            );
      },
    };
    const assembled = assemble(api);
    const read = (containerId: string) =>
      Effect.runPromise(
        Stream.runCollect(
          assembled.operations.logs(
            { app: AppId.make("app"), service: ServiceName.make("web"), containerId },
            { follow: false, tail: 200, since: "1791590400", sources: [] },
          ),
        ),
      );

    expect((await read("cid-stopped")).map(({ line }) => line)).toEqual(["stopped line"]);
    expect(await read("cid-removed")).toEqual([]);
    const query = new URL(requested[0] ?? "", "http://engine").searchParams;
    expect([query.get("tail"), query.get("since")]).toEqual(["200", "1791590400"]);
  });

  test("applies lifecycle.wrap, beforeRestart, and afterRestart uniformly on restart", async () => {
    const plan = makePlan("global", "proxy");
    const trace: string[] = [];
    const api: EngineHttpApi = {
      request: (req) => {
        trace.push(`${req.method} ${req.path}`);
        return Effect.succeed({ status: 204, body: "" });
      },
    };
    const assembled = assemble(api, {
      lifecycle: {
        beforeOperation: (op) =>
          Effect.sync(() => {
            trace.push(`beforeOperation:${op}`);
          }),
        wrap: (appId, op, body) =>
          Effect.sync(() => {
            trace.push(`wrap:enter:${appId}:${op}`);
          }).pipe(
            Effect.andThen(body),
            Effect.tap(() =>
              Effect.sync(() => {
                trace.push(`wrap:exit:${appId}:${op}`);
              }),
            ),
          ),
        beforeRestart: (incoming, _target, { resolvePlan }) =>
          resolvePlan(incoming.id).pipe(
            Effect.map((cached) => {
              trace.push(`beforeRestart:${cached === undefined ? "uncached" : cached.id}`);
              return incoming;
            }),
          ),
        afterRestart: (active, target) =>
          Effect.sync(() => {
            trace.push(`afterRestart:${active.id}:${target.service}`);
          }),
      },
    });

    await Effect.runPromise(
      assembled.operations.restart({ app: plan.id, service: ServiceName.make("proxy"), plan }),
    );

    expect(trace).toEqual([
      "beforeOperation:restart",
      "wrap:enter:global:restart",
      "beforeRestart:uncached",
      "GET /containers/lando-global--proxy/json",
      "POST /containers/lando-global--proxy/restart",
      "afterRestart:global:proxy",
      "wrap:exit:global:restart",
    ]);
  });

  test.each([
    { case: "keeps planned network names", transform: false, renamed: false },
    { case: "flags network names a plan transform renames at start", transform: true, renamed: true },
  ])("describeCreateConfig $case", ({ transform, renamed }) => {
    // Given a provider whose apply does or does not rename networks for its machine
    const plan = makePlan("describe-app", "web");
    const assembled = assemble(undefined, transform ? { lifecycle: { transformPlan: Effect.succeed } } : {});
    // When
    const web = plan.services[ServiceName.make("web")];
    if (web === undefined) throw new TypeError("Expected the web service");
    const described = assembled.operations.describeCreateConfig?.(plan, web);
    // Then the logical names are never presented as the names the container joins
    expect(described?.status).toBe("described");
    expect(described?.status === "described" && described.completedAtStart.includes("network-names")).toBe(
      renamed,
    );
  });

  test("wires resolveBringDownPlan, transformPlan, wrap, and afterBringDown in order on bringDown", async () => {
    const plan = makePlan("teardown-app", "web");
    const trace: string[] = [];
    const api: EngineHttpApi = {
      request: (req) => {
        trace.push(`${req.method} ${req.path}`);
        if (req.method === "GET" && req.path.startsWith("/containers/json")) {
          return Effect.succeed({ status: 200, body: "[]" });
        }
        if (req.method === "GET") return Effect.succeed({ status: 404, body: "" });
        return Effect.succeed({ status: 204, body: "" });
      },
    };
    const assembled = assemble(api, {
      lifecycle: {
        wrap: (appId, op, body) =>
          Effect.sync(() => {
            trace.push(`wrap:enter:${appId}:${op}`);
          }).pipe(
            Effect.andThen(body),
            Effect.tap(() =>
              Effect.sync(() => {
                trace.push(`wrap:exit:${appId}:${op}`);
              }),
            ),
          ),
        resolveBringDownPlan: (target, { resolvePlan }) =>
          resolvePlan(target.app).pipe(
            Effect.map((cached) => {
              trace.push(`resolveBringDownPlan:${cached === undefined ? "none" : cached.id}`);
              return { plan: target.plan ?? cached };
            }),
          ),
        transformPlan: (incoming) =>
          Effect.sync(() => {
            trace.push(`transformPlan:${incoming.id}`);
            return incoming;
          }),
        afterBringDown: (physical) =>
          Effect.sync(() => {
            trace.push(`afterBringDown:${physical.id}`);
          }),
      },
    });
    assembled.planState.appliedPlans.plans.set(plan.id, plan);

    const outcome = await Effect.runPromise(
      assembled.operations.bringDown({ app: plan.id }, { containers: "stop" }),
    );

    expect(outcome.kind).toBe("stopped");
    expect(trace[0]).toBe("wrap:enter:teardown-app:bringDown");
    expect(trace[1]).toBe("resolveBringDownPlan:teardown-app");
    expect(trace[2]).toBe("transformPlan:teardown-app");
    expect(trace.at(-2)).toBe("afterBringDown:teardown-app");
    expect(trace.at(-1)).toBe("wrap:exit:teardown-app:bringDown");
  });

  test("#2312 bringDown removes the networks both the recorded and the requested plan name", async () => {
    const withNetwork = (plan: AppliedAppPlan, key: string, member: string): AppliedAppPlan => ({
      ...plan,
      networking: {
        perAppBridge: null,
        authoredNetworks: [
          {
            key,
            name: `lando-app-${key}`,
            external: false,
            driver: "bridge",
            members: { [ServiceName.make(member)]: { aliases: [] } },
          },
        ],
      },
    });
    const base = makePlan("teardown-app", "web");
    // A start that failed partway records the full networking beside only the services it applied.
    const recorded = withNetwork(base, "recorded", "never-applied");
    const requested = withNetwork(base, "requested", "web");
    const deleted: string[] = [];
    const assembled = assemble(
      {
        request: (req) => {
          if (req.method === "GET" && req.path.startsWith("/containers/json"))
            return Effect.succeed({ status: 200, body: "[]" });
          if (req.method === "GET" && req.path.startsWith("/networks/"))
            return Effect.succeed({
              status: 200,
              body: JSON.stringify({
                Id: `id-${req.path.slice("/networks/".length)}`,
                Labels: networkOwnershipLabels(recorded),
              }),
            });
          if (req.method === "GET") return Effect.succeed({ status: 404, body: "" });
          deleted.push(req.path);
          return Effect.succeed({ status: 204, body: "" });
        },
      },
      {
        lifecycle: {
          resolveBringDownPlan: () => Effect.succeed({ plan: recorded, recordedPlan: recorded }),
        },
      },
    );

    await Effect.runPromise(
      assembled.operations.bringDown(
        { app: base.id, plan: requested },
        { containers: "remove", volumes: false, removeState: false },
      ),
    );

    expect(deleted).toEqual(["/networks/id-lando-app-recorded", "/networks/id-lando-app-requested"]);
  });

  test("runs transformPlan and fresh mutation-plan resolution inside lifecycle.wrap on apply", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-container-provider-apply-"));
    const access = { enforce: async () => undefined, verify: async () => undefined };
    const stateStore = makePluginStateStore(
      makeStateStore({ privateFileAccess: access }),
      AbsolutePath.make(root),
      access,
    );
    const plan: AppliedAppPlan = { ...makePlan("global", "proxy"), services: {} };
    const trace: string[] = [];
    const api: EngineHttpApi = {
      request: (req) => {
        if (req.method === "GET" && req.path.startsWith("/containers/json")) {
          return Effect.succeed({ status: 200, body: "[]" });
        }
        return Effect.succeed({ status: 200, body: "{}" });
      },
    };
    let persistedPlan: AppliedAppPlan | undefined;
    try {
      const assembled = assembleContainerRuntimeProvider({
        providerId,
        providerName: "test-provider",
        platform: "linux",
        ctx,
        api,
        capabilities: baseCapabilities,
        dialect: {
          pull: libpodPullDialect,
          wait: libpodWaitDialect,
          volumeCreationLabels: podmanVolumeCreationLabels,
        },
        appliedState: {
          store: stateStore,
          load: () =>
            Effect.sync(() => {
              trace.push(`load:${persistedPlan === undefined ? "none" : persistedPlan.name}`);
              return persistedPlan;
            }),
          persist: (_store, next) =>
            Effect.sync(() => {
              trace.push(`persist:${next.name}`);
              persistedPlan = next;
            }),
          remove: () => Effect.void,
          noPlanError: makeNoPlanError,
        },
        lifecycle: {
          prepareApplyPlan: () =>
            Effect.sync(() => {
              trace.push("prepareApplyPlan");
              // Simulate a concurrent apply committing while this apply waits for `wrap`.
              persistedPlan = { ...plan, name: "updated-before-lock" };
            }),
          wrap: (appId, op, body) =>
            Effect.sync(() => {
              trace.push(`wrap:enter:${appId}:${op}`);
            }).pipe(
              Effect.andThen(body),
              Effect.tap(() =>
                Effect.sync(() => {
                  trace.push(`wrap:exit:${appId}:${op}`);
                }),
              ),
            ),
          transformPlan: (incoming) =>
            Effect.sync(() => {
              trace.push(`transformPlan:${incoming.name}`);
              return incoming;
            }),
          afterApply: (physical) =>
            Effect.sync(() => {
              trace.push(`afterApply:${physical.id}`);
            }),
        },
      });

      await Effect.runPromise(assembled.operations.apply(plan, { reconcile: false }));

      expect(trace).toEqual([
        "load:none",
        "prepareApplyPlan",
        "wrap:enter:global:apply",
        "load:updated-before-lock",
        "transformPlan:global",
        "transformPlan:updated-before-lock",
        "afterApply:global",
        "load:updated-before-lock",
        "persist:global",
        "wrap:exit:global:apply",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("apply refuses a plan whose second service cannot be lowered before any lifecycle or engine work", async () => {
    // Given
    const valid = makePlan("preflight-app", "web");
    const web = valid.services[ServiceName.make("web")];
    if (web === undefined) throw new TypeError("Missing fixture service");
    const worker = { ...web, name: ServiceName.make("worker"), extensions: { compose: { cap_add: 42 } } };
    const plan: AppliedAppPlan = { ...valid, services: { ...valid.services, [worker.name]: worker } };
    const requests: EngineHttpRequest[] = [];
    const trace: string[] = [];
    const record = (step: string) =>
      Effect.sync(() => {
        trace.push(step);
      });
    const assembled = assemble(
      {
        request: (request) =>
          Effect.sync(() => {
            requests.push(request);
            return { status: 500, body: "{}" };
          }),
      },
      {
        lifecycle: {
          prepareApplyPlan: () => record("prepareApplyPlan"),
          wrap: (_appId, _op, body) => record("wrap").pipe(Effect.andThen(body)),
          transformPlan: (incoming) => record("transformPlan").pipe(Effect.as(incoming)),
        },
      },
    );

    // When
    const failure = await Effect.runPromise(
      Effect.flip(assembled.operations.apply(plan, { reconcile: false })),
    );

    // Then
    expect(failure).toMatchObject({
      _tag: "ProviderConfigError",
      providerId: "test-provider",
      operation: "compose.preflight",
      message: expect.stringMatching(/^Service worker: /u),
    });
    expect(trace).toEqual([]);
    expect(requests).toEqual([]);
  });

  test("routes exec and execStream through serviceOverrides", async () => {
    const plan = makePlan("exec-app", "web");
    const api: EngineHttpApi = {};
    const assembled = assemble(api, {
      serviceOverrides: {
        exec: () => (_plan, _target, command) =>
          Effect.succeed({ exitCode: 0, stdout: `override:${command.command.join(" ")}`, stderr: "" }),
        execStream: () => () =>
          Stream.make({ kind: "stdout" as const, chunk: new TextEncoder().encode("s") }),
      },
    });

    const result = await Effect.runPromise(
      assembled.operations.exec(
        { app: plan.id, service: ServiceName.make("web"), plan },
        { command: ["echo", "ok"] },
      ),
    );
    expect(result.stdout).toBe("override:echo ok");

    const chunks = await Effect.runPromise(
      Effect.scoped(
        Stream.runCollect(
          assembled.operations.execStream(
            { app: plan.id, service: ServiceName.make("web"), plan },
            { command: ["echo", "ok"] },
          ),
        ),
      ),
    );
    expect([...chunks]).toHaveLength(1);
  });

  test("#4139 runs an admitted service step before first apply in a removed one-off copy, without its process, ports, or network", async () => {
    // Given: a stopped service with storage, a project bind, a published port, and a healthcheck.
    const base = makePlan("one-off", "web");
    const web = base.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("fixture service missing");
    const service: ServicePlan = makeServicePlanFixture({
      ...web,
      command: ["nginx", "-g", "daemon off;"],
      environment: { FROM_SERVICE: "yes" },
      extensions: { "@lando/core/environment-path-entries": { APP_PATH: "/lando", STEP_PATH: "/lando" } },
      mounts: [
        { type: "volume", store: "one-off_data", target: PortablePath.make("/data"), readOnly: false },
        {
          type: "bind",
          source: "/tmp/one-off/src",
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
      endpoints: [{ kind: "published", port: 80, protocol: "http", publication: { hostPort: 8080 } }],
      healthcheck: {
        kind: "command",
        command: ["true"],
        intervalSeconds: 5,
        timeoutSeconds: 2,
        retries: 3,
      },
    });
    const plan: AppliedAppPlan = {
      ...base,
      valueModel: 1,
      identity: {
        appRoot: base.root,
        ownerKey: appIdentityKey("owner", base.root),
        dataRoot: AbsolutePath.make("/tmp/one-off-data"),
      },
      stores: [{ name: "one-off_data", scope: "app", kind: "data" }],
      services: { [web.name]: service },
    };
    const engine = new FakeEngine({ exitCode: 3, stdout: new TextEncoder().encode("installed") });
    engine.assets.storageIdentity = undefined;
    // The fake engine speaks the Docker image API; answer the libpod presence check here.
    const assembled = assemble(
      {
        stream: (request) => engine.stream(request).pipe(Stream.orDie),
        request: (request) =>
          request.path.startsWith("/libpod/images/")
            ? Effect.succeed({ status: 200, body: JSON.stringify({ Id: "sha256:image" }) })
            : request.method === "GET" && /^\/images\/.+\/json$/u.test(request.path)
              ? Effect.succeed({ status: 200, body: '{"Config":{"Env":["APP_PATH=/image"]}}' })
              : engine.request(request).pipe(Effect.orDie),
      },
      { containerHelper: true, virginPodman: true },
    );
    const run = assembled.operations.runEphemeralService;
    const facts: VolumeCreationFact[] = [];

    // When
    const chunks = await Effect.runPromise(
      withAppStorageActivation(
        { ...assembled.operations },
        plan,
        Effect.scoped(
          Stream.runCollect(
            run(
              {
                app: plan.id,
                service: web.name,
                plan,
                onVolumeCreated: (fact) =>
                  Effect.sync(() => {
                    facts.push(fact);
                  }),
              },
              { command: ["sh", "-c", "composer install"], cwd: "/app", env: { STEP_PATH: "/step" } },
            ),
          ),
        ),
      ),
    );

    // Then: the step's output and exit code come back, and the container is gone.
    expect([...chunks]).toEqual([
      { kind: "stdout", chunk: new TextEncoder().encode("installed") },
      { exitCode: 3 },
    ]);
    expect(engine.containers.list({}).body).toBe("[]");
    expect(engine.assets.volumes.has("one-off_data")).toBe(true);
    expect(engine.assets.storageIdentity).toBeDefined();
    expect(engine.httpRequests.find((request) => request.method !== "GET")?.body).toHaveProperty(
      "Name",
      "lando-storage-identity-v1",
    );
    expect(facts).toMatchObject([{ nativeName: "one-off_data", ownerRoot: "/tmp/one-off" }]);
    const created = engine.httpRequests.find((request) => request.path.startsWith("/containers/create"));
    const body = Schema.decodeUnknownSync(
      Schema.Struct({
        Entrypoint: Schema.Array(Schema.String),
        Cmd: Schema.Array(Schema.String),
        WorkingDir: Schema.String,
        Env: Schema.Array(Schema.String),
        Labels: Schema.Record(Schema.String, Schema.String),
        HostConfig: Schema.Record(Schema.String, Schema.Unknown),
      }),
    )(created?.body);
    expect(body).toMatchObject({
      Entrypoint: [],
      Cmd: ["sh", "-c", "composer install"],
      WorkingDir: "/app",
      Labels: { "dev.lando.role": "data-helper", "dev.lando.app": "one-off" },
    });
    expect([...body.Env].sort()).toEqual([
      "APP_PATH=/image:/lando",
      "FROM_SERVICE=yes",
      "STEP_PATH=/step:/lando",
    ]);
    expect(body.HostConfig).toMatchObject({
      Binds: expect.arrayContaining(["one-off_data:/data", "/tmp/one-off/src:/app"]),
    });
    expect(body.HostConfig.LogConfig).toEqual(libpodLifecycleDialect.defaultLogConfig);
    expect(Object.keys(body.HostConfig)).not.toContain("PortBindings");
    expect(Object.keys(body.HostConfig)).not.toContain("RestartPolicy");
    expect(Object.keys(created?.body ?? {})).not.toContain("Healthcheck");
    expect(Object.keys(created?.body ?? {})).not.toContain("NetworkingConfig");
    expect(Object.keys(created?.body ?? {})).not.toContain("ExposedPorts");
    expect(body.Labels["dev.lando.service"]).toBeUndefined();
  });
});

describe("makeAppliedPlanServiceList", () => {
  test("inspects applied plans, merges unplanned containers when requested, and probes empty lists when enabled", async () => {
    const plan = makePlan("planned-app", "web");
    let discoverCalls = 0;
    const api: EngineHttpApi = {
      request: (req) => {
        if (req.path.startsWith("/containers/lando-planned-app--web/json")) {
          return Effect.succeed({ status: 404, body: "" });
        }
        if (req.path.startsWith("/containers/json")) {
          discoverCalls += 1;
          return Effect.succeed({
            status: 200,
            body: JSON.stringify([
              {
                Id: "cid-orphan",
                Names: ["/lando-orphan--db"],
                State: "running",
                Labels: {
                  "dev.lando.app": "orphan",
                  "dev.lando.service": "db",
                  "dev.lando.app-root": "/tmp/orphan",
                },
              },
            ]),
          });
        }
        return Effect.succeed({ status: 404, body: "" });
      },
    };

    const listPlanned = makeAppliedPlanServiceList({
      api,
      ctx,
      providerId,
      loadPlans: Effect.succeed([plan]),
    });

    const plannedOnly = await Effect.runPromise(listPlanned({}));
    expect(plannedOnly).toHaveLength(1);
    expect(plannedOnly[0]?.app).toBe(plan.id);
    expect(plannedOnly[0]?.appRoot).toBe(plan.root);
    expect(discoverCalls).toBe(0);

    const withUnplanned = await Effect.runPromise(listPlanned({ includeUnplanned: true }));
    expect(withUnplanned.map((row) => row.app)).toEqual([AppId.make("planned-app"), AppId.make("orphan")]);
    expect(discoverCalls).toBe(1);

    const listEmptyWithProbe = makeAppliedPlanServiceList({
      api,
      ctx,
      providerId,
      loadPlans: Effect.succeed([]),
      probeWhenEmpty: true,
    });
    const emptyRows = await Effect.runPromise(listEmptyWithProbe({ includeUnplanned: false }));
    expect(emptyRows).toEqual([]);
    expect(discoverCalls).toBe(2);
  });

  const plannedWebLabels = {
    "dev.lando.app": "planned-app",
    "dev.lando.service": "web",
    "dev.lando.app-root": "/tmp/planned-app",
  };
  const orphanLabels = {
    "dev.lando.app": "orphan",
    "dev.lando.service": "db",
    "dev.lando.app-root": "/tmp/orphan",
  };
  // One planned container and one no plan accounts for; `inspect` answers each by its request path.
  const inventoryApi = (inspect: (path: string) => { readonly status: number; readonly body: string }) => {
    const paths: string[] = [];
    const api: EngineHttpApi = {
      request: (req) =>
        Effect.sync(() => {
          paths.push(req.path);
          if (!req.path.startsWith("/containers/json")) return inspect(req.path);
          return {
            status: 200,
            body: JSON.stringify([
              {
                Id: "cid-planned",
                Names: ["/lando-planned-app--web"],
                State: "running",
                Labels: plannedWebLabels,
              },
              { Id: "cid-orphan", Names: ["/lando-orphan--db"], State: "exited", Labels: orphanLabels },
            ]),
          };
        }),
    };
    return { api, paths };
  };
  const orphanInspect = JSON.stringify({
    Id: "cid-orphan",
    Image: "sha256:orphan-image",
    RestartCount: 2,
    State: {
      Status: "running",
      StartedAt: "2026-12-21T10:00:00Z",
      Health: { Status: "unhealthy", Log: [] },
    },
    Config: { Labels: orphanLabels, StopSignal: "SIGINT", StopTimeout: 30 },
    NetworkSettings: { Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "15432" }] } },
    Mounts: [{ Type: "volume", Name: "orphan-data", Destination: "/var/lib/data", RW: true }],
  });

  test("fills an unplanned row from the inspection of its own container id", async () => {
    // Given: the orphan's id and its name would resolve to different containers.
    const { api, paths } = inventoryApi((path) =>
      path === "/containers/cid-orphan/json"
        ? { status: 200, body: orphanInspect }
        : { status: 404, body: "" },
    );
    const list = makeAppliedPlanServiceList({ api, ctx, providerId, loadPlans: Effect.succeed([]) });

    // When
    const rows = await Effect.runPromise(list({ includeUnplanned: true }));

    // Then
    expect(rows.find((row) => row.app === AppId.make("orphan"))).toMatchObject({
      containerId: "cid-orphan",
      publications: {
        status: "present",
        bindings: [{ port: 5432, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 15432 }],
      },
      mounts: {
        status: "present",
        mounts: [{ type: "volume", target: "/var/lib/data", source: "orphan-data", readOnly: false }],
      },
      stop: { signal: "SIGINT", gracePeriodSeconds: 30 },
      imageIdentity: "sha256:orphan-image",
      restartCount: 2,
      lastStartedAt: new Date("2026-12-21T10:00:00.000Z"),
      status: "running",
      health: "unhealthy",
    });
    expect(paths).not.toContain("/containers/lando-orphan--db/json");
  });

  test("inspects a planned container once, by its planned name, when unplanned rows are merged", async () => {
    // Given
    const { api, paths } = inventoryApi((path) =>
      path === "/containers/lando-planned-app--web/json"
        ? { status: 200, body: JSON.stringify({ Id: "cid-planned", Config: { Labels: plannedWebLabels } }) }
        : { status: 200, body: orphanInspect },
    );
    const list = makeAppliedPlanServiceList({
      api,
      ctx,
      providerId,
      loadPlans: Effect.succeed([makePlan("planned-app", "web")]),
    });

    // When
    const rows = await Effect.runPromise(list({ includeUnplanned: true }));

    // Then
    expect(rows.map((row) => row.containerId)).toEqual(["cid-planned", "cid-orphan"]);
    expect(
      paths.filter((path) => path !== "/containers/cid-orphan/json" && !path.startsWith("/containers/json")),
    ).toEqual(["/containers/lando-planned-app--web/json"]);
  });

  test.each([
    { status: 404, publications: { status: "missing" } },
    { status: 500, publications: { status: "unknown" } },
  ] as const)(
    "reports an unplanned row whose inspection answers HTTP $status with publications $publications.status",
    async ({ status, publications }) => {
      // Given: the container disappears, or the engine fails, between the list and its inspection.
      const { api } = inventoryApi(() => ({ status, body: '{"message":"no such container"}' }));
      const list = makeAppliedPlanServiceList({ api, ctx, providerId, loadPlans: Effect.succeed([]) });

      // When
      const rows = await Effect.runPromise(list({ includeUnplanned: true }));

      // Then
      const orphan = rows.find((row) => row.app === AppId.make("orphan"));
      expect(orphan?.publications).toEqual(publications);
      expect(orphan).not.toHaveProperty("mounts");
    },
  );

  test("asks the engine for only the listed app's containers", async () => {
    // Given
    const { api, paths } = inventoryApi((path) =>
      path === "/containers/cid-orphan/json"
        ? { status: 200, body: orphanInspect }
        : { status: 404, body: "" },
    );
    const list = makeAppliedPlanServiceList({ api, ctx, providerId, loadPlans: Effect.succeed([]) });

    // When
    const rows = await Effect.runPromise(list({ app: AppId.make("orphan"), includeUnplanned: true }));

    // Then
    expect(rows.map((row) => row.containerId)).toEqual(["cid-orphan"]);
    const [listed = ""] = paths.filter((path) => path.startsWith("/containers/json"));
    expect(new URLSearchParams(listed.split("?")[1]).get("filters")).toBe(
      '{"label":["dev.lando.app=orphan"]}',
    );
  });

  test("overlaps planned-service inspects and keeps rows in plan order", async () => {
    // Given: the first inspect answers only once the last one has been requested.
    const plans = [
      makePlan("first-app", "web"),
      makePlan("second-app", "db"),
      makePlan("third-app", "cache"),
    ];
    const lastRequested = Deferred.makeUnsafe<void>();
    const api: EngineHttpApi = {
      request: (req) => {
        if (req.path.startsWith("/containers/lando-third-app--cache/json"))
          return Deferred.succeed(lastRequested, undefined).pipe(Effect.as({ status: 404, body: "" }));
        if (req.path.startsWith("/containers/lando-first-app--web/json"))
          return Deferred.await(lastRequested).pipe(Effect.as({ status: 404, body: "" }));
        return Effect.succeed({ status: 404, body: "" });
      },
    };
    const list = makeAppliedPlanServiceList({ api, ctx, providerId, loadPlans: Effect.succeed(plans) });

    // When
    const rows = await Effect.runPromise(list({}).pipe(Effect.timeout("1 second")));

    // Then
    expect(rows.map((row) => row.app)).toEqual(plans.map((plan) => plan.id));
  });
});
