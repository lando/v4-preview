import { describe, expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import type { EngineHttpRequest, EngineHttpResponse, PodmanApiClient } from "../src/engine-api.ts";
import { makeEngineLiveness, whileEngineAnswers } from "../src/engine-liveness.ts";
import { HOST_PROXY_TRANSPORT_EXTENSION_KEY, VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { APPLY_REMEDIATION, bringUp, commonContainerLabels } from "./support/service-creation.ts";

const providerId = ProviderId.make("lando");
const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;
const appId = AppId.make("recreate-ports");
const serviceName = ServiceName.make("web");
const containerName = "lando-recreate-ports--web";

const hostProxyContractDigestOf = (contract: string): string => sha256Hex(contract).slice(0, 16);
const trustedHostProxyExtension = (contract: string): ServicePlan["extensions"] => ({
  [HOST_PROXY_TRANSPORT_EXTENSION_KEY]: { contractDigest: hostProxyContractDigestOf(contract) },
});
const hostProxyContainerDir = "/home/user/run/app/container";
const hostProxyOverlayMounts = (sources: {
  readonly containerDir: string;
  readonly shim?: string;
}): ServicePlan["mounts"] => {
  const shim = sources.shim ?? "/home/user/run/app/lando";
  return [
    {
      type: "bind" as const,
      source: sources.containerDir,
      target: PortablePath.make("/run/lando/host-proxy"),
      readOnly: true,
      realization: "passthrough" as const,
    },
    ...["/usr/local/bin/lando", "/usr/local/bin/xdg-open", "/usr/local/bin/open"].map((target) => ({
      type: "bind" as const,
      source: shim,
      target: PortablePath.make(target),
      readOnly: true,
      realization: "passthrough" as const,
    })),
  ];
};
const hostProxyRuntimeEnv = {
  LANDO_HOST_PROXY_SOCKET: "/run/lando/host-proxy/sock",
  LANDO_HOST_PROXY_TRANSPORT: "unix-socket",
  LANDO_HOST_PROXY_DEPTH: "0",
} as const;

const planWithHostPort = (hostPort: number): AppPlan => {
  const service: ServicePlan = makeServicePlanFixture({
    name: serviceName,
    type: "web",
    provider: providerId,
    artifact: { kind: "ref", ref: "nginx:1.27-alpine" },
    endpoints: [
      {
        kind: "published",
        port: 8080,
        protocol: "http",
        name: "http",
        publication: { bindAddress: "127.0.0.1", hostPort },
      },
    ],
  });
  return makeExecutableAppPlanFixture({
    id: appId,
    name: "Recreate Ports",
    slug: "recreate-ports",
    root: AbsolutePath.make("/tmp/lando-recreate-ports"),
    provider: providerId,
    services: { [service.name]: service },
    networking: { perAppBridge: { name: "recreate-ports-network", driver: "bridge" } },
    primaryService: undefined,
  });
};

const inspectBody = (
  hostPort: string,
  running: boolean,
  bindSource?: string,
  networks?: ReadonlyArray<string>,
  existingMounts?: ReadonlyArray<{
    readonly Type: string;
    readonly Source: string;
    readonly Destination: string;
    readonly Name?: string;
  }>,
): string =>
  JSON.stringify({
    State: { Running: running },
    ...(networks === undefined
      ? {}
      : { NetworkSettings: { Networks: Object.fromEntries(networks.map((name) => [name, {}])) } }),
    ...(existingMounts !== undefined
      ? { Mounts: existingMounts }
      : bindSource === undefined
        ? {}
        : {
            Mounts:
              bindSource === ""
                ? []
                : [{ Type: "bind", Source: bindSource, Destination: "/run/lando/host-proxy.sock" }],
          }),
    HostConfig: {
      PortBindings: {
        "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: hostPort }],
      },
    },
  });

const inspectWithoutPortBindings = (running: boolean): string =>
  JSON.stringify({ State: { Running: running } });

const createConfigSchema = Schema.Struct({
  Labels: Schema.Record(Schema.String, Schema.String),
  Env: Schema.Array(Schema.String),
  Cmd: Schema.optional(Schema.Array(Schema.String)),
});

const makeFakeApi = (input: {
  readonly deleteStatus: number;
  readonly omitPortBindings?: boolean;
  readonly existingBindSource?: string;
  readonly existingContainerName?: string;
  readonly existingNativeId?: string;
  readonly existingNetworks?: ReadonlyArray<string>;
  readonly networkExists?: boolean;
  readonly containerExists?: boolean;
  readonly running?: boolean;
  readonly existingHostPort?: string;
  readonly failStartWithBindRejection?: boolean;
  readonly existingLabels?: Readonly<Record<string, string>>;
  readonly existingPlan?: AppPlan;
  readonly existingVolumeLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly additionalMounts?: ReadonlyArray<{
    readonly Type: string;
    readonly Source: string;
    readonly Destination: string;
  }>;
  readonly agentMount?: {
    readonly Type: string;
    readonly Source: string;
    readonly Name?: string;
    readonly Destination: string;
  };
  readonly existingMounts?: ReadonlyArray<{
    readonly Type: string;
    readonly Source: string;
    readonly Destination: string;
    readonly Name?: string;
  }>;
}) => {
  const calls: EngineHttpRequest[] = [];
  let exists = input.containerExists ?? true;
  let removedOriginal = false;
  let running = input.running ?? true;
  let hostPort = input.existingHostPort ?? "18080";
  let failNextStart = input.failStartWithBindRejection === true;
  let bindSource = input.existingBindSource;
  const original = input.existingPlan ?? planWithHostPort(18080);
  const originalService = original.services[serviceName];
  if (originalService === undefined) throw new Error("Test service is missing.");
  let config: typeof createConfigSchema.Type = {
    Labels: input.existingLabels ?? commonContainerLabels(original, originalService),
    Env: [],
  };
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        calls.push(request);
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        if (request.method === "GET" && request.path.startsWith("/volumes/")) {
          const name = decodeURIComponent(request.path.slice("/volumes/".length));
          const labels = input.existingVolumeLabels?.[name];
          return removedOriginal || labels === undefined
            ? { status: 404, body: "{}" }
            : { status: 200, body: JSON.stringify({ Name: name, Labels: labels }) };
        }
        const containerMatch = request.path.match(/^\/containers\/([^/?]+)(?:\/([^?]+))?/u);
        const name = containerMatch === null ? "" : decodeURIComponent(containerMatch[1] ?? "");
        const action = containerMatch?.[2];
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const networkName = decodeURIComponent(request.path.slice("/networks/".length));
          return input.networkExists === true
            ? {
                status: 200,
                body: JSON.stringify(ownedNetworkInspection(original, networkName)),
              }
            : { status: 404, body: "{}" };
        }
        if (
          request.method === "POST" &&
          ["/networks/create", "/libpod/networks/create"].includes(request.path)
        ) {
          return { status: 201, body: "{}" };
        }
        if (request.method === "GET" && action === "json") {
          if (!exists) return { status: 404, body: "{}" };
          const body =
            input.omitPortBindings === true
              ? inspectWithoutPortBindings(running)
              : inspectBody(hostPort, running, bindSource, input.existingNetworks, input.existingMounts);
          const inspected: unknown = JSON.parse(body);
          if (typeof inspected !== "object" || inspected === null) {
            throw new TypeError("Fake container inspect must be an object.");
          }
          return {
            status: 200,
            body: JSON.stringify({
              ...inspected,
              Id: input.existingNativeId ?? input.existingContainerName ?? containerName,
              Config: config,
              ...(input.agentMount === undefined
                ? {}
                : { Mounts: [input.agentMount, ...(input.additionalMounts ?? [])] }),
            }),
          };
        }
        if (request.method === "POST" && action === "stop") {
          running = false;
          return { status: 204, body: "" };
        }
        if (
          request.method === "DELETE" &&
          name === (input.existingNativeId ?? input.existingContainerName ?? containerName)
        ) {
          if (input.deleteStatus === 204) {
            removedOriginal = true;
            exists = false;
            running = false;
          }
          return { status: input.deleteStatus, body: input.deleteStatus === 204 ? "" : "busy" };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          if (exists) return { status: 409, body: "already exists" };
          config = Schema.decodeUnknownSync(createConfigSchema)(request.body);
          exists = true;
          hostPort = "38080";
          bindSource = "/home/user/new/host-proxy.sock";
          return { status: 201, body: "{}" };
        }
        if (request.method === "POST" && action === "start") {
          if (failNextStart) {
            failNextStart = false;
            return { status: 500, body: JSON.stringify({ message: "bind: address already in use" }) };
          }
          running = true;
          return { status: 204, body: "" };
        }
        if (request.method === "DELETE" && request.path.startsWith("/networks/")) {
          return { status: 204, body: "" };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
  };
  return { api, calls };
};

const createCalls = (calls: ReadonlyArray<EngineHttpRequest>): ReadonlyArray<EngineHttpRequest> =>
  calls.filter((call) => call.method === "POST" && call.path.startsWith("/containers/create"));

test.each([false, true])(
  "a host-proxy contract change cleans anonymous volumes and preserves named mounts (changed=%s)",
  async (changed) => {
    const base = planWithHostPort(18080);
    const original = base.services[serviceName];
    if (original === undefined) throw new Error("Missing service");
    const sessionSources = { containerDir: hostProxyContainerDir } as const;
    const previous: ServicePlan = makeServicePlanFixture({
      ...original,
      environment: { ...hostProxyRuntimeEnv },
      mounts: [
        {
          type: "volume" as const,
          store: "retained-data",
          target: PortablePath.make("/data"),
          readOnly: false,
        },
        ...hostProxyOverlayMounts(sessionSources),
      ],
      extensions: trustedHostProxyExtension("previous-contract"),
    });
    const desired: ServicePlan = makeServicePlanFixture({
      ...previous,
      extensions: trustedHostProxyExtension(changed ? "next-contract" : "previous-contract"),
    });
    const planned = { ...base, services: { [serviceName]: desired } };
    const fake = makeFakeApi({
      deleteStatus: 204,
      existingPlan: { ...base, services: { [serviceName]: previous } },
      existingMounts: [
        { Type: "bind", Source: sessionSources.containerDir, Destination: "/run/lando/host-proxy" },
      ],
      existingNetworks: ["recreate-ports-network"],
      networkExists: true,
    });
    const result = await Effect.runPromise(bringUp(planned, { api: fake.api, ctx, reconcile: false }));
    expect(result.changed).toBe(changed);
    expect(createCalls(fake.calls)).toHaveLength(changed ? 1 : 0);
    const deletes = fake.calls.filter((call) => call.method === "DELETE");
    expect(deletes).toHaveLength(changed ? 1 : 0);
    for (const call of deletes) {
      expect(call.path).toStartWith("/containers/");
      expect(call.path).toBe(`/containers/${containerName}?force=true&v=true`);
    }
    expect(fake.calls.filter((call) => call.method === "DELETE" && call.path.startsWith("/volumes"))).toEqual(
      [],
    );
    if (changed) {
      expect(createCalls(fake.calls)[0]?.body).toMatchObject({
        HostConfig: { Binds: expect.arrayContaining(["retained-data:/data"]) },
      });
    }
  },
);

test("upgrades a legacy env-only host-proxy container by recreating it under the contract overlay", async () => {
  // Given a running container planned under the old SESSION/TOKEN env overlay (socket only, no credentials).
  const base = planWithHostPort(18080);
  const original = base.services[serviceName];
  if (original === undefined) throw new Error("Missing service");
  const legacy: ServicePlan = makeServicePlanFixture({
    ...original,
    environment: {
      LANDO_HOST_PROXY_SESSION: "legacy-session",
      LANDO_HOST_PROXY_TOKEN: "legacy-token",
      LANDO_HOST_PROXY_APP: "legacy-app",
      LANDO_HOST_PROXY_SOCKET: "/run/lando/host-proxy.sock",
    },
    mounts: [
      {
        type: "bind",
        source: "/home/user/session/host-proxy.sock",
        target: PortablePath.make("/run/lando/host-proxy.sock"),
        readOnly: true,
        realization: "passthrough",
      },
    ],
  });
  const upgraded: ServicePlan = makeServicePlanFixture({
    ...original,
    environment: { ...hostProxyRuntimeEnv },
    mounts: hostProxyOverlayMounts({ containerDir: hostProxyContainerDir }),
    extensions: trustedHostProxyExtension("current-contract"),
  });
  const planned = { ...base, services: { [serviceName]: upgraded } };
  const fake = makeFakeApi({
    deleteStatus: 204,
    existingPlan: { ...base, services: { [serviceName]: legacy } },
    // Old builds may still show an env-derived session label on the running container.
    existingLabels: {
      ...commonContainerLabels(base, legacy),
      "dev.lando.host-proxy-session": hostProxyContractDigestOf("legacy-session"),
    },
    existingMounts: [
      {
        Type: "bind",
        Source: "/home/user/session/host-proxy.sock",
        Destination: "/run/lando/host-proxy.sock",
      },
    ],
    existingNetworks: ["recreate-ports-network"],
    networkExists: true,
  });
  // When bring-up applies the contract overlay shared by podman and docker providers.
  const result = await Effect.runPromise(bringUp(planned, { api: fake.api, ctx, reconcile: false }));
  // Then the stale env-only container is replaced once (missing contract label / config drift).
  expect(result.changed).toBe(true);
  expect(createCalls(fake.calls)).toHaveLength(1);
  expect(createCalls(fake.calls)[0]?.body).toMatchObject({
    HostConfig: { Binds: expect.arrayContaining([`${hostProxyContainerDir}:/run/lando/host-proxy:ro`]) },
  });
});

describe("Podman publish-port recreate", () => {
  test("recreate stops and deletes the observed owned native ID", async () => {
    // Given
    const fake = makeFakeApi({ deleteStatus: 204, existingNativeId: "observed-owned-id" });
    // When
    await Effect.runPromise(bringUp(planWithHostPort(38080), { api: fake.api, ctx }));
    // Then
    expect(
      fake.calls
        .filter((call) => call.path.endsWith("/stop") || call.method === "DELETE")
        .map((call) => call.path),
    ).toEqual(["/containers/observed-owned-id/stop", "/containers/observed-owned-id?force=true&v=true"]);
  });
  test("fails without removing a predecessor whose stop outlasts its grace", async () => {
    const fake = makeFakeApi({ deleteStatus: 204, existingNativeId: "observed-owned-id" });
    const methods: string[] = [];
    const inner = fake.api.request;
    if (inner === undefined) throw new Error("Missing fake request");
    const api: PodmanApiClient = {
      ...fake.api,
      request: (request) => {
        if (request.path.includes("observed-owned-id") || request.path.startsWith("/containers/create"))
          methods.push(`${request.method} ${request.path}`);
        if (request.method === "POST" && request.path.endsWith("/stop")) return Effect.never;
        return inner(request).pipe(
          Effect.map((response) =>
            request.path === `/containers/${containerName}/json` && response.status === 200
              ? {
                  ...response,
                  body: JSON.stringify({
                    ...JSON.parse(response.body),
                    Config: { ...JSON.parse(response.body).Config, StopTimeout: 60 },
                  }),
                }
              : response,
          ),
        );
      },
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const child = yield* Effect.forkChild(
          bringUp(planWithHostPort(38080), { api, ctx }).pipe(Effect.flip),
        );
        yield* TestClock.adjust("89 seconds");
        const early = child.pollUnsafe();
        yield* TestClock.adjust("1 second");
        return { early, failure: yield* Fiber.join(child) };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result.early).toBeUndefined();
    expect(result.failure).toMatchObject({ _tag: "ServiceStartError", operation: "bringUp.stop" });
    expect(result.failure.message).toContain("did not stop within 90 seconds");
    // One stop, one check that it did not take effect, and neither a removal nor a replacement.
    expect(methods).toEqual([
      "POST /containers/observed-owned-id/stop",
      "GET /containers/observed-owned-id/json",
    ]);
  });
  test("keeps a predecessor that is still stopping when the engine goes silent", async () => {
    const fake = makeFakeApi({ deleteStatus: 204, existingNativeId: "observed-owned-id" });
    const inner = fake.api.request;
    if (inner === undefined) throw new Error("Missing fake request");
    const liveness = makeEngineLiveness({
      engine: "Podman",
      endpoint: "/run/bring-up-recreate/podman.sock",
      ping: () => new Promise(() => {}),
    });
    const changes: string[] = [];
    const api: PodmanApiClient = {
      ...fake.api,
      // Only the stop hangs: the engine is awake again by the time anything else is sent.
      request: (request) => {
        if (request.method === "DELETE" || request.path.startsWith("/containers/create"))
          changes.push(`${request.method} ${request.path}`);
        return request.method === "POST" && request.path.endsWith("/stop")
          ? whileEngineAnswers(Effect.never, liveness, ctx, request)
          : inner(request).pipe(
              Effect.map((response) =>
                request.path === `/containers/${containerName}/json` && response.status === 200
                  ? {
                      ...response,
                      body: JSON.stringify({
                        ...JSON.parse(response.body),
                        Config: { ...JSON.parse(response.body).Config, StopTimeout: 300 },
                      }),
                    }
                  : response,
              ),
            );
      },
    };

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const child = yield* Effect.forkChild(
          bringUp(planWithHostPort(38080), { api, ctx }).pipe(Effect.flip),
        );
        yield* TestClock.adjust("60 seconds");
        return yield* Fiber.join(child);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", operation: "engine-liveness" });
    expect(failure.message).toContain("Podman stopped answering");
    expect(changes).toEqual([]);
  });
  test("still replaces a predecessor whose stop the engine rejected", async () => {
    const fake = makeFakeApi({ deleteStatus: 204, existingNativeId: "observed-owned-id" });
    const inner = fake.api.request;
    if (inner === undefined) throw new Error("Missing fake request");
    const api: PodmanApiClient = {
      ...fake.api,
      request: (request) =>
        request.method === "POST" && request.path.endsWith("/stop")
          ? Effect.succeed({ status: 500, body: '{"message":"cannot stop"}' })
          : inner(request),
    };

    await Effect.runPromise(bringUp(planWithHostPort(38080), { api, ctx }));

    expect(fake.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([
      "/containers/observed-owned-id?force=true&v=true",
    ]);
    expect(createCalls(fake.calls)).toHaveLength(1);
  });
  test("migrates a missing create-config label once without deleting named volumes", async () => {
    // Given an existing container from before create-config labels.
    const plan = planWithHostPort(38080);
    const fake = makeFakeApi({
      deleteStatus: 204,
      existingLabels: {
        "dev.lando.app": plan.id,
        "dev.lando.app-root": plan.root,
        "dev.lando.service": serviceName,
      },
    });
    await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, reconcile: false }));
    // When the same plan is applied again after migration.
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, reconcile: false }));
    // Then the replacement is reused and no volume was deleted.
    expect(result.changed).toBe(false);
    expect(createCalls(fake.calls)).toHaveLength(1);
    expect(fake.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([
      `/containers/${containerName}?force=true&v=true`,
    ]);
  });

  test("keeps the desired digest when resolved environment overrides change", async () => {
    // Given desired secret references and a first resolved value.
    const base = planWithHostPort(38080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      services: {
        [serviceName]: makeServicePlanFixture({
          ...service,
          environment: { PASSWORD: { _tag: "SecretRef", reference: "PASSWORD" } },
        }),
      },
      primaryService: base.primaryService,
    });
    const fake = makeFakeApi({ deleteStatus: 204, containerExists: false });
    await Effect.runPromise(
      bringUp(plan, {
        api: fake.api,
        ctx,
        resolveServiceEnvironment: () => Effect.succeed({ PASSWORD: "resolved-before" }),
      }),
    );
    // When the resolved bytes change without a desired reference change.
    const result = await Effect.runPromise(
      bringUp(plan, {
        api: fake.api,
        ctx,
        resolveServiceEnvironment: () => Effect.succeed({ PASSWORD: "resolved-after" }),
      }),
    );
    // Then actual create received the secret, but its label contains only the desired opaque digest.
    expect(result.changed).toBe(false);
    expect(createCalls(fake.calls)).toHaveLength(1);
    expect(createCalls(fake.calls)[0]?.body).toMatchObject({
      Env: ["PASSWORD=resolved-before"],
      Labels: {
        [CREATE_CONFIG_LABEL]: expect.stringMatching(/^v4:[a-f0-9]{64}$/u),
      },
    });
    expect(createCalls(fake.calls)[0]?.body).toHaveProperty(
      ["Labels", CREATE_CONFIG_LABEL],
      commonContainerLabels(plan, plan.services[serviceName] ?? service)[CREATE_CONFIG_LABEL],
    );
  });

  test.each(["environment", "command", "SSH key bind"] as const)(
    "recreates with the new create config when %s changes with reconcile=false",
    async (field) => {
      // Given an original container created through the same fake API.
      const fake = makeFakeApi({ deleteStatus: 204, containerExists: false });
      const base = planWithHostPort(38080);
      const service = base.services[serviceName];
      if (service === undefined) throw new Error("Test service is missing.");
      const original: AppPlan = makeAppPlanFixture({
        ...base,
        services: {
          [serviceName]: makeServicePlanFixture({
            ...service,
            environment: { MODE: "before" },
            command: ["sleep", "60"],
          }),
        },
        primaryService: base.primaryService,
      });
      await Effect.runPromise(bringUp(original, { api: fake.api, ctx, reconcile: false }));
      const environment = { MODE: field === "environment" ? "after" : "before" };
      const command = field === "command" ? ["sleep", "120"] : ["sleep", "60"];
      const keyMount: ServicePlan["mounts"] =
        field === "SSH key bind"
          ? [
              {
                type: "bind",
                source: String.raw`C:\Users\Lando Dev\.ssh`,
                target: PortablePath.make("/root/.ssh"),
                readOnly: true,
                realization: "passthrough",
                createHostPath: false,
              },
            ]
          : [];
      const updated: AppPlan = makeAppPlanFixture({
        ...base,
        services: {
          [serviceName]: makeServicePlanFixture({ ...service, environment, command, mounts: keyMount }),
        },
        primaryService: base.primaryService,
      });

      // When ordinary start applies a change to only one create-config field.
      await Effect.runPromise(bringUp(updated, { api: fake.api, ctx, reconcile: false }));

      // Then the old container is removed between creates and the replacement uses the new config.
      const creates = createCalls(fake.calls);
      expect({
        createCount: creates.length,
        lifecycle: fake.calls
          .filter((call) => creates.includes(call) || call.method === "DELETE")
          .map((call) => call.method),
        lastConfig: creates.at(-1)?.body,
      }).toMatchObject({
        createCount: 2,
        lifecycle: ["POST", "DELETE", "POST"],
        lastConfig: {
          Env: [`MODE=${environment.MODE}`],
          Cmd: command,
          ...(field === "SSH key bind"
            ? {
                HostConfig: {
                  Mounts: [
                    {
                      Type: "bind",
                      Source: String.raw`C:\Users\Lando Dev\.ssh`,
                      Target: "/root/.ssh",
                      ReadOnly: true,
                      BindOptions: { CreateMountpoint: false },
                    },
                  ],
                },
              }
            : {}),
        },
      });
    },
  );

  test("a missing container converges by creating it", async () => {
    // Given a selected service whose container is already gone.
    const fake = makeFakeApi({ deleteStatus: 204, networkExists: true, containerExists: false });
    // When the provider applies the selection.
    const result = await Effect.runPromise(bringUp(planWithHostPort(18080), { api: fake.api, ctx }));
    // Then it creates the container instead of failing the apply.
    expect(result.changed).toBe(true);
    expect(createCalls(fake.calls)).toHaveLength(1);
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/containers/"))).toBe(
      false,
    );
  });

  test.each([
    ["bind", "/old/agent", "bind", "/new/agent", true],
    ["bind", "/same/agent", "bind", "/same/agent", false],
    ["bind", "agent-volume", "volume", "agent-volume", true],
    ["volume", "old-volume", "volume", "new-volume", true],
    ["volume", "same-volume", "volume", "same-volume", false],
    ["bind", "/old/agent", undefined, undefined, true],
  ] as const)("SSH overlay recreation: %s %s to %s %s", async (oldType, oldSource, type, source, changed) => {
    // Given
    const target = PortablePath.make("/run/lando/ssh-agent");
    const fakeInput = {
      deleteStatus: 204,
      agentMount: {
        Type: oldType,
        Source: oldType === "volume" ? `/var/lib/volumes/${oldSource}/_data` : oldSource,
        ...(oldType === "volume" ? { Name: oldSource } : {}),
        Destination: target,
      },
    };
    const base = planWithHostPort(18080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const plan = {
      ...base,
      services: {
        [serviceName]: {
          ...service,
          mounts:
            type === undefined
              ? []
              : type === "volume"
                ? [
                    {
                      type: "volume" as const,
                      store: source ?? "",
                      target,
                      readOnly: true,
                    },
                  ]
                : [
                    {
                      type: "bind" as const,
                      source: source ?? "",
                      target,
                      readOnly: true,
                      realization: "passthrough" as const,
                    },
                  ],
        },
      },
    };
    // When
    const fake = makeFakeApi({ ...fakeInput, existingPlan: plan });
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    // Then
    expect(result.changed).toBe(changed);
    expect(createCalls(fake.calls)).toHaveLength(changed ? 1 : 0);
  });
  test.each([
    ["absent", undefined, undefined, true],
    ["matching", "volume", "lando-ssh-agent", false],
    ["changed", "volume", "previous-ssh-agent", true],
    ["bind", "bind", "/previous/ssh-agent", true],
  ] as const)("SSH sidecar storage volume: %s", async (_scenario, oldType, oldSource, changed) => {
    const target = PortablePath.make("/run/lando/ssh-agent");
    const fakeInput = {
      deleteStatus: 204,
      ...(oldType === undefined || oldSource === undefined
        ? {}
        : {
            agentMount: {
              Type: oldType,
              Source: oldType === "volume" ? `/var/lib/volumes/${oldSource}/_data` : oldSource,
              ...(oldType === "volume" ? { Name: oldSource } : {}),
              Destination: target,
            },
          }),
    };
    const base = planWithHostPort(18080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const plan = {
      ...base,
      services: {
        [serviceName]: {
          ...service,
          mounts: [{ type: "volume" as const, store: "lando-ssh-agent", target, readOnly: false }],
        },
      },
    };
    const fake = makeFakeApi({ ...fakeInput, existingPlan: plan });
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    expect(result.changed).toBe(changed);
    expect(createCalls(fake.calls)).toHaveLength(changed ? 1 : 0);
    expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(changed ? 1 : 0);
  });

  test.each([
    ["remove unsupported Windows bind", "/windows/ssh", undefined, true, false],
    ["keep matching POSIX bind", "/posix/ssh", "/posix/ssh", false, true],
    ["replace changed POSIX bind", "/previous/ssh", "/current/ssh", true, true],
  ] as const)("SSH sidecar host endpoint: %s", async (_scenario, oldSource, source, changed, running) => {
    const target = PortablePath.make("/run/lando/ssh-agent");
    const fakeInput = {
      deleteStatus: 204,
      running,
      agentMount: {
        Type: "volume",
        Source: "/var/lib/volumes/lando-ssh-agent/_data",
        Name: "lando-ssh-agent",
        Destination: target,
      },
      additionalMounts: [{ Type: "bind", Source: oldSource, Destination: "/ssh-auth" }],
    };
    const base = planWithHostPort(18080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const plan = {
      ...base,
      services: {
        [serviceName]: {
          ...service,
          mounts:
            source === undefined
              ? [{ type: "volume" as const, store: "lando-ssh-agent", target, readOnly: false }]
              : [
                  { type: "volume" as const, store: "lando-ssh-agent", target, readOnly: false },
                  {
                    type: "bind" as const,
                    source,
                    target: PortablePath.make("/ssh-auth"),
                    readOnly: false,
                    realization: "passthrough" as const,
                  },
                ],
        },
      },
    };
    const fake = makeFakeApi({ ...fakeInput, existingPlan: plan });
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    expect(result.changed).toBe(changed);
    expect(createCalls(fake.calls)).toHaveLength(changed ? 1 : 0);
    expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(changed ? 1 : 0);
  });

  test("recreates an existing container that is missing the planned physical network", async () => {
    const fake = makeFakeApi({
      deleteStatus: 204,
      existingNetworks: ["lando-shared"],
    });
    const base = planWithHostPort(18080);
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      networking: {
        perAppBridge: {
          name: "lando-vm-0123456789ab-fedcba987654",
          driver: "bridge",
        },
      },
      primaryService: base.primaryService,
    });

    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));

    expect(result.changed).toBe(true);
    expect(createCalls(fake.calls)).toHaveLength(1);
    expect(createCalls(fake.calls)[0]?.body).toMatchObject({
      NetworkingConfig: {
        EndpointsConfig: { "lando-vm-0123456789ab-fedcba987654": {} },
      },
    });
    expect(fake.calls.some((call) => call.method === "POST" && call.path.endsWith("/networks/create"))).toBe(
      true,
    );
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/containers/"))).toBe(
      true,
    );
  });

  test("keeps an existing container already attached to its planned network", async () => {
    const fake = makeFakeApi({
      deleteStatus: 204,
      existingNetworks: ["recreate-ports-network"],
    });

    const result = await Effect.runPromise(bringUp(planWithHostPort(18080), { api: fake.api, ctx }));

    expect(result.changed).toBe(false);
    expect(createCalls(fake.calls)).toHaveLength(0);
  });

  test.each([true, false])(
    "recreates an existing running container without PortBindings only when reconcile=%s",
    async (reconcile) => {
      // Given
      const plan = planWithHostPort(38080);
      const fake = makeFakeApi({ deleteStatus: 204, omitPortBindings: true, existingPlan: plan });

      // When
      const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, reconcile }));

      // Then
      expect(result.changed).toBe(reconcile);
      expect(createCalls(fake.calls)).toHaveLength(reconcile ? 1 : 0);
    },
  );

  test("Given a fingerprint mismatch and a failed remove, When bringing up, Then start fails instead of keeping old PortBindings", async () => {
    // Given: existing container still publishes 18080; planned host port is 38080; DELETE is rejected.
    const fake = makeFakeApi({ deleteStatus: 409 });
    const original = planWithHostPort(38080);
    const plan = {
      ...original,
      services: Object.fromEntries(
        Object.entries(original.services).map(([name, service]) => [
          name,
          {
            ...service,
            listenerAuthority: {
              owner: "launcher" as const,
              daemon: "node",
              port: 3000,
              setting: "--port 3000",
            },
          },
        ]),
      ),
    };

    // When
    const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api, ctx }));

    // Then: recreate must not treat 409-create as success on the leftover container.
    const failures = Exit.isFailure(exit)
      ? Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))
      : [];
    expect(failures).toContainEqual(
      expect.objectContaining({
        _tag: "ServiceStartError",
        operation: "bringUp.remove",
        service: "web",
        remediation: APPLY_REMEDIATION,
      }),
    );
    expect(createCalls(fake.calls)).toEqual([]);
  });

  test("Given a fingerprint mismatch and a successful remove, When bringing up, Then the container is recreated", async () => {
    // Given
    const fake = makeFakeApi({ deleteStatus: 204 });
    const plan = planWithHostPort(38080);

    // When
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));

    // Then
    expect(result.changed).toBe(true);
    expect(createCalls(fake.calls)).toHaveLength(1);
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/containers/"))).toBe(
      true,
    );
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/networks/"))).toBe(
      false,
    );
  });

  test("recreates an existing stopped container when its host-proxy contract changes", async () => {
    const base = planWithHostPort(18080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const overlay = (containerDir: string, contract: string): ServicePlan =>
      makeServicePlanFixture({
        ...service,
        environment: { ...hostProxyRuntimeEnv },
        mounts: hostProxyOverlayMounts({ containerDir }),
        extensions: trustedHostProxyExtension(contract),
      });
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      services: { [serviceName]: overlay("/home/user/new/container", "new") },
      primaryService: base.primaryService,
    });
    const fake = makeFakeApi({
      deleteStatus: 204,
      existingPlan: { ...base, services: { [serviceName]: overlay("/home/user/old/container", "old") } },
      existingMounts: [
        { Type: "bind", Source: "/home/user/old/container", Destination: "/run/lando/host-proxy" },
      ],
      existingNetworks: ["recreate-ports-network"],
      networkExists: true,
    });

    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));

    expect(result.changed).toBe(true);
    expect(createCalls(fake.calls)).toHaveLength(1);
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/containers/"))).toBe(
      true,
    );
    expect(createCalls(fake.calls)[0]?.body).toMatchObject({
      HostConfig: { Binds: expect.arrayContaining(["/home/user/new/container:/run/lando/host-proxy:ro"]) },
    });
  });

  test("recreates when a gpg relay directory source changes", async () => {
    // Given
    const fake = makeFakeApi({
      deleteStatus: 204,
      agentMount: { Type: "bind", Source: "/old", Destination: "/run/lando/gpg-agent" },
    });
    const base = planWithHostPort(18080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      services: {
        [serviceName]: makeServicePlanFixture({
          ...service,
          mounts: [
            {
              type: "bind",
              source: "/new",
              target: PortablePath.make("/run/lando/gpg-agent"),
              readOnly: true,
              realization: "passthrough",
            },
          ],
        }),
      },
      primaryService: base.primaryService,
    });
    // When
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    // Then
    expect(result.changed).toBe(true);
    expect(createCalls(fake.calls)).toHaveLength(1);
  });

  test("does not compare unrelated bind sources without a host-proxy contract", async () => {
    const base = planWithHostPort(18080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      services: {
        [serviceName]: makeServicePlanFixture({
          ...service,
          mounts: [
            {
              type: "bind",
              source: "/home/user/new/host-proxy.sock",
              target: PortablePath.make("/run/lando/host-proxy.sock"),
              readOnly: true,
              realization: "passthrough",
            },
          ],
        }),
      },
      primaryService: base.primaryService,
    });
    const fake = makeFakeApi({
      deleteStatus: 204,
      existingBindSource: "/home/user/old/host-proxy.sock",
      existingPlan: plan,
    });
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    expect(result.changed).toBe(false);
    expect(createCalls(fake.calls)).toHaveLength(0);
  });
  test("reuses an existing container when its host-proxy contract is unchanged", async () => {
    const base = planWithHostPort(18080);
    const service = base.services[serviceName];
    if (service === undefined) throw new Error("Test service is missing.");
    const desired: ServicePlan = makeServicePlanFixture({
      ...service,
      environment: { ...hostProxyRuntimeEnv },
      mounts: hostProxyOverlayMounts({ containerDir: hostProxyContainerDir }),
      extensions: trustedHostProxyExtension("stable-contract"),
    });
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      services: { [serviceName]: desired },
      primaryService: base.primaryService,
    });

    const fake = makeFakeApi({
      deleteStatus: 204,
      existingPlan: plan,
      existingMounts: [{ Type: "bind", Source: hostProxyContainerDir, Destination: "/run/lando/host-proxy" }],
      existingNetworks: ["recreate-ports-network"],
      networkExists: true,
    });
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));

    expect(result.changed).toBe(false);
    expect(createCalls(fake.calls)).toHaveLength(0);
  });
  test("recreates a global published service on only the shared network", async () => {
    const base = planWithHostPort(38080);
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      id: AppId.make("global"),
      name: "Global",
      slug: "global",
      networking: {
        perAppBridge: null,
        sharedNetworkMembership: {
          name: "lando_bridge_network",
          aliases: { [ServiceName.make("web")]: ["web.global.internal"] },
        },
      },
      primaryService: base.primaryService,
    });

    const fake = makeFakeApi({
      deleteStatus: 204,
      existingContainerName: "lando-global--web",
      existingPlan: plan,
    });
    const result = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));

    expect(result.changed).toBe(true);
    const createdNetworks = fake.calls
      .filter((call) => call.method === "POST" && call.path === "/networks/create")
      .map((call) => Reflect.get(call.body as object, "Name"));
    expect(createdNetworks).toEqual(["lando_bridge_network"]);
    const created = createCalls(fake.calls);
    expect(created).toHaveLength(1);
    expect(created[0]?.body).toMatchObject({
      NetworkingConfig: {
        EndpointsConfig: {
          lando_bridge_network: { Aliases: ["web.global.internal"] },
        },
      },
    });
  });
  test("Given inspect without PortBindings, When bringing up a pinned hostPort plan, Then the running container is not recreated", async () => {
    // Given: fake inspect returns State.Running only; planned hostPort is pinned.
    const plan = planWithHostPort(38080);
    const fake = makeFakeApi({ deleteStatus: 204, omitPortBindings: true, existingPlan: plan });

    // When
    const first = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    const second = await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));

    // Then: unknown inspect fingerprint is not a proven mismatch.
    expect(first.changed).toBe(false);
    expect(second.changed).toBe(false);
    expect(createCalls(fake.calls)).toEqual([]);
  });
});

const assignedHostPortPlan = (): AppPlan => {
  const base = planWithHostPort(18080);
  const service = base.services[serviceName];
  if (service === undefined) throw new Error("Test service is missing.");
  return makeAppPlanFixture({
    ...base,
    services: {
      [serviceName]: makeServicePlanFixture({
        ...service,
        endpoints: service.endpoints.map((endpoint) =>
          endpoint.kind === "published"
            ? { ...endpoint, publication: { bindAddress: "127.0.0.1" } }
            : endpoint,
        ),
      }),
    },
    primaryService: base.primaryService,
  });
};

const volumePlan = (): AppPlan => {
  const base = planWithHostPort(18080);
  const service = base.services[serviceName];
  if (service === undefined) throw new Error("Test service is missing.");
  return makeAppPlanFixture({
    ...base,
    services: {
      [serviceName]: makeServicePlanFixture({
        ...service,
        mounts: [{ type: "volume", store: "data", target: PortablePath.make("/data"), readOnly: false }],
      }),
    },
    primaryService: base.primaryService,
  });
};

test("reports a kept container for an unchanged running service", async () => {
  const fake = makeFakeApi({
    deleteStatus: 204,
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const result = await Effect.runPromise(
    bringUp(planWithHostPort(18080), { api: fake.api, ctx, reconcile: false }),
  );
  expect(result.services).toEqual({ web: { action: "kept" } });
});

test("reports a started container for an unchanged stopped service", async () => {
  const fake = makeFakeApi({
    deleteStatus: 204,
    running: false,
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const result = await Effect.runPromise(
    bringUp(planWithHostPort(18080), { api: fake.api, ctx, reconcile: false }),
  );
  expect(result.services).toEqual({ web: { action: "started" } });
});

test("reports a created container when none existed", async () => {
  const fake = makeFakeApi({ deleteStatus: 204, containerExists: false, networkExists: true });
  const result = await Effect.runPromise(
    bringUp(planWithHostPort(18080), { api: fake.api, ctx, reconcile: false }),
  );
  expect(result.services).toEqual({ web: { action: "created" } });
});

test("reports a replacement caused by create-config drift", async () => {
  const base = planWithHostPort(18080);
  const service = base.services[serviceName];
  if (service === undefined) throw new Error("Test service is missing.");
  const { [CREATE_CONFIG_LABEL]: _stale, ...ownershipLabels } = commonContainerLabels(base, service);
  const fake = makeFakeApi({
    deleteStatus: 204,
    existingLabels: ownershipLabels,
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const result = await Effect.runPromise(bringUp(base, { api: fake.api, ctx, reconcile: false }));
  expect(result.services).toEqual({ web: { action: "replaced", reason: "config" } });
});

test("reports a replacement caused by published-port drift", async () => {
  const fake = makeFakeApi({
    deleteStatus: 204,
    existingHostPort: "18081",
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const result = await Effect.runPromise(
    bringUp(planWithHostPort(18080), { api: fake.api, ctx, reconcile: false }),
  );
  expect(result.services).toEqual({ web: { action: "replaced", reason: "publish-port" } });
});

test("reports a replacement caused by a missing planned network", async () => {
  const fake = makeFakeApi({
    deleteStatus: 204,
    networkExists: true,
    existingNetworks: [],
  });
  const result = await Effect.runPromise(
    bringUp(planWithHostPort(18080), { api: fake.api, ctx, reconcile: false }),
  );
  expect(result.services).toEqual({ web: { action: "replaced", reason: "network" } });
});

test("reports reconcile as the replacement reason when reconcile forced it", async () => {
  const fake = makeFakeApi({
    deleteStatus: 204,
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const result = await Effect.runPromise(
    bringUp(planWithHostPort(18080), { api: fake.api, ctx, reconcile: true }),
  );
  expect(result.services).toEqual({ web: { action: "replaced", reason: "reconcile" } });
});

test("reports a host-port recovery replacement of a container that existed before apply", async () => {
  const base = assignedHostPortPlan();
  const fake = makeFakeApi({
    deleteStatus: 204,
    running: false,
    failStartWithBindRejection: true,
    existingPlan: base,
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const result = await Effect.runPromise(bringUp(base, { api: fake.api, ctx, reconcile: false }));
  expect(result.services).toEqual({ web: { action: "replaced", reason: "host-port" } });
});

test("host-port recovery of a supervised service keeps the container when the image cannot be read", async () => {
  const assigned = assignedHostPortPlan();
  const service = assigned.services[serviceName];
  if (service === undefined) throw new Error("Test service is missing.");
  const plan: AppPlan = makeAppPlanFixture({
    ...assigned,
    services: {
      [serviceName]: makeServicePlanFixture({
        ...service,
        command: "nginx -g 'daemon off;'",
        extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run" },
      }),
    },
    primaryService: assigned.primaryService,
  });
  // The fake engine answers image inspection with HTTP 500.
  const fake = makeFakeApi({
    deleteStatus: 204,
    running: false,
    failStartWithBindRejection: true,
    existingPlan: plan,
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const exit = await Effect.runPromiseExit(bringUp(plan, { api: fake.api, ctx, reconcile: false }));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(fake.calls.some((call) => call.path.startsWith("/images/"))).toBe(true);
  expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/containers/"))).toBe(
    false,
  );
  expect(createCalls(fake.calls)).toEqual([]);
});

test("reports uncovered engine-named volumes only if inspect finds no Lando creation labels", async () => {
  const base = volumePlan();
  const service = base.services[serviceName];
  if (service === undefined) throw new Error("Test service is missing.");
  const fake = makeFakeApi({
    deleteStatus: 204,
    existingLabels: commonContainerLabels(base, service),
    existingVolumeLabels: { ["a".repeat(64)]: {}, ["b".repeat(64)]: { [VOLUME_INSTANCE_LABEL]: "created" } },
    existingMounts: [
      { Type: "volume", Name: "data", Source: "data", Destination: "/data" },
      { Type: "volume", Name: "a".repeat(64), Source: "anonymous-1", Destination: "/var/lib/anonymous" },
      { Type: "volume", Name: "b".repeat(64), Source: "named-hex", Destination: "/var/lib/named-hex" },
      { Type: "volume", Name: "c".repeat(64), Source: "unverified", Destination: "/var/lib/unverified" },
      { Type: "volume", Source: "/engine/volumes/unknown", Destination: "/var/lib/unknown" },
      // A named volume the plan no longer mounts survives the replacement.
      {
        Type: "volume",
        Name: "lando-app--web--shadow--app-vendor-64784057",
        Source: "lando-app--web--shadow--app-vendor-64784057",
        Destination: "/app/vendor",
      },
      { Type: "bind", Source: "/host/cache", Destination: "/cache" },
    ],
    networkExists: true,
    existingNetworks: ["recreate-ports-network"],
  });
  const result = await Effect.runPromise(bringUp(base, { api: fake.api, ctx, reconcile: true }));
  expect(result.services).toEqual({
    web: {
      action: "replaced",
      reason: "reconcile",
      anonymousVolumes: ["/var/lib/anonymous"],
    },
  });
});
