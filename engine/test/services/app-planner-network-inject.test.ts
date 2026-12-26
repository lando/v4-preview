import { expect, test } from "bun:test";
import { createHash as createNodeHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { libpodLifecycleDialect } from "@lando/container-runtime/dialect";
import { describeServiceCreate } from "@lando/container-runtime/service-create-description";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type AppPlan,
  GlobalConfig,
  LandofileShape,
  PortablePath,
  type ProviderCapabilities,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  type ArtifactBuildRequest,
  BuildOrchestrator,
  ConfigService,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
  planWithCapabilities,
  testCaPem,
} from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { localCaCertificatePath } from "../../src/lifecycle/service-certificate-paths.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BuildOrchestratorLayer from "../../src/services/build-orchestrator.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { ContainerSharedAddresses } from "../../src/services/service-proxy.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";

const PEM_INDEX = { global: 1, project: 0, inline: 2, outside: 3 } as const;
const PEM = (name: keyof typeof PEM_INDEX): string => testCaPem(PEM_INDEX[name]);

const digest = (pem: string): string => createNodeHash("sha256").update(pem, "utf-8").digest("hex");

const configLayer = (config: GlobalConfig) =>
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      load: Effect.succeed(config),
      get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
    }),
  );

const planEffect = (input: {
  readonly appRoot: string;
  readonly cacheRoot: string;
  readonly config: GlobalConfig;
  readonly landofile: LandofileShape;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly capabilities?: Partial<ProviderCapabilities>;
  /** This machine's addresses that containers share. */
  readonly sharedAddresses?: readonly string[];
}) => {
  const dependencies = Layer.mergeAll(
    PluginRegistryLayer.layer,
    BunFileSystem.layer,
    configLayer(input.config),
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        platform: "linux",
        home: input.appRoot,
        env: {},
        userCacheRoot: input.cacheRoot,
      }),
    ),
  );
  const planner = AppPlannerLayer.layer.pipe(Layer.provide(dependencies));
  return planWithCapabilities(literalTestLandofile(input.landofile, input.appRoot, undefined, input.env), {
    ...TestRuntimeProvider.capabilities,
    ...input.capabilities,
  }).pipe(
    Effect.provide(planner),
    Effect.provideService(ContainerSharedAddresses, Effect.succeed(input.sharedAddresses ?? [])),
  );
};

const plan = (input: Parameters<typeof planEffect>[0]) => Effect.runPromise(planEffect(input));

const serviceFeatureBuildSteps = (extensions: Readonly<Record<string, unknown>>) => {
  const extension = extensions["@lando/core/service-features"];
  if (typeof extension !== "object" || extension === null || !("buildSteps" in extension)) return [];
  const buildSteps = extension.buildSteps;
  return Array.isArray(buildSteps) ? buildSteps : [];
};

const expectProjectCaRejection = async (input: {
  readonly appRoot: string;
  readonly cacheRoot: string;
  readonly authoredPath: string;
  readonly remediation: string;
}) => {
  const exit = await Effect.runPromiseExit(
    planEffect({
      appRoot: input.appRoot,
      cacheRoot: input.cacheRoot,
      config: Schema.decodeUnknownSync(GlobalConfig)({}),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "trust-invalid",
        services: { web: { type: "node:22", tls: { ca: { certs: [input.authoredPath] } } } },
      }),
    }),
  );

  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected planner failure");
  const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(failure).toBeInstanceOf(LandofileValidationError);
  expect(String(failure)).toContain("tls.ca.certs");
  expect(String(failure)).toContain(input.remediation);
};

test("injects global, project, and inline CAs into lando-base services", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-inject-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");
  const globalPath = join(root, "global.pem");
  const projectPath = join(appRoot, "certs", "project.pem");
  const globalPem = PEM("global");
  const projectPem = PEM("project");
  const inlinePem = PEM("inline");
  const certificates = [
    { pem: globalPem, source: globalPath },
    { pem: projectPem, source: projectPath },
    { pem: inlinePem, source: expect.stringContaining(cacheRoot) },
  ].sort((left, right) => digest(left.pem).localeCompare(digest(right.pem)));

  try {
    await mkdir(join(appRoot, "certs"), { recursive: true });
    await writeFile(globalPath, globalPem, "utf-8");
    await writeFile(projectPath, projectPem, "utf-8");
    const config = Schema.decodeUnknownSync(GlobalConfig)({
      tls: { ca: { certs: [globalPath] } },
      serviceDefaults: { outboundProxy: { inherit: true } },
      outboundProxy: {
        https: "http://proxy.example.test:8443",
        noProxy: ["localhost"],
      },
    });
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "trust-app",
      services: {
        web: {
          type: "node:22",
          tls: { ca: { certs: ["./certs/project.pem", inlinePem, globalPem] } },
        },
        edge: {
          type: "compose",
          image: "nginx:alpine",
          home: false,
        },
      },
    });

    const result = await plan({ appRoot, cacheRoot, config, landofile });
    const web = result.services[ServiceName.make("web")];
    const edge = result.services[ServiceName.make("edge")];
    expect(web).toBeDefined();
    expect(edge).toBeDefined();
    if (web === undefined || edge === undefined) throw new Error("expected planned services");

    const caMounts = web.mounts
      .filter((mount) => mount.type === "bind")
      .filter((mount) => String(mount.target).startsWith("/usr/local/share/ca-certificates/lando-"));
    expect(caMounts.map((mount) => mount.source)).toEqual(
      certificates.map((certificate) => certificate.source),
    );
    expect(web.environment.HTTPS_PROXY).toBe("http://proxy.example.test:8443");
    // Node reads its extra CAs only when it starts, before the local root joins the injected bundle.
    expect(web.environment.NODE_EXTRA_CA_CERTS).toBe("/etc/lando/certs/lando-node-extra-ca.pem");
    expect(web.mounts).toContainEqual(
      expect.objectContaining({
        type: "bind",
        origin: "derived",
        target: "/etc/lando/certs/lando-node-extra-ca.pem",
        readOnly: true,
      }),
    );
    expect(web.environment.LANDO_LOCAL_CA_CERT).toBe(LOCAL_CA);
    expect(edge.environment.LANDO_CA_BUNDLE).toBeUndefined();
    expect(edge.environment.LANDO_CA_DIR).toBeUndefined();
    expect(edge.environment.LANDO_CA_CERT).toBeUndefined();
    expect(
      edge.mounts.some((mount) => String(mount.target).startsWith("/usr/local/share/ca-certificates/")),
    ).toBe(false);
    expect(edge.mounts.some((mount) => String(mount.target) === "/etc/lando/certs/ca-bundle.pem")).toBe(
      false,
    );
    expect(
      serviceFeatureBuildSteps(edge.extensions).some((step) => step.id === "lando.security:trust-store"),
    ).toBe(false);

    expect(serviceFeatureBuildSteps(web.extensions)).toContainEqual({
      id: "lando.security:trust-store",
      phase: "build",
      user: "root",
      command: expect.any(String),
      laterStepEnvironment: expect.objectContaining({
        NODE_EXTRA_CA_CERTS: "/etc/lando/certs/ca-bundle.pem",
      }),
      buildKeyInputs: { caDigests: [digest(globalPem), digest(projectPem), digest(inlinePem)].sort() },
      caFiles: expect.arrayContaining([
        expect.objectContaining({
          path: globalPath,
          digest: digest(globalPem),
          archiveName: `lando-${digest(globalPem)}.crt`,
        }),
        expect.objectContaining({
          path: projectPath,
          digest: digest(projectPem),
          archiveName: `lando-${digest(projectPem)}.crt`,
        }),
        expect.objectContaining({
          digest: digest(inlinePem),
          archiveName: `lando-${digest(inlinePem)}.crt`,
        }),
      ]),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Plans `landofile` in a fresh app root, writing `files` into it first. */
const planApp = async (input: {
  readonly config?: unknown;
  readonly landofile: unknown;
  readonly env?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
  readonly capabilities?: Partial<ProviderCapabilities>;
  readonly sharedAddresses?: readonly string[];
}): Promise<AppPlan> => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-app-"));
  try {
    const appRoot = join(root, "app");
    await mkdir(appRoot, { recursive: true });
    for (const [name, content] of Object.entries(input.files ?? {})) {
      await writeFile(join(appRoot, name), content, "utf-8");
    }
    return await plan({
      appRoot,
      cacheRoot: join(root, "cache"),
      config: Schema.decodeUnknownSync(GlobalConfig)(input.config ?? {}),
      landofile: Schema.decodeUnknownSync(LandofileShape)(input.landofile),
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.sharedAddresses === undefined ? {} : { sharedAddresses: input.sharedAddresses }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const INHERITED_PROXY = {
  outboundProxy: { https: "http://proxy.example.test:8443", noProxy: ["Corp.example.test", "localhost"] },
  serviceDefaults: { outboundProxy: { inherit: true } },
};

test("keeps every name the app's containers use off the proxy", async () => {
  const planned = await planApp({
    config: INHERITED_PROXY,
    landofile: {
      name: "sibling-app",
      services: {
        web: {
          type: "php:8.4",
          composer: { version: "2" },
          hostnames: ["alias.example.test"],
          extra_hosts: { "printer.example.test": "192.0.2.7" },
        },
        cache: { type: "redis:7" },
      },
    },
  });

  const web = planned.services[ServiceName.make("web")]?.environment;
  const entries = String(web?.NO_PROXY).split(",");
  expect(web?.no_proxy).toBe(web?.NO_PROXY);
  expect(entries).toEqual([...new Set(entries)].sort());
  for (const service of Object.values(planned.services)) {
    expect(entries).toContain(String(service.name));
    expect(entries).toContain(`${service.name}.sibling-app.internal`);
  }
  expect(entries).toEqual(
    expect.arrayContaining([
      ".internal",
      // The router answers every default-domain hostname, this app's and other apps'.
      ".lndo.site",
      "127.0.0.1",
      "::1",
      "alias.example.test",
      "corp.example.test",
      "localhost",
      "printer.example.test",
    ]),
  );
});

test("gives curl's match-everything NO_PROXY entry the whole value", async () => {
  const planned = await planApp({
    config: {
      ...INHERITED_PROXY,
      outboundProxy: { ...INHERITED_PROXY.outboundProxy, noProxy: ["corp.example.test", "*"] },
    },
    landofile: { name: "star-app", services: { web: { type: "node:22" } } },
  });

  expect(planned.services[ServiceName.make("web")]?.environment.NO_PROXY).toBe("*");
});

test("keeps proxy variables the author sets in an env file", async () => {
  const planned = await planApp({
    config: INHERITED_PROXY,
    files: { "proxy.env": "https_proxy=http://mine.example.test:1\nNO_PROXY=mine.example.test\n" },
    landofile: {
      name: "env-file-app",
      services: { web: { type: "node:22", env_file: ["proxy.env"] } },
    },
  });

  const environment = planned.services[ServiceName.make("web")]?.environment;
  expect(environment).toMatchObject({
    https_proxy: "http://mine.example.test:1",
    NO_PROXY: "mine.example.test",
  });
  expect(environment).not.toHaveProperty("HTTPS_PROXY");
  expect(environment).not.toHaveProperty("no_proxy");
});

const ROOTLESS_PODMAN = { projectUserMapping: "userns-keep-id" } as const;

test.each([
  ["http://127.0.0.1:3128", "http://host.lando.internal:3128"],
  ["http://user:p%40ss@localhost:80", "http://user:p%40ss@host.lando.internal:80"],
  ["https://[::1]:3128/", "https://host.lando.internal:3128/"],
  ["127.0.0.1:3128", "host.lando.internal:3128"],
  ["http://user:pw@198.51.100.7:3128", "http://user:pw@host.lando.internal:3128"],
  // Containers reach the addresses they do not share directly.
  ["http://198.51.100.8:3128", "http://198.51.100.8:3128"],
  ["http://proxy.example.test:8080", "http://proxy.example.test:8080"],
])("a service on rootless Podman gets the proxy %s as %s", async (configured, received) => {
  const planned = await planApp({
    config: { ...INHERITED_PROXY, outboundProxy: { http: configured, https: configured } },
    capabilities: ROOTLESS_PODMAN,
    sharedAddresses: ["198.51.100.7"],
    landofile: { name: "local-proxy", services: { web: { type: "node:22" } } },
  });

  const web = planned.services[ServiceName.make("web")];
  expect(web?.environment).toMatchObject({
    HTTP_PROXY: received,
    http_proxy: received,
    HTTPS_PROXY: received,
    https_proxy: received,
  });
  expect(web?.hostAliases.map(({ hostname }) => String(hostname))).toContain("host.lando.internal");
});

test("a service keeps this machine's address where containers do not share it, and any address without a host alias", async () => {
  const environment = async (https: string, capabilities: Partial<ProviderCapabilities>) => {
    const planned = await planApp({
      config: { ...INHERITED_PROXY, outboundProxy: { https } },
      capabilities,
      sharedAddresses: ["198.51.100.7"],
      landofile: { name: "unshared-proxy", services: { web: { type: "node:22" } } },
    });
    return planned.services[ServiceName.make("web")]?.environment.HTTPS_PROXY;
  };
  const own = "http://198.51.100.7:3128";
  const loopback = "http://127.0.0.1:3128";

  expect(await environment(own, { projectUserMapping: "unsupported" })).toBe(own);
  expect(await environment(own, { ...ROOTLESS_PODMAN, hostReachability: "none" })).toBe(own);
  expect(await environment(loopback, { hostReachability: "none" })).toBe(loopback);
});

test("the job that installs a service's dependencies can reach a proxy on this machine too", async () => {
  const planned = await planApp({
    config: { ...INHERITED_PROXY, outboundProxy: { https: "http://127.0.0.1:3128" } },
    capabilities: ROOTLESS_PODMAN,
    landofile: { name: "local-proxy-job", services: { web: { type: "python:3.12" } } },
  });

  const job = planned.services[ServiceName.make("python-env")];
  expect(job?.environment).toMatchObject({ HTTPS_PROXY: "http://host.lando.internal:3128" });
  expect(job?.hostAliases.map(({ hostname }) => String(hostname))).toContain("host.lando.internal");
});

test("a loopback proxy the author sets on a service stays as written", async () => {
  const loopback = "http://127.0.0.1:3128";
  const planned = await planApp({
    config: { ...INHERITED_PROXY, outboundProxy: { http: loopback, https: loopback } },
    landofile: {
      name: "authored-local-proxy",
      services: { web: { type: "node:22", environment: { HTTPS_PROXY: loopback } } },
    },
  });

  const web = planned.services[ServiceName.make("web")]?.environment;
  expect(web).toMatchObject({ HTTPS_PROXY: loopback, HTTP_PROXY: "http://host.lando.internal:3128" });
  expect(web).not.toHaveProperty("https_proxy");
});

test("installs injected CAs before any image build step that could download", async () => {
  const planned = await planApp({
    landofile: {
      name: "order-app",
      services: {
        web: {
          type: "php:8.4",
          dbClient: "postgres:16",
          composer: { version: "2" },
          tls: { ca: { certs: [PEM("inline")] } },
        },
      },
    },
  });

  const steps = serviceFeatureBuildSteps(planned.services[ServiceName.make("web")]?.extensions ?? {}).filter(
    (step) => step.phase === "build",
  );
  expect(steps.length).toBeGreaterThan(2);
  expect(steps[0]?.id).toBe("lando.security:trust-store");
});

test("a compose service takes CAs and the proxy only through its own keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-compose-trust-"));
  const appRoot = join(root, "app");
  const globalPath = join(root, "global.pem");
  const inherit = { tls: { ca: { inherit: true } }, outboundProxy: { inherit: true } };
  const planEdge = async (keys: object, everythingOn = true) => {
    const planned = await plan({
      appRoot,
      cacheRoot: join(root, "cache"),
      config: Schema.decodeUnknownSync(GlobalConfig)(
        everythingOn
          ? {
              tls: { ca: { certs: [globalPath] } },
              outboundProxy: { https: "http://proxy.example.test:8443" },
              serviceDefaults: inherit,
            }
          : {},
      ),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "compose-trust",
        ...(everythingOn ? { serviceDefaults: inherit } : {}),
        services: {
          edge: {
            type: "compose",
            image: "alpine:3.20",
            build: { artifact: [{ run: "apk add curl", user: "root" }] },
            routes: ["edge.lndo.site"],
            endpoints: ["http:8080"],
            ...keys,
          },
        },
      }),
    });
    const edge = planned.services[ServiceName.make("edge")];
    if (edge === undefined) throw new Error("expected the edge service");
    return edge;
  };
  const received = (service: ServicePlan) => {
    const steps = serviceFeatureBuildSteps(service.extensions);
    return {
      cas: steps.flatMap((step) => step.caFiles ?? []).map((ca) => ca.digest),
      nodeExtraCaCerts: service.environment.NODE_EXTRA_CA_CERTS,
      proxy: service.environment.HTTPS_PROXY,
      trustsLocalRoot: steps.some((step) => step.id === "lando.security:local-ca-trust"),
      lastStep: steps.at(-1)?.command,
    };
  };
  const none = {
    cas: [],
    nodeExtraCaCerts: undefined,
    proxy: undefined,
    trustsLocalRoot: false,
    lastStep: ["sh", "-c", "apk add curl"],
  };
  const bundle = "/etc/lando/certs/ca-bundle.pem";
  const proxy = "http://proxy.example.test:8443";
  const inline = PEM("inline");

  try {
    await mkdir(appRoot, { recursive: true });
    await writeFile(globalPath, PEM("global"), "utf-8");

    const { metadata: _on, ...unasked } = await planEdge({});
    const { metadata: _off, ...unconfigured } = await planEdge({}, false);
    expect(unasked).toEqual(unconfigured);

    const cases: ReadonlyArray<readonly [object, ReturnType<typeof received>]> = [
      [{}, none],
      [{ tls: { ca: { inherit: false } }, outboundProxy: { inherit: false } }, none],
      [
        { tls: { ca: { inherit: true } } },
        { ...none, cas: [digest(PEM("global"))], nodeExtraCaCerts: bundle },
      ],
      [{ tls: { ca: { certs: [inline] } } }, { ...none, cas: [digest(inline)], nodeExtraCaCerts: bundle }],
      [
        { tls: { ca: { certs: [inline], inherit: true } } },
        { ...none, cas: [digest(PEM("global")), digest(inline)], nodeExtraCaCerts: bundle },
      ],
      [{ outboundProxy: { inherit: true } }, { ...none, proxy }],
    ];
    for (const [keys, expected] of cases) expect(received(await planEdge(keys))).toEqual(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("creates a CA-injected service from the image's combined bundle, with no host bind over it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-create-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");
  const bundleMounts = (plan: AppPlan) => {
    const service = plan.services[ServiceName.make("web")];
    if (service === undefined) throw new Error("expected the web service");
    expect(describeServiceCreate(plan, service, libpodLifecycleDialect).status).toBe("described");
    return service.mounts.filter((mount) => mount.target === "/etc/lando/certs/ca-bundle.pem");
  };

  try {
    await mkdir(join(appRoot, "certs"), { recursive: true });
    await writeFile(join(appRoot, "certs", "project.pem"), PEM("project"), "utf-8");
    // Given a lando service with a project CA, planned by the real planner.
    const desired = await plan({
      appRoot,
      cacheRoot,
      config: Schema.decodeUnknownSync(GlobalConfig)({}),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "trust-create",
        services: { web: { type: "node:22", tls: { ca: { certs: ["./certs/project.pem"] } } } },
      }),
    });
    const builds: ArtifactBuildRequest[] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      buildArtifact: (request) =>
        Effect.sync(() => {
          builds.push(request);
          return { providerId: desired.provider, ref: "lando-built-web" };
        }),
    };
    const dependencies = Layer.mergeAll(
      LandoEventService.layer,
      Layer.succeed(
        PathsService,
        makeLandoPaths({ platform: "linux", home: appRoot, env: {}, userCacheRoot: cacheRoot }),
      ),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([desired.provider]),
          select: () => Effect.succeed(provider),
        }),
      ),
      Layer.succeed(StateStore, makeTestStateStore().service),
    );

    // When the artifact build runs, as every start does before it creates containers.
    const built = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(desired)).pipe(
        Effect.provide(BuildOrchestratorLayer.layer.pipe(Layer.provide(dependencies))),
      ),
    );

    // Then the image build writes the combined bundle, and neither the desired create request that
    // `lando info --create-config` shows nor the one apply sends binds a host file over it.
    expect(
      builds.flatMap(({ plan }) =>
        serviceFeatureBuildSteps(plan.services[ServiceName.make("web")]?.extensions ?? {}).map(
          (step) => step.id,
        ),
      ),
    ).toContain("lando.security:trust-store");
    expect(built.plan.services[ServiceName.make("web")]?.environment.SSL_CERT_FILE).toBe(
      "/etc/lando/certs/ca-bundle.pem",
    );
    expect(bundleMounts(built.plan)).toEqual([]);
    expect(bundleMounts(desired)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("an inline CA is readable by every container user", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-inline-ca-mode-"));
  const appRoot = join(root, "app");
  const inlineCaMode = async () => {
    const result = await plan({
      appRoot,
      cacheRoot: join(root, "cache"),
      config: Schema.decodeUnknownSync(GlobalConfig)({}),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "trust-inline",
        services: { web: { type: "node:22", tls: { ca: { certs: [PEM("inline")] } } } },
      }),
    });
    const source = result.services[ServiceName.make("web")]?.mounts
      .flatMap((mount) => (mount.type === "bind" ? [mount.source] : []))
      .find((path) => path.startsWith(join(root, "cache")));
    if (source === undefined) throw new Error("expected an inline CA mount");
    return { source, mode: (await stat(source)).mode & 0o777 };
  };
  const umask = process.umask(0o077);
  try {
    await mkdir(appRoot);
    const created = await inlineCaMode();
    expect(created.mode).toBe(0o644);
    await chmod(created.source, 0o600);
    expect((await inlineCaMode()).mode).toBe(0o644);
  } finally {
    process.umask(umask);
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps project CAs when global CA inheritance is disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-opt-out-"));
  const appRoot = join(root, "app");
  const globalPath = join(root, "global.pem");
  const projectPath = join(appRoot, "project.pem");

  try {
    await mkdir(appRoot, { recursive: true });
    await writeFile(globalPath, PEM("global"), "utf-8");
    await writeFile(projectPath, PEM("project"), "utf-8");
    const result = await plan({
      appRoot,
      cacheRoot: join(root, "cache"),
      config: Schema.decodeUnknownSync(GlobalConfig)({
        tls: { ca: { certs: [globalPath] } },
      }),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "trust-opt-out",
        services: {
          web: {
            type: "node:22",
            tls: { ca: { certs: ["./project.pem"], inherit: false } },
          },
        },
      }),
    });

    const web = result.services[ServiceName.make("web")];
    expect(web?.mounts.some((mount) => mount.type === "bind" && mount.source === globalPath)).toBe(false);
    expect(web?.mounts.some((mount) => mount.type === "bind" && mount.source === projectPath)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a malformed LANDO_TLS_CA_CERTS is reported at the variable, not at a Landofile key", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-ca-env-"));
  try {
    const exit = await Effect.runPromiseExit(
      planEffect({
        appRoot: root,
        cacheRoot: join(root, "cache"),
        config: Schema.decodeUnknownSync(GlobalConfig)({}),
        landofile: Schema.decodeUnknownSync(LandofileShape)({
          name: "ca-env",
          services: { web: { type: "lando", image: "node:22-alpine" } },
        }),
        env: { LANDO_TLS_CA_CERTS: "/corp.pem" },
      }),
    );
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
      _tag: "LandofileValidationError",
      remediation: expect.stringContaining("LANDO_TLS_CA_CERTS"),
      issues: [{ path: ["tls", "ca", "certs"], source: { layer: "env", variable: "LANDO_TLS_CA_CERTS" } }],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails planning when a configured global CA is unreadable", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-missing-global-"));
  const appRoot = join(root, "app");
  const missingPath = join(root, "missing.pem");

  try {
    await mkdir(appRoot, { recursive: true });
    const exit = await Effect.runPromiseExit(
      planEffect({
        appRoot,
        cacheRoot: join(root, "cache"),
        config: Schema.decodeUnknownSync(GlobalConfig)({
          tls: { ca: { certs: [missingPath] } },
        }),
        landofile: Schema.decodeUnknownSync(LandofileShape)({
          name: "trust-missing-global",
          services: { web: { type: "node:22" } },
        }),
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected planner failure");
    const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(failure).toBeInstanceOf(LandofileValidationError);
    expect(String(failure)).toContain(missingPath);
    expect(String(failure)).toContain("LANDO_TLS_CA_CERTS");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["outside app root", "../outside.pem", PEM("outside"), "stay inside the app root", false],
  ["invalid PEM", "./invalid.pem", "not a certificate\n", "valid PEM certificate", false],
  ["invalid inline PEM", "not a certificate\n", undefined, "valid PEM certificate", false],
  ["symlink escape", "./link.pem", PEM("outside"), "stay inside the app root", true],
])("rejects %s project CA input", async (_label, authoredPath, content, remediation, symlinkEscape) => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-invalid-"));
  const appRoot = join(root, "app");

  try {
    await mkdir(appRoot, { recursive: true });
    if (content !== undefined) {
      const source =
        authoredPath.startsWith("../") || symlinkEscape ? join(root, "outside.pem") : authoredPath;
      const absoluteSource = source.startsWith(root) ? source : join(appRoot, source);
      await writeFile(absoluteSource, content, "utf-8");
      if (symlinkEscape) await symlink(absoluteSource, join(appRoot, authoredPath));
    }
    await expectProjectCaRejection({
      appRoot,
      cacheRoot: join(root, "cache"),
      authoredPath,
      remediation,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const LOCAL_CA = "/etc/lando/certs/lando-local-ca.pem";

const withTrustApp = async (
  landofile: Record<string, unknown>,
  body: (result: Awaited<ReturnType<typeof plan>>, certsDir: string) => void,
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-local-ca-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");
  try {
    await mkdir(appRoot, { recursive: true });
    const result = await plan({
      appRoot,
      cacheRoot,
      config: Schema.decodeUnknownSync(GlobalConfig)({}),
      landofile: Schema.decodeUnknownSync(LandofileShape)({ name: "local-ca", ...landofile }),
    });
    body(
      result,
      makeLandoPaths({ platform: "linux", home: appRoot, env: {}, userCacheRoot: cacheRoot }).certsDir,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const localCaMounts = (service: ServicePlan | undefined) =>
  (service?.mounts ?? []).filter((mount) => String(mount.target) === LOCAL_CA);

const localCaStepIds = (result: Awaited<ReturnType<typeof plan>>, name: string) =>
  serviceFeatureBuildSteps(result.services[ServiceName.make(name)]?.extensions ?? {})
    .map((step) => (typeof step === "object" && step !== null && "id" in step ? step.id : undefined))
    .filter((id) => id === "lando.security:local-ca-trust");

test("every service of an app with an HTTPS route trusts the local root", async () => {
  await withTrustApp(
    {
      services: {
        web: { type: "node:22" },
        edge: { type: "compose", image: "nginx:alpine", home: false },
      },
    },
    (result, certsDir) => {
      expect(result.routes.map((route) => route.scheme)).toEqual(["https"]);
      const source = localCaCertificatePath(certsDir, routeOwnerFromPlan(result).ownerKey);
      for (const name of ["web", "edge"]) {
        const service = result.services[ServiceName.make(name)];
        expect(localCaMounts(service)).toEqual([
          {
            type: "bind",
            origin: "derived",
            source,
            target: PortablePath.make(LOCAL_CA),
            readOnly: true,
            createHostPath: false,
            realization: "passthrough",
          },
        ]);
        expect(service?.environment.LANDO_LOCAL_CA_CERT).toBe(LOCAL_CA);
      }
      // A compose image may set its own NODE_EXTRA_CA_CERTS, which a planned value would replace.
      expect(result.services[ServiceName.make("web")]?.environment.NODE_EXTRA_CA_CERTS).toBe(LOCAL_CA);
      expect(result.services[ServiceName.make("edge")]?.environment.NODE_EXTRA_CA_CERTS).toBeUndefined();
      // Only a lando-base service runs commands Lando adds; a compose service gets the file and its variable.
      expect(localCaStepIds(result, "web")).toEqual(["lando.security:local-ca-trust"]);
      expect(localCaStepIds(result, "edge")).toEqual([]);
    },
  );
});

test("a service's own NODE_EXTRA_CA_CERTS and mount at the root's path stay as authored", async () => {
  await withTrustApp(
    {
      services: {
        web: {
          type: "node:22",
          environment: { NODE_EXTRA_CA_CERTS: "/srv/extra.pem" },
          mounts: [{ type: "bind", source: "./my-root.pem", target: LOCAL_CA }],
        },
      },
    },
    (result) => {
      const web = result.services[ServiceName.make("web")];
      expect(web?.environment.NODE_EXTRA_CA_CERTS).toBe("/srv/extra.pem");
      expect(web?.environment.LANDO_LOCAL_CA_CERT).toBe(LOCAL_CA);
      expect(localCaMounts(web)).toEqual([expect.objectContaining({ origin: "authored" })]);
    },
  );
});

test("a lando service cannot set LANDO_LOCAL_CA_CERT, which names the mounted root", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-local-ca-reserved-"));
  const appRoot = join(root, "app");
  try {
    await mkdir(appRoot, { recursive: true });
    const exit = await Effect.runPromiseExit(
      planEffect({
        appRoot,
        cacheRoot: join(root, "cache"),
        config: Schema.decodeUnknownSync(GlobalConfig)({}),
        landofile: Schema.decodeUnknownSync(LandofileShape)({
          name: "local-ca",
          services: { web: { type: "node:22", environment: { LANDO_LOCAL_CA_CERT: "/srv/mine.pem" } } },
        }),
      }),
    );
    expect(String(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "planned")).toMatch(
      /reserved LANDO_\* keys: LANDO_LOCAL_CA_CERT/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["the router is disabled", { router: { enabled: false } }, {}],
  ["every route is plain HTTP", {}, { routes: [{ hostname: "plain.lndo.site", scheme: "http" }] }],
])("services do not get the local root when %s", async (_label, app, web) => {
  await withTrustApp({ ...app, services: { web: { type: "node:22", ...web } } }, (result) => {
    const service = result.services[ServiceName.make("web")];
    expect(localCaMounts(service)).toEqual([]);
    expect(service?.environment.LANDO_LOCAL_CA_CERT).toBeUndefined();
    expect(service?.environment.NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect(localCaStepIds(result, "web")).toEqual([]);
  });
});

test("NO_PROXY covers the default domain and the app's routes outside it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-no-proxy-"));
  const appRoot = join(root, "app");
  try {
    await mkdir(appRoot, { recursive: true });
    const result = await plan({
      appRoot,
      cacheRoot: join(root, "cache"),
      config: Schema.decodeUnknownSync(GlobalConfig)({
        router: { defaultDomain: "dev.example.test" },
        outboundProxy: { https: "http://proxy.example.test:8443" },
        serviceDefaults: { outboundProxy: { inherit: true } },
      }),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "no-proxy",
        services: {
          web: { type: "node:22", routes: ["shop.example.com", "web.dev.example.test", "*.api.example.com"] },
        },
      }),
    });
    expect(String(result.services[ServiceName.make("web")]?.environment.NO_PROXY).split(",")).toEqual(
      expect.arrayContaining([".dev.example.test", "shop.example.com", ".api.example.com"]),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("proxy injection reads the invocation env, not ambient process.env", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-env-"));
  const previous = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://ambient.example.test:8080";
  try {
    await mkdir(join(root, "app"), { recursive: true });
    const config = Schema.decodeUnknownSync(GlobalConfig)({
      serviceDefaults: { outboundProxy: { inherit: true } },
    });
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "trust-env-app",
      services: { web: { type: "node:22" } },
    });
    const result = await plan({
      appRoot: join(root, "app"),
      cacheRoot: join(root, "cache"),
      config,
      landofile,
      env: { HTTPS_PROXY: "http://invocation.example.test:8443" },
    });
    const web = result.services[ServiceName.make("web")];
    expect(web?.environment.HTTPS_PROXY).toBe("http://invocation.example.test:8443");
  } finally {
    if (previous === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("the global app inherits the proxy default but not the user-app environment defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-global-inherit-"));
  try {
    const result = await plan({
      appRoot: root,
      cacheRoot: join(root, "cache"),
      config: Schema.decodeUnknownSync(GlobalConfig)({
        outboundProxy: { https: "http://proxy.example.test:8443" },
        serviceDefaults: { environment: { TEAM: "platform" }, outboundProxy: { inherit: true } },
      }),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "global",
        services: { web: { type: "node:22" } },
      }),
    });
    const environment = result.services[ServiceName.make("web")]?.environment;
    expect(environment?.HTTPS_PROXY).toBe("http://proxy.example.test:8443");
    expect(environment?.TEAM).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
