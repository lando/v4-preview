import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime, Effect, Exit } from "effect";
import { type EngineDialect, dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { bringDown } from "../src/podman/bring-down.ts";
import { bringUp, commonContainerLabels } from "./support/service-creation.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("lifecycle-dialect-app");
const serviceName = ServiceName.make("web");
const ctx = { providerId: "docker", remediation: "Repair Docker and retry.", env: {} } as const;
const service: ServicePlan = makeServicePlanFixture({
  name: serviceName,
  type: "generic",
  provider: providerId,
  artifact: { kind: "ref", ref: "example/web:latest" },
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-09-20T00:00:00Z"),
    source: "container-runtime/lifecycle-dialect.test.ts",
    runtime: 4,
  },
});
const plan: AppPlan = makeExecutableAppPlanFixture({
  id: appId,
  name: "Lifecycle Dialect App",
  slug: "lifecycle-dialect-app",
  root: AbsolutePath.make("/tmp/lifecycle-dialect-app"),
  provider: providerId,
  services: { [serviceName]: service },
  metadata: service.metadata,
});

const makeBringUpApi = (
  createResponses: ReadonlyArray<EngineHttpResponse> = [{ status: 201, body: "{}" }],
  options: { readonly existing?: boolean; readonly plan?: AppPlan; readonly engine?: EngineDialect } = {},
) => {
  const requests: EngineHttpRequest[] = [];
  let created = options.existing === true;
  let createIndex = 0;
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          return { status: 404, body: "{}" };
        }
        if (
          request.method === "POST" &&
          ["/networks/create", "/libpod/networks/create"].includes(request.path)
        ) {
          return { status: 201, body: "{}" };
        }
        if (request.method === "GET" && request.path.endsWith("/json")) {
          return created
            ? {
                status: 200,
                body: JSON.stringify({
                  Id: "lando-lifecycle-dialect-app--web-id",
                  Config: { Labels: commonContainerLabels(options.plan ?? plan, service, options.engine) },
                  State: { Running: true, Status: "running" },
                }),
              }
            : { status: 404, body: "{}" };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create?")) {
          const response = createResponses[Math.min(createIndex, createResponses.length - 1)] ?? {
            status: 201,
            body: "{}",
          };
          createIndex += 1;
          created = response.status === 201 || response.status === 409;
          return response;
        }
        if (request.method === "POST" && request.path.endsWith("/connect")) {
          return { status: 200, body: "{}" };
        }
        if (request.method === "POST" && request.path.endsWith("/start")) {
          return { status: 204, body: "" };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
  };
  return { api, requests };
};

describe("lifecycle dialect", () => {
  test("preserves the ordered complete resolved environment", async () => {
    // Given
    const environment = {
      PLAIN: "visible",
      TOKEN: "${secret:API_TOKEN}",
      SSH_AUTH_SOCK: "/run/lando/ssh-agent/agent.sock",
      LAST: "last",
    };
    const appliedPlan = { ...plan, services: { [serviceName]: { ...service, environment } } };
    const fake = makeBringUpApi();
    // When
    await Effect.runPromise(
      bringUp(appliedPlan, {
        api: fake.api,
        ctx,
        dialect: dockerLifecycleDialect,
        resolveServiceEnvironment: () => Effect.succeed({ ...environment, TOKEN: "resolved-canary" }),
      }),
    );
    // Then
    expect(
      fake.requests.find((request) => request.path.startsWith("/containers/create?"))?.body,
    ).toMatchObject({
      Env: [
        "PLAIN=visible",
        "TOKEN=resolved-canary",
        "SSH_AUTH_SOCK=/run/lando/ssh-agent/agent.sock",
        "LAST=last",
      ],
    });
    expect(appliedPlan.services[serviceName]?.environment).toEqual(environment);
    expect(JSON.stringify(appliedPlan)).not.toContain("resolved-canary");
  });

  test("uses the complete callback map without retaining omitted plan variables", async () => {
    // Given
    const appliedPlan = {
      ...plan,
      services: { [serviceName]: { ...service, environment: { PLAIN: "visible", LAST: "last" } } },
    };
    const fake = makeBringUpApi();
    // When
    await Effect.runPromise(
      bringUp(appliedPlan, { api: fake.api, ctx, resolveServiceEnvironment: () => Effect.succeed({}) }),
    );
    // Then
    expect(
      fake.requests.find((request) => request.path.startsWith("/containers/create?"))?.body,
    ).toMatchObject({
      Env: [],
    });
  });

  test("connects each created container to the shared network after ensuring its image", async () => {
    // Given
    const fake = makeBringUpApi();
    const calls: string[] = [];

    // When
    await Effect.runPromise(
      bringUp(plan, {
        api: fake.api,
        ctx,
        dialect: dockerLifecycleDialect,
        ensureImage: ({ force }) =>
          Effect.sync(() => calls.push(`ensure:${force}`)).pipe(Effect.as(undefined)),
      }),
    );

    // Then
    const createIndex = fake.requests.findIndex((request) => request.path.startsWith("/containers/create?"));
    const connectRequests = fake.requests.filter((request) => request.path.endsWith("/connect"));
    expect(calls).toEqual(["ensure:false"]);
    expect(createIndex).toBeGreaterThan(-1);
    expect(connectRequests).toHaveLength(1);
    expect(connectRequests[0]).toMatchObject({
      method: "POST",
      path: "/networks/lando_bridge_network/connect",
      body: {
        Container: "lando-lifecycle-dialect-app--web",
        EndpointConfig: { Aliases: ["web.lifecycle-dialect-app.internal"] },
      },
    });
    const createBody = fake.requests[createIndex]?.body;
    expect(createBody).toMatchObject({
      NetworkingConfig: {
        EndpointsConfig: { "lando-lifecycle-dialect-app": { Aliases: ["web"], GwPriority: 1 } },
      },
    });
  });

  test.each([
    { dialect: dockerLifecycleDialect, startInterval: false, floors: ["1.48"] },
    { dialect: dockerLifecycleDialect, startInterval: true, floors: ["1.48", "1.44"] },
    { dialect: libpodLifecycleDialect, startInterval: true, floors: ["1.44"] },
    { dialect: libpodLifecycleDialect, startInterval: false, floors: undefined },
  ] as const)(
    "$dialect.engine create with start interval $startInterval asks for API floors $floors",
    async ({ dialect, startInterval, floors }) => {
      // Given a service whose native healthcheck may carry a start interval
      const extensions = startInterval ? { compose: { healthcheck: { start_interval: "2s" } } } : {};
      const appliedPlan = { ...plan, services: { [serviceName]: { ...service, extensions } } };
      const fake = makeBringUpApi([{ status: 201, body: "{}" }], { plan: appliedPlan });
      // When
      await Effect.runPromise(bringUp(appliedPlan, { api: fake.api, ctx, dialect }));
      // Then the create request names every API floor its fields need
      const create = fake.requests.find((request) => request.path.startsWith("/containers/create?"));
      expect(create?.minimumApiVersions).toEqual(floors);
    },
  );

  test("a create that mounts part of a volume asks for the API version that honors it", async () => {
    const mount = {
      type: "volume" as const,
      store: "app-data",
      target: PortablePath.make("/data"),
      readOnly: false,
    };
    const floorsOf = async (mounts: ReadonlyArray<ServicePlan["mounts"][number]>) => {
      const appliedPlan = { ...plan, services: { [serviceName]: { ...service, mounts } } };
      const fake = makeBringUpApi([{ status: 201, body: "{}" }], { plan: appliedPlan });
      await Effect.runPromise(bringUp(appliedPlan, { api: fake.api, ctx, dialect: libpodLifecycleDialect }));
      return fake.requests.find((request) => request.path.startsWith("/containers/create?"))
        ?.minimumApiVersions;
    };
    expect(await floorsOf([{ ...mount, subpath: "tenant" }])).toEqual(["1.45"]);
    expect(await floorsOf([mount])).toBeUndefined();
  });

  test.each([
    { dialect: libpodLifecycleDialect, logConfig: { Type: "k8s-file", Config: { "max-size": "30m" } } },
    {
      dialect: dockerLifecycleDialect,
      logConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
  ] as const)(
    "$dialect.engine create bounds log storage to about 30 MB when the service authors no logging",
    async ({ dialect, logConfig }) => {
      // Given
      const fake = makeBringUpApi();
      // When
      await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, dialect }));
      // Then
      const create = fake.requests.find((request) => request.path.startsWith("/containers/create?"));
      expect(create?.body).toHaveProperty("HostConfig.LogConfig", logConfig);
    },
  );

  test.each([{ dialect: libpodLifecycleDialect }, { dialect: dockerLifecycleDialect }] as const)(
    "$dialect.engine create sends authored logging alone, with none of the default bound",
    async ({ dialect }) => {
      // Given a service that names a driver and no size options
      const extensions = { compose: { logging: { driver: "journald" } } };
      const appliedPlan = { ...plan, services: { [serviceName]: { ...service, extensions } } };
      const fake = makeBringUpApi([{ status: 201, body: "{}" }], { plan: appliedPlan });
      // When
      await Effect.runPromise(bringUp(appliedPlan, { api: fake.api, ctx, dialect }));
      // Then
      const create = fake.requests.find((request) => request.path.startsWith("/containers/create?"));
      expect(create?.body).toHaveProperty("HostConfig.LogConfig", { Type: "journald" });
    },
  );

  for (const dialect of [dockerLifecycleDialect, libpodLifecycleDialect]) {
    test(`${dialect.engine} uses explicit shared-only membership without a later connect`, async () => {
      // Given
      const globalPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        id: AppId.make("not-a-magic-id"),
        name: "global",
        slug: "global",
        networking: landoNetworkingPlan({
          slug: "global",
          serviceNames: ["web"],
          sharedCrossAppNetwork: true,
          perAppBridge: false,
        }),
        primaryService: plan.primaryService,
      });
      const fake = makeBringUpApi();

      // When
      await Effect.runPromise(bringUp(globalPlan, { api: fake.api, ctx, dialect }));

      // Then
      expect(
        fake.requests.find((request) => request.path.startsWith("/containers/create?"))?.body,
      ).toMatchObject({
        NetworkingConfig: {
          EndpointsConfig: {
            lando_bridge_network: {
              Aliases: ["web.global.internal"],
              ...(dialect.engine === "docker" ? { GwPriority: 1 } : {}),
            },
          },
        },
      });
      expect(fake.requests.filter((request) => request.path.endsWith("/connect"))).toEqual([]);
      expect(
        fake.requests.filter((request) => request.path === "/networks/create").map((request) => request.body),
      ).toEqual([{ Name: "lando_bridge_network", Driver: "bridge" }]);
    });
    test(`${dialect.engine} honors a private bridge even with the reserved app id`, async () => {
      const fake = makeBringUpApi();
      const networking = landoNetworkingPlan({
        slug: "shop",
        serviceNames: ["web"],
        sharedCrossAppNetwork: true,
      });
      await Effect.runPromise(
        bringUp({ ...plan, id: AppId.make("global"), networking }, { api: fake.api, ctx, dialect }),
      );
      const create = fake.requests.find((request) => request.path.startsWith("/containers/create?"));
      expect(create?.body).toMatchObject({
        NetworkingConfig: { EndpointsConfig: { "lando-shop": { Aliases: ["web"] } } },
      });
      expect(
        fake.requests
          .filter((request) => ["/networks/create", "/libpod/networks/create"].includes(request.path))
          .map((request) =>
            typeof request.body === "object" && request.body !== null
              ? (Reflect.get(request.body, "Name") ?? Reflect.get(request.body, "name"))
              : undefined,
          ),
      ).toEqual(["lando-shop", "lando_bridge_network"]);
      expect(fake.requests.filter((request) => request.path.endsWith("/connect"))).toHaveLength(
        dialect.engine === "docker" ? 1 : 0,
      );
    });
  }

  test("reconnects an existing container to the shared network", async () => {
    const fake = makeBringUpApi([{ status: 201, body: "{}" }], { existing: true, engine: "docker" });

    await Effect.runPromise(
      bringUp(plan, {
        api: fake.api,
        ctx,
        dialect: dockerLifecycleDialect,
      }),
    );

    expect(fake.requests.some((request) => request.path.startsWith("/containers/create?"))).toBe(false);
    expect(fake.requests.filter((request) => request.path.endsWith("/connect"))).toEqual([
      {
        method: "POST",
        path: "/networks/lando_bridge_network/connect",
        body: {
          Container: "lando-lifecycle-dialect-app--web",
          EndpointConfig: { Aliases: ["web.lifecycle-dialect-app.internal"] },
        },
      },
    ]);
  });

  test("reattaches a global container on later Docker bring-ups without connecting redundantly on creation", async () => {
    const globalPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: AppId.make("global"),
      slug: "global",
      networking: landoNetworkingPlan({
        slug: "global",
        serviceNames: ["web"],
        sharedCrossAppNetwork: true,
        perAppBridge: false,
      }),
      primaryService: plan.primaryService,
    });
    const fake = makeBringUpApi(undefined, { plan: globalPlan, engine: "docker" });
    const options = { api: fake.api, ctx, dialect: dockerLifecycleDialect };

    await Effect.runPromise(bringUp(globalPlan, options));
    expect(fake.requests.filter((request) => request.path.endsWith("/connect"))).toEqual([]);
    fake.requests.length = 0;

    await Effect.runPromise(bringUp(globalPlan, options));

    expect(fake.requests.some((request) => request.path.startsWith("/containers/create?"))).toBe(false);
    expect(fake.requests.filter((request) => request.path.endsWith("/connect"))).toEqual([
      {
        method: "POST",
        path: "/networks/lando_bridge_network/connect",
        body: {
          Container: "lando-global--web",
          EndpointConfig: { Aliases: ["web.global.internal"] },
        },
      },
    ]);
  });

  test("forces one image ensure and retries create once after a missing-image response", async () => {
    // Given
    const fake = makeBringUpApi([
      { status: 404, body: '{"message":"No such image: example/web:latest"}' },
      { status: 201, body: "{}" },
    ]);
    const forces: boolean[] = [];

    // When
    await Effect.runPromise(
      bringUp(plan, {
        api: fake.api,
        ctx,
        dialect: dockerLifecycleDialect,
        ensureImage: ({ force }) => Effect.sync(() => forces.push(force)).pipe(Effect.as(undefined)),
        retryCreateOnMissingImage: true,
      }),
    );

    // Then
    expect(forces).toEqual([false, true]);
    expect(fake.requests.filter((request) => request.path.startsWith("/containers/create?"))).toHaveLength(2);
  });

  test("fails a missing-image create for a Lando-built image without a forced pull", async () => {
    // Given Docker reports the built image missing at create time.
    const fake = makeBringUpApi([{ status: 404, body: '{"message":"No such image: lando-build-web"}' }]);
    const forces: boolean[] = [];
    const builtPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        [serviceName]: makeServicePlanFixture({
          ...service,
          artifact: { kind: "ref", ref: "lando-build-web", origin: "build" },
        }),
      },
      primaryService: plan.primaryService,
    });

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        bringUp(builtPlan, {
          api: fake.api,
          ctx,
          dialect: dockerLifecycleDialect,
          ensureImage: ({ force }) => Effect.sync(() => forces.push(force)).pipe(Effect.as(undefined)),
          retryCreateOnMissingImage: true,
        }),
      ),
    );

    // Then
    expect(error).toMatchObject({
      _tag: "ProviderUnavailableError",
      remediation: "Run `lando rebuild -s web` to build it again.",
    });
    expect(forces).toEqual([false]);
    expect(fake.requests.filter((request) => request.path.startsWith("/containers/create?"))).toHaveLength(1);
  });

  test("does not ensure or pull-pin a build-only service", async () => {
    const fake = makeBringUpApi();
    const calls: string[] = [];
    const buildPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        [serviceName]: makeServicePlanFixture({
          ...service,
          artifact: {
            kind: "build",
            context: AbsolutePath.make("/tmp/lifecycle-dialect-build"),
            specInline: "FROM scratch",
          },
          extensions: { compose: { build: { platforms: ["linux/amd64"] } } },
        }),
      },
      primaryService: plan.primaryService,
    });

    const exit = await Effect.runPromiseExit(
      bringUp(buildPlan, {
        api: fake.api,
        ctx,
        dialect: dockerLifecycleDialect,
        ensureImage: ({ ref, force }) =>
          Effect.sync(() => calls.push(`ensure:${ref}:${force}`)).pipe(Effect.as(undefined)),
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
    expect(fake.requests.every((request) => !request.path.includes("/images/create"))).toBe(true);
  });

  test("skips the libpod volume prune endpoint for the Docker lifecycle dialect", async () => {
    // Given
    const requests: EngineHttpRequest[] = [];
    const api: EngineHttpApi = {
      request: (request) =>
        Effect.sync(() => {
          requests.push(request);
          if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
            return { status: 200, body: "[]" };
          }
          if (request.path === "/volumes") return { status: 200, body: '{"Volumes":[]}' };
          return { status: 404, body: "{}" };
        }),
    };

    // When
    await Effect.runPromise(bringDown(plan, { api, ctx, dialect: dockerLifecycleDialect, volumes: true }));

    // Then
    expect(requests.some((request) => request.path.startsWith("/libpod/volumes/prune"))).toBe(false);
  });
});
