import { expect, test } from "bun:test";
import { createHash as createNodeHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerHostConfigFragment } from "@lando/container-runtime/plan";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import { type AppPlan, GlobalConfig, LandofileShape, ServiceName } from "@lando/sdk/schema";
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
import { Cause, Effect, Exit, Layer, Option, Result, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BuildOrchestratorLayer from "../../src/services/build-orchestrator.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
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
  return planWithCapabilities(
    literalTestLandofile(input.landofile, input.appRoot),
    TestRuntimeProvider.capabilities,
  ).pipe(Effect.provide(planner));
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
        runtime: 4,
        services: { web: { type: "node:22", security: { ca: [input.authoredPath] } } },
      }),
    }),
  );

  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected planner failure");
  const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(failure).toBeInstanceOf(LandofileValidationError);
  expect(String(failure)).toContain("security.ca");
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
      network: {
        ca: { certs: [globalPath], injectIntoServices: true },
        proxy: {
          https: "http://proxy.example.test:8443",
          noProxy: ["localhost"],
          injectIntoServices: true,
        },
      },
    });
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "trust-app",
      runtime: 4,
      services: {
        web: {
          type: "node:22",
          security: { ca: ["./certs/project.pem", inlinePem, globalPem] },
        },
        edge: {
          type: "compose",
          image: "nginx:alpine",
          home: false,
          security: { ca: ["../escape.pem", "definitely not a pem\n"] },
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
    expect(web.environment.NO_PROXY).toBe("localhost");
    expect(edge.environment.LANDO_CA_BUNDLE).toBeUndefined();
    expect(edge.environment.LANDO_CA_DIR).toBeUndefined();
    expect(edge.environment.LANDO_CA_CERT).toBeUndefined();
    expect(edge.mounts.some((mount) => String(mount.target).includes("lando-"))).toBe(false);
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

test("creates a CA-injected service from the image's combined bundle, with no host bind over it", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-network-create-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");
  const bundleBind = (bind: unknown) => String(bind).includes(":/etc/lando/certs/ca-bundle.pem");
  const binds = (plan: AppPlan) => {
    const service = plan.services[ServiceName.make("web")];
    if (service === undefined) throw new Error("expected the web service");
    const binds = Result.getOrThrow(containerHostConfigFragment(plan, service)).Binds;
    return Array.isArray(binds) ? binds : [];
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
        runtime: 4,
        services: { web: { type: "node:22", security: { ca: ["./certs/project.pem"] } } },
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
    expect(built.services[ServiceName.make("web")]?.environment.SSL_CERT_FILE).toBe(
      "/etc/lando/certs/ca-bundle.pem",
    );
    expect(binds(built).filter(bundleBind)).toEqual([]);
    expect(binds(desired).filter(bundleBind)).toEqual([]);
  } finally {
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
        network: { ca: { certs: [globalPath], injectIntoServices: true } },
      }),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "trust-opt-out",
        runtime: 4,
        services: {
          web: {
            type: "node:22",
            security: { ca: ["./project.pem"], inheritNetworkCa: false },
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
          network: { ca: { certs: [missingPath], injectIntoServices: true } },
        }),
        landofile: Schema.decodeUnknownSync(LandofileShape)({
          name: "trust-missing-global",
          runtime: 4,
          services: { web: { type: "node:22" } },
        }),
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected planner failure");
    const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(failure).toBeInstanceOf(LandofileValidationError);
    expect(String(failure)).toContain(missingPath);
    expect(String(failure)).toContain("LANDO_NETWORK_CA_CERTS");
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
