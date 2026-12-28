import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInfoSummary, infoApp, renderInfoAppResult } from "@lando/core/cli/operations";
import { ProviderUnavailableError } from "@lando/core/errors";
import {
  AbsolutePath,
  type AppAgentEnvConfig,
  AppId,
  type AppPlan,
  LogSource,
  type LogSource as LogSourceShape,
  PortNumber,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  ServiceInfo,
  ServiceName,
  type ServicePlan,
} from "@lando/core/schema";
import {
  AppPlanner,
  type ConfigService,
  LandofileService,
  RouterService,
  RuntimeProviderRegistry,
} from "@lando/core/services";
import { AGENT_CONTEXT_ENV_ALLOWLIST } from "@lando/engine/config/agent-env";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  TestRouterService,
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { DateTime, Effect, Layer, Schema, Stream, Struct } from "effect";
import { agentEnvConfigServiceLayer, emptyConfigServiceLayer } from "./agent-env-test-config.ts";
import { type RunResult, runSource } from "./subprocess-support.ts";

const providerId = ProviderId.make("lando");

const capabilities: ProviderCapabilities = {
  ...Struct.omit(TestRuntimeProvider.capabilities, [
    "composeKnobs",
    "composeServiceFields",
    "authoredNetworks",
    "composeProjectFields",
  ]),
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  architectureEmulation: false,
  composeSpec: "portable",
};

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "info.scenario.test",
  runtime: 4 as const,
};

const servicePlan = (name: "node" | "postgres" | "memcached" | "valkey"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: name === "node" ? "node:lts" : name,
    provider: providerId,
    artifact: {
      kind: "ref",
      ref:
        name === "node"
          ? "node:22-alpine"
          : name === "postgres"
            ? "postgres:16-alpine"
            : name === "memcached"
              ? "memcached:1.6"
              : "valkey/valkey:8",
    },
    command:
      name === "node"
        ? ["node", "server.js"]
        : name === "postgres"
          ? ["postgres"]
          : name === "memcached"
            ? ["memcached"]
            : ["valkey-server"],
    environment:
      name === "postgres"
        ? { POSTGRES_USER: "lando", POSTGRES_DB: "appdb", POSTGRES_PASSWORD: "secret" }
        : {},
    ...(name === "postgres"
      ? {
          connection: {
            family: "postgres",
            port: PortNumber.make(5432),
            creds: {
              user: "lando",
              database: "appdb",
              password: { _tag: "SecretRef", reference: "POSTGRES" },
            },
          },
        }
      : {}),
    mounts:
      name === "postgres"
        ? [
            {
              type: "volume",
              store: "test_info_postgres_data",
              target: PortablePath.make("/var/lib/postgresql/data"),
              readOnly: false,
            },
          ]
        : [],
    endpoints:
      name === "node"
        ? [
            {
              kind: "published",
              port: 3000,
              protocol: "http",
              name: "http",
              publication: { hostPort: 3000 },
            },
          ]
        : name === "postgres"
          ? [
              {
                kind: "published",
                port: 5432,
                protocol: "tcp",
                name: "database",
                publication: { hostPort: 5432 },
              },
            ]
          : name === "memcached"
            ? [
                {
                  kind: "published",
                  port: 11211,
                  protocol: "tcp",
                  name: "cache",
                  publication: { hostPort: 11211 },
                },
              ]
            : [
                {
                  kind: "published",
                  port: 6379,
                  protocol: "tcp",
                  name: "valkey",
                  publication: { hostPort: 6379 },
                },
              ],
    routes: [],
    dependsOn:
      name === "node"
        ? [{ service: ServiceName.make("postgres"), condition: "service_started", required: true }]
        : [],
    hostAliases: [],
    metadata,
    extensions: {},
  });

const node = servicePlan("node");
const postgres = servicePlan("postgres");
const memcached = servicePlan("memcached");
const valkey = servicePlan("valkey");

const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("test-info"),
  name: "test-info",
  slug: "test-info",
  root: AbsolutePath.make("/tmp/test-info"),
  provider: providerId,
  services: {
    [node.name]: node,
    [postgres.name]: postgres,
    [memcached.name]: memcached,
    [valkey.name]: valkey,
  },
  stores: [{ name: "test_info_postgres_data", kind: "data", scope: "app" }],
  primaryService: undefined,
});

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-info-scenario-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> =>
  runSource({ root: cwd }, args);

const makeInfoLayer = (
  state: "running" | "stopped",
  options?: {
    readonly landofile?: { readonly agentEnv?: AppAgentEnvConfig };
    readonly onDiscover?: () => void;
    readonly config?: Layer.Layer<ConfigService>;
    readonly plannedApp?: AppPlan;
    readonly providerCapabilities?: ProviderCapabilities;
    readonly proxyAuthorities?: ReadonlyArray<{
      readonly scheme: "http" | "https";
      readonly hostname: string;
      readonly port: number;
    }>;
    readonly inspectCalls?: ServiceName[];
    readonly mounts?: ServiceRuntimeInfo["mounts"];
  },
) => {
  const plannedApp = options?.plannedApp ?? plan;
  const providerCapabilities = options?.providerCapabilities ?? capabilities;
  const provider: RuntimeProviderShape = {
    id: "lando",
    displayName: "Lando Runtime Provider",
    version: "0.0.0",
    platform: "linux",
    capabilities: providerCapabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "buildArtifact",
          message: "unavailable",
          remediation: "Install or start the `lando` provider and confirm it can perform `buildArtifact`.",
        }),
      ),
    pullArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "pullArtifact",
          message: "unavailable",
          remediation: "Install or start the `lando` provider and confirm it can perform `pullArtifact`.",
        }),
      ),
    findArtifact: () => Effect.succeed(undefined),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => Effect.succeed({ changed: false }),
    restart: () => Effect.void,
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    bringDown: () =>
      Effect.succeed({ kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } }),
    bringDownObserved: (observed) => Effect.succeed({ service: observed.service, action: "absent" as const }),
    readContainerSecrets: () => Effect.succeed([]),
    exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    execStream: () => Stream.die("not used"),
    run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    runStream: () => Stream.die("not used"),
    logs: () => Stream.die("not used"),
    inspect: (target) =>
      Effect.sync(() => {
        options?.inspectCalls?.push(target.service);
        return {
          app: plannedApp.id,
          service: target.service,
          providerId,
          status: state === "running" ? ("running" as const) : ("exited" as const),
          ...(options?.mounts === undefined ? {} : { mounts: options.mounts }),
          publications: {
            status: "present",
            bindings:
              state === "running"
                ? (plannedApp.services[target.service]?.endpoints ?? []).flatMap((endpoint) =>
                    endpoint.kind === "published" && endpoint.publication.hostPort !== undefined
                      ? [
                          {
                            port: endpoint.port,
                            transport: endpoint.protocol === "udp" ? ("udp" as const) : ("tcp" as const),
                            bindAddress: endpoint.publication.bindAddress ?? "127.0.0.1",
                            hostPort: endpoint.publication.hostPort,
                          },
                        ]
                      : [],
                  )
                : [],
          },
        };
      }),
    list: () => Effect.succeed([]),
    snapshotVolume: () => Effect.die("not used"),
    removeVolumeSnapshot: () => Effect.die("not used"),
    restoreVolume: () => Effect.die("not used"),
    locateVolume: () => Effect.die("not used"),
    volumeHolders: () => Effect.die("not used"),
    listVolumes: () => Effect.succeed([]),
    removeVolume: () => Effect.succeed({ outcome: "removed" as const }),
    copyToService: () => Effect.die("not used"),
    copyFromService: () => Stream.die("not used"),
    exportVolume: () => Stream.empty,
    importVolume: () => Effect.void,
    exportArtifact: () => Stream.die("not used"),
    importArtifact: () => Effect.die("not used"),
  };

  return Layer.mergeAll(
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.sync(() => {
          options?.onDiscover?.();
          return literalLandofile(
            { name: "test-info", services: {}, ...options?.landofile },
            plannedApp.root,
          );
        }),
      }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plannedApp)) })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(
      RouterService,
      RouterService.of({
        id: "recording",
        capabilities: { wildcardHostnames: true, tls: true, pathPrefixes: true },
        setup: () => Effect.void,
        revalidateStartup: Effect.void,
        applyRoutes: (routes, owner) =>
          Effect.succeed({ app: owner.id, appliedRoutes: routes, authorities: [] }),
        removeRoutes: () => Effect.void,
        observeRoutes: (_app, routes) =>
          Effect.succeed({
            configuredAuthorities: options?.proxyAuthorities ?? [],
            observation: {
              status: "present",
              publications:
                state === "running"
                  ? routes.flatMap((route) =>
                      (options?.proxyAuthorities ?? [])
                        .filter(
                          (authority) =>
                            authority.hostname === route.hostname &&
                            (route.scheme === "both" || authority.scheme === route.scheme),
                        )
                        .map((authority) => ({ route, authority })),
                    )
                  : [],
            },
          }),
        status: Effect.succeed({
          state,
          authorities: options?.proxyAuthorities ?? [],
          configuredApps: [plannedApp.id],
        }),
        stop: Effect.void,
      }),
    ),
    options?.config ?? emptyConfigServiceLayer,
  );
};

describe("lando info", () => {
  test("selects requested services in app-plan order without dependencies", async () => {
    // Given
    const inspectCalls: ServiceName[] = [];

    // When
    const result = await Effect.runPromise(
      infoApp({ services: [valkey.name, node.name, valkey.name] }).pipe(
        Effect.provide(makeInfoLayer("running", { inspectCalls })),
      ),
    );

    // Then
    expect(result.services.map((service) => service.service)).toEqual(["node", "valkey"]);
    expect(inspectCalls).toEqual([node.name, valkey.name]);
  });

  test("validates every requested service before inspection", async () => {
    // Given
    const inspectCalls: ServiceName[] = [];

    // When
    const error = await Effect.runPromise(
      infoApp({ services: [node.name, ServiceName.make("missing")] }).pipe(
        Effect.provide(makeInfoLayer("running", { inspectCalls })),
        Effect.flip,
      ),
    );

    // Then
    expect(error._tag).toBe("ServiceNotFoundError");
    expect(inspectCalls).toEqual([]);
  });

  test("rejects an inherited constructor service before inspection", async () => {
    // Given
    const inspectCalls: ServiceName[] = [];

    // When
    const error = await Effect.runPromise(
      infoApp({ services: [ServiceName.make("constructor")] }).pipe(
        Effect.provide(makeInfoLayer("running", { inspectCalls })),
        Effect.flip,
      ),
    );

    // Then
    expect(error._tag).toBe("ServiceNotFoundError");
    expect(inspectCalls).toEqual([]);
  });

  test("prints running services with host URLs and app-network addresses as plain text", async () => {
    const result = await Effect.runPromise(infoApp().pipe(Effect.provide(makeInfoLayer("running"))));
    const output = renderInfoAppResult(result);

    expect(output).toContain("service\tstate\tHost\tApp Network");
    expect(output).toContain("node\trunning\thttp://localhost:3000\thttp://node:3000");
    expect(output).toContain(
      "postgres\trunning\tpostgresql://lando@localhost:5432/appdb\tpostgresql://lando@postgres:5432/appdb",
    );
    expect(output).toMatch(
      /memcached\trunning\tmemcached:\/\/localhost:11211\tmemcached:\/\/memcached:11211/,
    );
    expect(output).toMatch(
      /valkey\trunning\tvalkey:\/\/localhost:6379,\s*redis:\/\/localhost:6379\tvalkey:\/\/valkey:6379,\s*redis:\/\/valkey:6379/,
    );
    expect(output).not.toContain(`${String.fromCharCode(27)}[`);
  });

  test("retains storage observations and resolved app mounts across the info JSON contract", async () => {
    const appMount = {
      type: "bind" as const,
      source: plan.root,
      target: PortablePath.make("/app"),
      readOnly: false,
      includes: [".git"],
      excludes: ["vendor"],
      realization: "passthrough" as const,
      role: "app" as const,
    };
    const plannedApp = { ...plan, services: { [node.name]: { ...node, mounts: [appMount] } } };
    const inspectCalls: ServiceName[] = [];
    const result = await Effect.runPromise(
      infoApp().pipe(
        Effect.provide(
          makeInfoLayer("running", {
            plannedApp,
            inspectCalls,
            mounts: {
              status: "present",
              mounts: [
                { type: "bind", source: plan.root, target: "/app", readOnly: false },
                { type: "volume", source: "runtime-volume", target: "/data", readOnly: false },
              ],
            },
          }),
        ),
      ),
    );
    const wire = result.services.map((row) => Schema.encodeSync(ServiceInfo)(row));
    expect(inspectCalls).toEqual([node.name]);
    expect(wire[0]?.appMount).toEqual(appMount);
    expect(wire[0]?.mounts).toEqual([
      {
        type: "bind",
        source: plan.root,
        target: "/app",
        readOnly: false,
        origin: "planned",
        observation: "present",
        lifetime: "retained",
      },
      {
        type: "volume",
        source: "runtime-volume",
        target: "/data",
        readOnly: false,
        origin: "runtime",
        observation: "present",
        lifetime: "unknown",
      },
    ]);
    expect(wire[0]?.connections).toHaveLength(2);
  });

  test("retains configured addresses as inactive for stopped services", async () => {
    const result = await Effect.runPromise(infoApp().pipe(Effect.provide(makeInfoLayer("stopped"))));
    const output = renderInfoAppResult(result);

    expect(
      result.services.map((service) => service.connections.map((connection) => connection.state)),
    ).toEqual([
      ["inactive", "inactive"],
      ["inactive", "inactive"],
      ["inactive", "inactive"],
      ["inactive", "inactive"],
    ]);
    expect(output).toContain("node\tstopped\thttp://localhost:3000 [inactive]\thttp://node:3000 [inactive]");
    expect(output).toContain("postgres\tstopped\tpostgresql://lando@localhost:5432/appdb [inactive]");
    expect(output).toContain("memcached\tstopped\tmemcached://localhost:11211 [inactive]");
    expect(output).toContain("valkey\tstopped\tvalkey://localhost:6379, redis://localhost:6379 [inactive]");
    expect(output).not.toContain(`${String.fromCharCode(27)}]8;`);
  });

  test("keeps routed host URLs and app-network addresses in separate lists", async () => {
    // Given
    const routedPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        ...plan.services,
        [node.name]: makeServicePlanFixture({
          ...node,
          endpoints: [{ kind: "internal", port: 3000, protocol: "http", name: "http" }],
        }),
      },
      routes: [
        {
          hostname: "node.test-info.lndo.site",
          priority: 2,
          scheme: "https",
          service: node.name,
          endpoint: 3000,
          backend: { service: node.name, protocol: "http", port: 3000 },
        },
        {
          hostname: "*.node.test-info.lndo.site",
          priority: 2,
          scheme: "https",
          service: node.name,
          endpoint: 3000,
          backend: { service: node.name, protocol: "http", port: 3000 },
        },
      ],
      primaryService: plan.primaryService,
    });

    // When
    const result = await Effect.runPromise(
      infoApp().pipe(
        Effect.provide(
          makeInfoLayer("running", {
            plannedApp: routedPlan,
            proxyAuthorities: [
              { scheme: "https", hostname: "node.test-info.lndo.site", port: 7443 },
              { scheme: "https", hostname: "*.node.test-info.lndo.site", port: 443 },
            ],
          }),
        ),
      ),
    );

    // Then the unpublished listener never becomes a bogus host URL: it is reported
    // only as the address other services dial on the app network.
    const nodeInfo = result.services.find((service) => service.service === "node");
    expect(nodeInfo?.connections.filter((connection) => connection.scope === "host")).toEqual([]);
    expect(nodeInfo?.routes).toMatchObject([
      {
        hostMatch: "exact",
        binding: "assigned",
        state: "active",
        url: "https://node.test-info.lndo.site:7443",
      },
      { host: "*.node.test-info.lndo.site", hostMatch: "pattern", binding: "assigned", state: "active" },
    ]);
    expect(nodeInfo?.connections.filter((connection) => connection.scope === "app")).toMatchObject([
      { source: "listener", binding: "assigned", state: "active", url: "http://node:3000" },
    ]);
    const output = renderInfoAppResult(result);
    expect(output).not.toContain("localhost:3000");
    expect(output).toContain("node\trunning\thttps://node.test-info.lndo.site:7443\thttp://node:3000");
    const lines = output.split("\n");
    expect(lines[1]).toBe("service\tstate\tHost\tApp Network");
    const row = lines.indexOf("node\trunning\thttps://node.test-info.lndo.site:7443\thttp://node:3000");
    expect(row).toBeGreaterThan(1);
    expect(lines[row + 1]).toBe("node\troute-pattern\t*.node.test-info.lndo.site [https pattern]");
  });

  test("prints a visible host-proxy unavailable notice from the plan extension", async () => {
    const plannedApp: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        ...plan.services,
        [node.name]: makeServicePlanFixture({
          ...node,
          extensions: { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } },
        }),
      },
      extensions: {
        ...plan.extensions,
        "@lando/core/host-proxy": {
          runLando: {
            availability: "unavailable",
            reason: "Provider hostReachability is none; host-proxy runLando is disabled.",
          },
        },
      },
      primaryService: plan.primaryService,
    });

    const result = await Effect.runPromise(
      infoApp().pipe(
        Effect.provide(
          makeInfoLayer("running", {
            plannedApp,
            providerCapabilities: { ...capabilities, hostReachability: "none" },
          }),
        ),
      ),
    );
    const output = renderInfoAppResult(result);

    expect(output).toContain("host-proxy");
    expect(output).toContain("unavailable");
    expect(output).toContain("hostReachability");
  });

  test("fails outside an app directory with init remediation", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["info"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("No .lando.yml or .lando.ts found");
      expect(result.stderr).toContain("lando init");
    });
  });
});

describe("lando info --deep — agent-context env audit", () => {
  const offKey = "LANDO_AGENT_ENV";
  const withAgentEnvOff = async <A>(value: string | undefined, run: () => Promise<A>): Promise<A> => {
    const saved = process.env[offKey];
    if (value === undefined) delete process.env[offKey];
    else process.env[offKey] = value;
    try {
      return await run();
    } finally {
      if (saved === undefined) delete process.env[offKey];
      else process.env[offKey] = saved;
    }
  };

  test("omits the agentEnv audit without --deep", async () => {
    const result = await Effect.runPromise(infoApp().pipe(Effect.provide(makeInfoLayer("running"))));
    expect(result.agentEnv).toBeUndefined();
  });

  test("reports only host-present allowlisted names as forwarded", async () => {
    const saved = new Map<string, string | undefined>();
    const overlay: Record<string, string> = { CLAUDECODE: "1", CI: "true" };
    for (const name of [...AGENT_CONTEXT_ENV_ALLOWLIST, "FOO_TOKEN"]) {
      saved.set(name, process.env[name]);
      if (name in overlay) process.env[name] = overlay[name];
      else delete process.env[name];
    }
    try {
      const result = await withAgentEnvOff(undefined, () =>
        Effect.runPromise(infoApp({ deep: true }).pipe(Effect.provide(makeInfoLayer("running")))),
      );
      expect(result.agentEnv?.enabled).toBe(true);
      expect([...(result.agentEnv?.forwarded ?? [])]).toEqual(["CLAUDECODE", "CI"]);
      const rendered = renderInfoAppResult(result);
      expect(rendered).toContain("agent-env\tenabled");
      expect(rendered).toContain("CLAUDECODE");
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("reports present built-ins plus allow minus deny", async () => {
    const saved = new Map<string, string | undefined>();
    const overlay: Record<string, string> = { CLAUDECODE: "1", CI: "true", FOO_TOKEN: "tok" };
    for (const name of [...AGENT_CONTEXT_ENV_ALLOWLIST, "FOO_TOKEN"]) {
      saved.set(name, process.env[name]);
      if (name in overlay) process.env[name] = overlay[name];
      else delete process.env[name];
    }
    try {
      const result = await withAgentEnvOff(undefined, () =>
        Effect.runPromise(
          infoApp({ deep: true }).pipe(
            Effect.provide(
              makeInfoLayer("running", {
                config: agentEnvConfigServiceLayer({ allow: ["FOO_TOKEN"], deny: ["CI"] }),
              }),
            ),
          ),
        ),
      );
      expect(result.agentEnv?.enabled).toBe(true);
      expect(result.agentEnv?.forwarded).toContain("FOO_TOKEN");
      expect(result.agentEnv?.forwarded).toContain("CLAUDECODE");
      expect(result.agentEnv?.forwarded).not.toContain("CI");
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("reports disabled + empty when the app opts out via agentEnv.enabled:false", async () => {
    const result = await withAgentEnvOff(undefined, () =>
      Effect.runPromise(
        infoApp({ deep: true }).pipe(
          Effect.provide(makeInfoLayer("running", { landofile: { agentEnv: { enabled: false } } })),
        ),
      ),
    );
    expect(result.agentEnv?.enabled).toBe(false);
    expect(result.agentEnv?.forwarded).toEqual([]);
    expect(renderInfoAppResult(result)).toContain("agent-env\tdisabled");
  });

  test.each([false, true])("deep resolved app targets retain captured policy enabled=%s", async (enabled) => {
    let discoveries = 0;
    const result = await withAgentEnvOff(undefined, () =>
      Effect.runPromise(
        infoApp(
          { deep: true },
          {
            plan,
            root: AbsolutePath.make(process.cwd()),
            app: { kind: "user", id: plan.id, root: plan.root },
            landofile: literalLandofile(
              { name: "test-info", ...(enabled ? {} : { agentEnv: { enabled: false } }) },
              plan.root,
            ),
          },
        ).pipe(
          Effect.provide(
            makeInfoLayer("running", {
              landofile: { agentEnv: { enabled: !enabled } },
              onDiscover: () => {
                discoveries++;
              },
            }),
          ),
        ),
      ),
    );

    expect(result.agentEnv?.enabled).toBe(enabled);
    if (!enabled) expect(result.agentEnv?.forwarded).toEqual([]);
    expect(discoveries).toBe(0);
  });

  test("reports disabled when LANDO_AGENT_ENV=0", async () => {
    const result = await withAgentEnvOff("0", () =>
      Effect.runPromise(infoApp({ deep: true }).pipe(Effect.provide(makeInfoLayer("running")))),
    );
    expect(result.agentEnv?.enabled).toBe(false);
    expect(result.agentEnv?.forwarded).toEqual([]);
  });
});

describe("lando info — resolved log sources", () => {
  const makeLogSourceLayer = (
    logSources: ReadonlyArray<LogSourceShape>,
    serviceLogSources: boolean,
    serviceLogs = true,
  ) => {
    const svc: ServicePlan = makeServicePlanFixture({ ...postgres, logSources });
    const logPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { [svc.name]: svc },
      primaryService: plan.primaryService,
    });
    const caps: ProviderCapabilities = { ...capabilities, serviceLogSources, serviceLogs };
    const provider: RuntimeProviderShape = {
      id: "lando",
      displayName: "Lando Runtime Provider",
      version: "0.0.0",
      platform: "linux",
      capabilities: caps,
      isAvailable: Effect.succeed(true),
      setup: () => Effect.void,
      getStatus: Effect.succeed({ state: "running" as const }),
      getVersions: Effect.succeed({ provider: "0.0.0" }),
      buildArtifact: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "buildArtifact",
            message: "x",
            remediation: "Install or start the `lando` provider and confirm it can perform `buildArtifact`.",
          }),
        ),
      pullArtifact: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "pullArtifact",
            message: "x",
            remediation: "Install or start the `lando` provider and confirm it can perform `pullArtifact`.",
          }),
        ),
      findArtifact: () => Effect.succeed(undefined),
      removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
      listArtifacts: () => Effect.succeed([]),
      apply: () => Effect.succeed({ changed: false }),
      restart: () => Effect.void,
      waitForExit: () => Effect.succeed({ exitCode: 0 }),
      bringDown: () =>
        Effect.succeed({ kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } }),
      bringDownObserved: (observed) =>
        Effect.succeed({ service: observed.service, action: "absent" as const }),
      readContainerSecrets: () => Effect.succeed([]),
      exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      execStream: () => Stream.die("not used"),
      run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      runStream: () => Stream.die("not used"),
      logs: () => Stream.die("not used"),
      inspect: (target) =>
        Effect.succeed({
          app: logPlan.id,
          service: target.service,
          providerId,
          status: "running" as const,
          publications: { status: "present", bindings: [] },
        }),
      list: () => Effect.succeed([]),
      snapshotVolume: () => Effect.die("not used"),
      removeVolumeSnapshot: () => Effect.die("not used"),
      restoreVolume: () => Effect.die("not used"),
      locateVolume: () => Effect.die("not used"),
      volumeHolders: () => Effect.die("not used"),
      listVolumes: () => Effect.succeed([]),
      removeVolume: () => Effect.succeed({ outcome: "removed" as const }),
      copyToService: () => Effect.die("not used"),
      copyFromService: () => Stream.die("not used"),
      exportVolume: () => Stream.empty,
      importVolume: () => Effect.void,
      exportArtifact: () => Stream.die("not used"),
      importArtifact: () => Effect.die("not used"),
    };
    return Layer.mergeAll(
      Layer.succeed(
        LandofileService,
        LandofileService.of({
          discover: Effect.succeed(literalLandofile({ name: "test-info", services: {} }, logPlan.root)),
        }),
      ),
      Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(logPlan)) })),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([providerId]),
          select: () => Effect.succeed(provider),
        }),
      ),
      Layer.succeed(RouterService, RouterService.of(TestRouterService)),
      emptyConfigServiceLayer,
    );
  };

  const followSource = Schema.decodeUnknownSync(LogSource)({
    id: "slow-query",
    path: "/var/log/mysql/slow.log",
    stream: "stderr",
    strategy: "follow",
  });
  test.each([false, true])(
    "reports pathless console aliases using serviceLogs=%s, not file capability",
    async (serviceLogs) => {
      // Given a native alias and a provider with the opposite file capability.
      const source = Schema.decodeUnknownSync(LogSource)({
        id: "error",
        strategy: "console",
        stream: "stderr",
      });
      // When projecting info through the operation.
      const result = await Effect.runPromise(
        infoApp().pipe(Effect.provide(makeLogSourceLayer([source], !serviceLogs, serviceLogs))),
      );
      // Then JSON stays pathless and presentation names the actual pipe.
      const log = result.services[0]?.logSources?.[0];
      expect(log).toMatchObject({
        id: "error",
        strategy: "console",
        stream: "stderr",
        availability: serviceLogs ? "available" : "unavailable",
      });
      expect(log).not.toHaveProperty("path");
      expect(renderInfoAppResult(result)).toContain(
        `log-source\terror\tconsole/stderr\tconsole\t${serviceLogs ? "available" : "unavailable"}`,
      );
      expect(
        sectionRows(docSections(buildInfoSummary(result))[0])[0]?.fields?.find(
          (field) => field.label === "log sources",
        )?.value,
      ).toContain("error (console/stderr)");
    },
  );
  const redirectSource = Schema.decodeUnknownSync(LogSource)({
    id: "access",
    path: "/var/log/apache/access.log",
    stream: "stdout",
    strategy: "redirect",
  });

  test("reports a follow source as available when the provider advertises serviceLogSources", async () => {
    const result = await Effect.runPromise(
      infoApp().pipe(Effect.provide(makeLogSourceLayer([followSource], true))),
    );
    const svc = result.services.find((service) => service.service === "postgres");
    expect(svc?.logSources).toEqual([
      { id: "slow-query", path: "/var/log/mysql/slow.log", strategy: "follow", availability: "available" },
    ]);
    const rendered = renderInfoAppResult(result);
    expect(rendered).toContain("log-source\tslow-query\t/var/log/mysql/slow.log\tfollow\tavailable");
  });

  test("reports a follow source unavailable with a reason when the provider lacks serviceLogSources", async () => {
    const result = await Effect.runPromise(
      infoApp().pipe(Effect.provide(makeLogSourceLayer([followSource], false))),
    );
    const svc = result.services.find((service) => service.service === "postgres");
    expect(svc?.logSources?.[0]?.availability).toBe("unavailable");
    expect(svc?.logSources?.[0]?.reason).toContain("`lando logs`");
    const rendered = renderInfoAppResult(result);
    expect(rendered).toContain("`lando logs`");
    expect(
      sectionRows(docSections(buildInfoSummary(result))[0])[0]?.fields?.find(
        (field) => field.label === "log details",
      )?.value,
    ).toContain("`lando logs`");
  });

  test("reports a redirect source as redirected-to-console", async () => {
    const result = await Effect.runPromise(
      infoApp().pipe(Effect.provide(makeLogSourceLayer([redirectSource], true))),
    );
    const svc = result.services.find((service) => service.service === "postgres");
    expect(svc?.logSources?.[0]?.availability).toBe("redirected-to-console");
  });
});

import { currentTestPlan, literalLandofile } from "../_support/value-contracts.ts";
import { docSections, sectionRows } from "./ui-document-test-helpers.ts";
