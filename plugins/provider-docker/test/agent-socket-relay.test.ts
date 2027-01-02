import { expect, test } from "bun:test";
import { volumeOwnershipLabels } from "@lando/container-runtime/data-plane";
import type { EngineApiClient, EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "@lando/container-runtime/podman/storage-identity";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { AbsolutePath, AgentSocketBridgeInput, AppId, type AppPlan, ProviderId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Schema, Scope } from "effect";
import { makeRuntimeProvider } from "../src/index.ts";

const input = Schema.decodeSync(AgentSocketBridgeInput)({
  appId: "test-app",
  appRoot: "/apps/test",
  sessionId: "session-one",
  kind: "ssh",
  socketName: "agent.sock",
  upstream: { _tag: "loopback-tcp", port: 12345, token: "secret-token" },
});
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("test-app"),
  name: "Test",
  slug: "test-app",
  root: AbsolutePath.make("/apps/test"),
  provider: ProviderId.make("docker"),
  services: {},
});

const fakeApi = (failurePath?: string, containerId = "relay-id") => {
  const requests: EngineHttpRequest[] = [];
  const api: EngineApiClient = {
    info: Effect.succeed({ ID: "fixture-docker" }),
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (request.path === failurePath) return { status: 500, body: "secret-token" };
        if (request.path === "/containers/relay-id/stop?t=1" && failurePath !== undefined) {
          return { status: 304, body: "" };
        }
        if (request.path === "/volumes/create") return { status: 201, body: JSON.stringify(request.body) };
        if (request.path.startsWith("/containers/create"))
          return { status: 201, body: JSON.stringify({ Id: containerId }) };
        if (request.path === `/containers/${encodeURIComponent(containerId)}/exec`)
          return { status: 201, body: '{"Id":"exec-id"}' };
        if (request.path === "/exec/exec-id/json")
          return { status: 200, body: '{"Running":false,"ExitCode":0}' };
        if (request.method === "GET" && request.path.startsWith("/volumes/"))
          return { status: 404, body: "" };
        if (request.method === "GET" && /^\/containers\/[^/]+\/json$/u.test(request.path)) {
          return { status: 404, body: "" };
        }
        return { status: 204, body: "" };
      }),
  };
  return { api, requests };
};

const open = Effect.fnUntraced(function* (api: EngineApiClient, bridgeInput = input) {
  const provider = yield* makeRuntimeProvider({
    platform: "darwin",
    env: {},
    dockerApi: api,
  });
  expect(provider.openAgentSocketBridge).toBeDefined();
  if (provider.openAgentSocketBridge === undefined) return yield* Effect.die("Missing agent socket bridge");
  return yield* provider.openAgentSocketBridge(bridgeInput);
});

test("creates an owned volume and a token-bearing socat relay container", async () => {
  // Given
  const fake = fakeApi();
  // When
  const result = await Effect.runPromise(Effect.scoped(open(fake.api)));
  // Then
  expect(result).toEqual({ _tag: "volume", volume: "lando-agent-ssh-test-app" });
  expect(fake.requests.find((request) => request.path === "/volumes/create")?.body).toMatchObject({
    Name: "lando-agent-ssh-test-app",
    Labels: {
      ...volumeOwnershipLabels(plan, { name: "lando-agent-ssh-test-app", scope: "app", kind: "data" }),
      "dev.lando.volume-owner": "/apps/test",
      "dev.lando.app": "test-app",
    },
  });
  expect(fake.requests.find((request) => request.path.startsWith("/containers/create"))?.body).toMatchObject({
    Image: expect.stringMatching(/^alpine\/socat@sha256:[a-f0-9]{64}$/),
    Entrypoint: ["socat"],
    Env: ["LANDO_AGENT_TOKEN=secret-token"],
    Cmd: [
      "UNIX-LISTEN:/run/lando/agent/agent.sock,fork,unlink-early,mode=666",
      'SYSTEM:{ printf %s "$LANDO_AGENT_TOKEN"; cat; } | socat - TCP:host.docker.internal:12345',
    ],
    HostConfig: {
      Binds: ["lando-agent-ssh-test-app:/run/lando/agent"],
      ExtraHosts: ["host.docker.internal:host-gateway"],
    },
  });
  expect(fake.requests.find((request) => request.path === "/containers/relay-id/exec")?.body).toMatchObject({
    Cmd: ["test", "-S", "/run/lando/agent/agent.sock"],
  });
});

test("release removes container and volume", async () => {
  // Given
  const fake = fakeApi();
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(open(fake.api).pipe(Scope.provide(scope)));
  expect(fake.requests.some((request) => request.method === "DELETE")).toBe(false);
  // When
  await Effect.runPromise(Scope.close(scope, Exit.void));
  // Then
  expect(fake.requests.slice(-3).map(({ method, path }) => [method, path])).toEqual([
    ["POST", "/containers/relay-id/stop?t=1"],
    ["DELETE", "/containers/relay-id?force=true&v=true"],
    ["DELETE", "/volumes/lando-agent-ssh-test-app"],
  ]);
  expect(fake.requests.some(({ path }) => path === `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}`)).toBe(false);
  expect(fake.requests.every(({ retryApiVersion }) => retryApiVersion === undefined)).toBe(true);
});

test("encodes the raw relay ID once at each container endpoint", async () => {
  const fake = fakeApi(undefined, "relay/raw%2F?#");
  await Effect.runPromise(Effect.scoped(open(fake.api)));
  expect(
    fake.requests.filter(({ path }) => path.startsWith("/containers/relay")).map(({ path }) => path),
  ).toEqual([
    "/containers/relay%2Fraw%252F%3F%23/start",
    "/containers/relay%2Fraw%252F%3F%23/exec",
    "/containers/relay%2Fraw%252F%3F%23/stop?t=1",
    "/containers/relay%2Fraw%252F%3F%23?force=true&v=true",
  ]);
});

test.each([
  { ...input, upstream: { _tag: "unix" as const, path: "/tmp/agent.sock" } },
  {
    ...input,
    upstream: {
      _tag: "loopback-tcp" as const,
      port: input.upstream._tag === "loopback-tcp" ? input.upstream.port : 12345,
    },
  },
  { ...input, socketName: "../agent.sock" },
])("rejects a unix upstream, missing token, or unsafe socket name: %j", async (invalid) => {
  // Given
  const fake = fakeApi();
  // When
  const result = await Effect.runPromise(Effect.scoped(open(fake.api, invalid)).pipe(Effect.result));
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
  expect(fake.requests).toEqual([]);
});

test("cleans up when starting the relay fails without exposing the token", async () => {
  // Given
  const fake = fakeApi("/containers/relay-id/start");
  // When
  const result = await Effect.runPromise(Effect.scoped(open(fake.api)).pipe(Effect.result));
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
  expect(JSON.stringify(result)).not.toContain("secret-token");
  expect(
    fake.requests.filter((request) => request.method === "DELETE").map((request) => request.path),
  ).toEqual(["/containers/relay-id?force=true&v=true", "/volumes/lando-agent-ssh-test-app"]);
});

test("rejects missing canonical ownership context before creating resources", async () => {
  // Given
  const fake = fakeApi();
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "darwin", env: {}, dockerApi: fake.api }),
  );
  const ownerless = { ...input };
  Reflect.deleteProperty(ownerless, "appRoot");
  // When
  const result = await Effect.runPromise(
    Effect.scoped(
      Schema.decodeUnknownEffect(AgentSocketBridgeInput)(ownerless).pipe(
        Effect.flatMap(
          (decoded) => provider.openAgentSocketBridge?.(decoded) ?? Effect.die("Missing agent socket bridge"),
        ),
      ),
    ).pipe(Effect.result),
  );
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "SchemaError" } });
  expect(fake.requests).toEqual([]);
});

const relayVolume = "lando-agent-ssh-test-app";
const relayContainer = "lando-agent-relay-ssh-test-app";
const ownedRelayLabels = {
  ...volumeOwnershipLabels(plan, { name: relayVolume, scope: "app", kind: "data" }),
  "dev.lando.app": "test-app",
  "dev.lando.store": relayVolume,
  "dev.lando.scope": "app",
  "dev.lando.volume-instance": "previous-instance",
  "dev.lando.agent-session": "previous-session",
};

const relayApi = (seed: "owned" | "foreign") => {
  const requests: EngineHttpRequest[] = [];
  let volume: "owned" | "foreign" | "absent" = seed;
  let container: "owned" | "absent" = seed === "owned" ? "owned" : "absent";
  const api: EngineApiClient = {
    info: Effect.succeed({ ID: "fixture-docker" }),
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (request.method === "GET" && request.path === `/volumes/${relayVolume}`) {
          return volume === "absent"
            ? { status: 404, body: "" }
            : {
                status: 200,
                body: JSON.stringify({
                  Name: relayVolume,
                  Labels: volume === "owned" ? ownedRelayLabels : { "com.example.owner": "someone-else" },
                }),
              };
        }
        if (request.method === "GET" && request.path === `/containers/${relayContainer}/json`) {
          return container === "absent"
            ? { status: 404, body: "" }
            : {
                status: 200,
                body: JSON.stringify({ Id: "stale-relay", Config: { Labels: ownedRelayLabels } }),
              };
        }
        if (
          request.method === "DELETE" &&
          request.path === `/containers/${relayContainer}?force=true&v=true`
        ) {
          container = "absent";
          return { status: 204, body: "" };
        }
        if (request.method === "DELETE" && request.path === `/volumes/${relayVolume}`) {
          volume = "absent";
          return { status: 204, body: "" };
        }
        if (request.path === "/volumes/create") {
          if (seed === "foreign") return { status: 201, body: JSON.stringify(request.body) };
          if (volume !== "absent") {
            return {
              status: 201,
              body: JSON.stringify({ Name: relayVolume, Labels: ownedRelayLabels }),
            };
          }
          volume = "owned";
          return { status: 201, body: JSON.stringify(request.body) };
        }
        if (request.path.startsWith("/containers/create")) return { status: 201, body: '{"Id":"relay-id"}' };
        if (request.path === "/containers/relay-id/exec") return { status: 201, body: '{"Id":"exec-id"}' };
        if (request.path === "/exec/exec-id/json")
          return { status: 200, body: '{"Running":false,"ExitCode":0}' };
        return { status: 204, body: "" };
      }),
  };
  return { api, requests };
};

test("stale owned relay volume and container from a previous session are reclaimed and start succeeds", async () => {
  // Given
  const fake = relayApi("owned");

  // When
  const result = await Effect.runPromise(Effect.scoped(open(fake.api)));

  // Then
  expect(result).toEqual({ _tag: "volume", volume: relayVolume });
  const createAt = fake.requests.findIndex((request) => request.path === "/volumes/create");
  expect(createAt).toBeGreaterThan(0);
  expect(fake.requests.slice(0, createAt).map(({ method, path }) => [method, path])).toEqual([
    ["GET", `/volumes/${relayVolume}`],
    ["GET", `/containers/${relayContainer}/json`],
    ["DELETE", `/containers/${relayContainer}?force=true&v=true`],
    ["DELETE", `/volumes/${relayVolume}`],
  ]);
});

test("a foreign unowned volume with that name is not deleted and fails with remediation", async () => {
  // Given
  const fake = relayApi("foreign");

  // When
  const result = await Effect.runPromise(Effect.scoped(open(fake.api)).pipe(Effect.result));

  // Then
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure).toMatchObject({ _tag: "ProviderUnavailableError" });
  expect(
    "remediation" in result.failure &&
      typeof result.failure.remediation === "string" &&
      result.failure.remediation.length > 0,
  ).toBe(true);
  expect(fake.requests.some((request) => request.method === "DELETE")).toBe(false);
});

const originalMarker = "2d80609e-9ae7-4860-98db-b1b54f2336ed";
const replacementMarker = "a1fed325-f01b-4950-94f8-ea436254125f";

const podmanRelayApi = (api: EngineApiClient, readMarker: () => string | undefined) => {
  const markerReads: EngineHttpRequest[] = [];
  const { request } = api;
  const compatApi: EngineApiClient = {
    ...api,
    info: Effect.succeed({ BuildahVersion: "1.44.0" }),
    request: (input) =>
      input.method === "GET" && input.path === `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}`
        ? Effect.sync(() => {
            markerReads.push(input);
            const marker = readMarker();
            return marker === undefined
              ? { status: 404, body: "" }
              : {
                  status: 200,
                  body: JSON.stringify({
                    Name: PODMAN_STORAGE_IDENTITY_VOLUME,
                    Driver: "local",
                    Options: null,
                    Labels: {
                      "dev.lando.storage-identity-version": "1",
                      "dev.lando.storage-identity": marker,
                    },
                  }),
                };
          })
        : (request?.(input) ?? Effect.die("Missing relay transport")),
  };
  return { api: compatApi, markerReads };
};

test.each([
  ["changed", replacementMarker],
  ["missing", undefined],
  ["unchanged", originalMarker],
] as const)("Podman-compatible relay release with %s storage identity", async (state, nextMarker) => {
  const fake = fakeApi();
  let marker: string | undefined = originalMarker;
  const { api } = podmanRelayApi(fake.api, () => marker);
  const scope = await Effect.runPromise(Scope.make());
  const bridge = await Effect.runPromise(open(api).pipe(Scope.provide(scope)));
  expect(bridge).toEqual({ _tag: "volume", volume: relayVolume });
  const releaseFrom = fake.requests.length;

  marker = nextMarker;
  const exit = await Effect.runPromiseExit(Scope.close(scope, Exit.void));
  const release = fake.requests.slice(releaseFrom);

  if (state === "unchanged") {
    expect(exit._tag).toBe("Success");
    expect(release.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/containers/relay-id/stop?t=1"],
      ["DELETE", "/containers/relay-id?force=true&v=true"],
      ["DELETE", `/volumes/${relayVolume}`],
    ]);
    expect(
      fake.requests
        .filter(({ method }) => method !== "GET")
        .every(({ retryApiVersion }) => retryApiVersion === false),
    ).toBe(true);
  } else {
    expect(release.map(({ method, path }) => `${method} ${path}`)).toEqual([]);
    expect(
      Exit.isFailure(exit) && exit.cause.reasons.filter(Cause.isDieReason).map(({ defect }) => defect),
    ).toContainEqual(
      expect.objectContaining({
        cause: expect.objectContaining({ _tag: "ProviderUnavailableError", operation: "storage-identity" }),
      }),
    );
  }
});

test("Podman-compatible relay cannot replace an owned relay on unmarked storage", async () => {
  const fake = relayApi("owned");
  const { api, markerReads } = podmanRelayApi(fake.api, () => undefined);
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "darwin", env: {}, dockerApi: api }),
  );
  expect(markerReads).toHaveLength(1);
  expect(fake.requests).toEqual([]);
  const bridge = provider.openAgentSocketBridge;
  if (bridge === undefined) throw new Error("Missing agent socket bridge");

  const result = await Effect.runPromise(Effect.scoped(bridge(input)).pipe(Effect.result));

  expect(fake.requests.filter(({ method }) => method !== "GET").map(({ path }) => path)).toEqual([]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
  });
});

test.each([
  ["refuses a different marker", originalMarker, replacementMarker],
  ["accepts a marker initialized before open", undefined, originalMarker],
] as const)("Podman-compatible relay %s", async (_name, initial, observed) => {
  const fake = fakeApi();
  let marker: string | undefined = initial;
  const { api, markerReads } = podmanRelayApi(fake.api, () => marker);
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "darwin", env: {}, dockerApi: api }),
  );
  const bridge = provider.openAgentSocketBridge;
  if (bridge === undefined) throw new Error("Missing agent socket bridge");
  expect(markerReads).toHaveLength(1);

  marker = observed;
  const result = await Effect.runPromise(Effect.scoped(bridge(input)).pipe(Effect.result));

  if (initial === undefined) {
    expect(result).toMatchObject({ _tag: "Success", success: { _tag: "volume", volume: relayVolume } });
  } else {
    expect(fake.requests.filter(({ method }) => method !== "GET").map(({ path }) => path)).toEqual([]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    });
  }
});

test("an active storage proof rejects a replacement marker before relay open", async () => {
  const fake = fakeApi();
  let marker: string | undefined = originalMarker;
  const { api } = podmanRelayApi(fake.api, () => marker);
  const select = makeRuntimeProvider({ platform: "darwin", env: {}, dockerApi: api });
  const { engineIdentity } = await Effect.runPromise(select);
  if (engineIdentity === undefined) throw new Error("Missing original marker");
  marker = undefined;
  const { openAgentSocketBridge } = await Effect.runPromise(select);
  if (openAgentSocketBridge === undefined) throw new Error("Missing agent socket bridge");
  marker = replacementMarker;

  const result = await Effect.runPromise(
    Effect.scoped(
      withTeardownStorage({ providerId: "docker", identity: engineIdentity }, openAgentSocketBridge(input)),
    ).pipe(Effect.result),
  );

  expect(fake.requests).toEqual([]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
  });
});

test("relay on a provider selected while offline requires fresh selection after recovery", async () => {
  let available = false;
  const writes: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== "GET") writes.push(path);
      if (path.endsWith("/info"))
        return available ? Response.json({ BuildahVersion: "1.44.0" }) : new Response(null, { status: 503 });
      return new Response(null, { status: 404 });
    },
  });
  try {
    const select = makeRuntimeProvider({
      platform: "darwin",
      env: {},
      dockerHost: `tcp://${server.hostname}:${server.port}`,
    });
    const provider = await Effect.runPromise(select);
    const bridge = provider.openAgentSocketBridge;
    if (bridge === undefined) throw new Error("Missing agent socket bridge");

    available = true;
    const result = await Effect.runPromise(Effect.scoped(bridge(input)).pipe(Effect.result));

    expect(writes).toEqual([]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "select" },
    });
    const fresh = (await Effect.runPromise(select)).openAgentSocketBridge;
    if (fresh === undefined) throw new Error("Missing agent socket bridge");
    expect(await Effect.runPromise(Effect.scoped(fresh(input)).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    });
    expect(writes).toEqual([]);
  } finally {
    await server.stop(true);
  }
});
