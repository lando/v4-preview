import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "@lando/container-runtime/command-supervision";
import { createConfigFingerprint } from "@lando/container-runtime/create-fingerprint";
import { libpodLifecycleDialect } from "@lando/container-runtime/dialect";
import { describeServiceCreate } from "@lando/container-runtime/service-create-description";
import { serviceCreateLabels } from "@lando/container-runtime/service-create-labels";
import {
  type AppPlanBase,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  ProviderId,
  ServiceName,
  clonedServiceParent,
} from "@lando/sdk/schema";
import { TestFileSyncEngine, TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { selectRebuildPlan } from "../../src/operations/service-selection.ts";
import { serviceFeatureBuildSteps, serviceFeatureExtension } from "../../src/planner/extensions.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { buildKeyForService } from "../../src/services/build-key.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { fileSyncEngineLayer } from "../file-sync-engine.ts";
import { planApp } from "../plan-app.ts";

const web = ServiceName.make("web");
const worker = ServiceName.make("worker");
const plan = (
  services: Record<string, unknown>,
  capabilities = TestRuntimeProvider.capabilities,
  primary?: string,
) =>
  compileTestLandofile(
    { name: "derived", ...(primary === undefined ? {} : { primary }), services },
    "/srv/derived",
  ).pipe(
    Effect.flatMap((landofile) =>
      planApp(
        { purpose: "create", landofile, providerCapabilities: capabilities },
        Layer.merge(Registry.layer, fileSyncEngineLayer({ ...TestFileSyncEngine, id: "mutagen" })),
      ),
    ),
  );

test("a derived service keeps the source build and storage but replaces the runtime process", async () => {
  const app = await Effect.runPromise(
    plan(
      {
        worker: { from: "web", command: "bin/jobs", restart: "unless-stopped" },
        web: {
          image: "alpine",
          entrypoint: ["site-server"],
          command: ["--serve"],
          healthcheck: "probe-server",
          storage: [{ store: "data", target: "/app/data" }],
          build: { artifact: "echo image", app: "echo runtime" },
          depends_on: ["db"],
        },
        db: { image: "alpine" },
      },
      {
        ...TestRuntimeProvider.capabilities,
        composeSpec: "native",
        composeKnobs: { supported: ["restart"] },
      },
      "worker",
    ),
  );
  const source = app.services[web];
  const derived = app.services[worker];
  if (source === undefined || derived === undefined) throw new Error("Missing plan service");
  expect(app.primaryService).toBe(worker);
  expect(derived).toMatchObject({
    entrypoint: ["sh", "-c", "bin/jobs"],
    environment: { LANDO_SERVICE_NAME: worker, LANDO_SERVICE_FROM: web },
    artifact: source.artifact,
    dependsOn: source.dependsOn,
    healthcheck: { kind: "none" },
    endpoints: [],
    routes: [],
    provenance: { derivedFrom: web },
    extensions: { compose: { restart: "unless-stopped" } },
  });
  expect(derived.command).toBeUndefined();
  expect(clonedServiceParent(derived)).toBeUndefined();
  expect(derived.mounts.filter(({ type }) => type === "volume")).toEqual(
    source.mounts.filter(({ type }) => type === "volume"),
  );
  expect(serviceFeatureBuildSteps(derived.extensions)).toEqual(
    serviceFeatureBuildSteps(source.extensions).filter(({ phase }) => phase !== "app"),
  );
});

test("a worker derived from PHP with a public webroot runs from the app mount", async () => {
  const app = await Effect.runPromise(
    plan({
      web: { type: "php:8.3", webroot: "public" },
      worker: { from: "web", command: ["php", "worker.php"] },
    }),
  );
  expect(String(app.services[worker]?.workingDirectory)).toBe("/app");
  expect(String(app.services[worker]?.documentRoot)).toBe("/app/public");
});

test("reuses finalized ownership, log-redirect and config build inputs without following source logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-derived-build-"));
  try {
    await writeFile(join(root, "server.conf"), "demo config\n");
    const document = {
      name: "derived",
      services: {
        web: {
          type: "nginx",
          command: ["nginx", "-g", "daemon off;"],
          projectUser: "nginx",
          home: { path: "/home/nginx" },
          appMount: { target: "/app", excludes: ["vendor"] },
          config: { server: "server.conf" },
        },
        worker: { from: "web", command: ["/app/jobs"] },
      },
    };
    const app = await Effect.runPromise(
      compileTestLandofile(document, root).pipe(
        Effect.flatMap((landofile) =>
          planApp(
            {
              purpose: "create",
              landofile,
              providerCapabilities: {
                ...TestRuntimeProvider.capabilities,
                artifactBuild: true,
                projectUserMapping: "userns-keep-id",
              },
            },
            Layer.merge(Registry.layer, FileSystem.layer),
          ),
        ),
      ),
    );
    const source = app.services[web];
    const derived = app.services[worker];
    if (source === undefined || derived === undefined) throw new Error("Missing plan service");
    const steps = serviceFeatureBuildSteps(source.extensions);
    expect(steps.map(({ id }) => id)).toContain("lando-log-redirect:access");
    expect(derived.logSources).toBeUndefined();
    expect(serviceFeatureBuildSteps(derived.extensions)).toEqual(
      steps.filter(({ phase }) => phase !== "app"),
    );
    expect(serviceFeatureExtension(derived.extensions)?.configSources).toEqual([
      expect.objectContaining({ key: "server", authored: "server.conf", digest: expect.any(String) }),
    ]);
    const volumes = derived.mounts.filter(({ type }) => type === "volume");
    expect(volumes).toEqual(source.mounts.filter(({ type }) => type === "volume"));
    expect(volumes.find(({ target }) => target === "/app/vendor")).toMatchObject({
      initialization: { owner: "user", user: "101:101", mode: 0o770 },
    });
    expect(volumes.map(({ target }) => target)).toEqual(
      expect.arrayContaining(["/home/nginx", "/app/vendor"]),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("both consumers use one dependency preparation while keeping separate accelerated sessions", async () => {
  const app = await Effect.runPromise(
    plan(
      {
        a_worker: { from: "web", command: ["python", "jobs.py"] },
        web: { type: "python:3.12" },
      },
      {
        ...TestRuntimeProvider.capabilities,
        artifactBuild: true,
        bindMountPerformance: "slow",
        fileSyncTargets: "prepared-volume",
      },
    ),
  );
  const derived = ServiceName.make("a_worker");
  const job = ServiceName.make("python-env");
  expect(app.services[job]?.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]).toMatchObject({
    consumers: expect.arrayContaining([web, derived]),
  });
  expect(clonedServiceParent(app.services[job] ?? {})).toBe(web);
  expect(app.services[derived]?.dependsOn.map(({ service }) => service)).toEqual([job]);
  expect(app.services[web]?.dependsOn.map(({ service }) => service)).toEqual([job]);
  expect(
    app.fileSync.map(({ session }) => [
      session.service,
      session.target._tag === "volume" ? session.target.name : undefined,
    ]),
  ).toEqual([
    [web, expect.stringContaining("web")],
    [derived, expect.stringContaining("a_worker")],
  ]);
  const selected = await Effect.runPromise(selectRebuildPlan(app, [derived]));
  expect(Object.keys(selected.services)).toEqual([job, derived]);
});

test("preserves argv boundaries after evaluating the command at its authored site", async () => {
  const app = await Effect.runPromise(
    plan({
      web: { image: "alpine", port: 8080 },
      worker: { from: "web", command: ["bin/jobs", "{{ service.port }}", "$QUEUE", ""] },
    }),
  );
  expect(app.services[worker]?.entrypoint).toEqual(["bin/jobs", "8080", "$QUEUE", ""]);
  expect(app.services[worker]?.plannedPort).toBeUndefined();
});

test("refuses a shell string on a shell-less source but plans an argv process", async () => {
  const web = { image: "gcr.io/distroless/static" };
  const error = await Effect.runPromise(
    Effect.flip(plan({ web, worker: { from: "web", command: "/jobs" } })),
  );
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [{ path: ["services", "worker", "command"], reason: "derived-service.unsupported-image" }],
  });
  const app = await Effect.runPromise(plan({ web, worker: { from: "web", command: ["/jobs"] } }));
  expect(app.services[worker]?.entrypoint).toEqual(["/jobs"]);
});

test.each([
  ["restart", {}, { restart: "always" }],
  ["stop_signal", { stop_signal: "SIGINT" }, { stop_signal: "SIGINT" }],
  ["stop_grace_period", { stop_grace_period: "30s" }, { stop_grace_period: 30 }],
] as const)("reports an unsupported worker %s at its author", async (key, sourceKnobs, workerKnobs) => {
  const result = await Effect.runPromise(
    Effect.flip(
      plan(
        {
          web: { image: "alpine", ...sourceKnobs },
          a_worker: { from: "web", command: "jobs", ...workerKnobs },
        },
        { ...TestRuntimeProvider.capabilities, composeSpec: "native", composeKnobs: { supported: [] } },
      ),
    ),
  );
  expect(result).toMatchObject({ _tag: "CapabilityError", service: "a_worker", key });
});

test("changing an unsupervised worker's grace period changes its create-config fingerprint", async () => {
  const planWorker = (stop_grace_period: string) =>
    plan(
      {
        web: { image: "alpine:3.22", init: false, command: ["sleep", "60"] },
        worker: { from: "web", command: ["sleep", "60"], stop_grace_period },
      },
      {
        ...TestRuntimeProvider.capabilities,
        composeSpec: "native",
        composeKnobs: { supported: ["stop_signal", "stop_grace_period"] },
      },
    );
  const fingerprintOf = (app: Parameters<typeof createConfigFingerprint>[0]) => {
    const service = app.services[worker];
    if (service === undefined) throw new TypeError("Missing planned worker");
    return Result.getOrThrow(createConfigFingerprint(app, service, {}));
  };
  const first = await Effect.runPromise(planWorker("30s"));
  const second = await Effect.runPromise(planWorker("45s"));
  expect(first.services[worker]?.extensions[COMMAND_SUPERVISION_EXTENSION_KEY]).toBeUndefined();
  expect(first.services[worker]?.extensions.compose).toMatchObject({ stop_grace_period: 30 });
  expect(fingerprintOf(first)).not.toBe(fingerprintOf(second));
});

test("selected rebuild closes over shared prerequisites but never adds the other service", async () => {
  const app = await Effect.runPromise(
    plan({
      web: { image: "alpine", depends_on: ["db"] },
      worker: { from: "web", command: ["bin/jobs"] },
      db: { image: "alpine" },
    }),
  );
  for (const selected of [worker, web]) {
    const result = await Effect.runPromise(selectRebuildPlan(app, [selected]));
    expect(Object.keys(result.services)).toEqual(["db", selected]);
  }
});

test("an empty prepare list leaves the worker independent", async () => {
  const app = await Effect.runPromise(
    plan({
      web: { image: "alpine", build: { prepare: [] } },
      worker: { from: "web", command: ["bin/jobs"] },
    }),
  );
  expect(app.services[worker]?.dependsOn).toEqual([]);
});

test("refuses a source with build.prepare without adding a source runtime dependency", async () => {
  const error = await Effect.runPromise(
    Effect.flip(
      plan({
        web: { image: "alpine", build: { prepare: "setup" } },
        worker: {
          from: "web",
          command: ["bin/jobs"],
        },
      }),
    ),
  );
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [{ path: ["services", "worker", "from"], reason: "derived-service.build-prepare" }],
  });
});

test("derived worker preserves each-writer cache and planned-user data-tree initialization for cold starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-derived-init-"));
  try {
    const nodeApp = await Effect.runPromise(
      compileTestLandofile(
        {
          name: "derived",
          services: {
            web: { type: "node:22" },
            worker: { from: "web", command: ["node", "worker.js"] },
          },
        },
        root,
      ).pipe(
        Effect.flatMap((landofile) =>
          planApp(
            {
              purpose: "create",
              landofile,
              providerCapabilities: {
                ...TestRuntimeProvider.capabilities,
                artifactBuild: true,
                projectUserMapping: "userns-keep-id",
              },
            },
            Layer.merge(Registry.layer, FileSystem.layer),
          ),
        ),
      ),
    );
    const nodeWorker = nodeApp.services[worker];
    expect(
      nodeWorker?.mounts.find(
        (mount) => mount.type === "volume" && mount.target === "/var/lib/lando/node-cache",
      ),
    ).toMatchObject({
      initialization: { owner: "each-writer" },
    });

    const solrApp = await Effect.runPromise(
      plan({
        web: { type: "solr:9", user: "10001" },
        worker: { from: "web", command: ["sleep", "infinity"] },
      }),
    );
    const solrWorker = solrApp.services[worker];
    expect(
      solrWorker?.mounts.find((mount) => mount.type === "volume" && mount.target === "/var/solr"),
    ).toMatchObject({
      initialization: { owner: "user", user: "10001", mode: 0o770 },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const keepIdCapabilities = {
  ...TestRuntimeProvider.capabilities,
  artifactBuild: true,
  projectUserMapping: "userns-keep-id" as const,
};

const createConfigOf = (app: AppPlanBase, service: NonNullable<AppPlanBase["services"][ServiceName]>) => {
  const described = describeServiceCreate(app, service, libpodLifecycleDialect);
  if (described.status !== "described")
    throw new Error(`Cannot describe ${service.name}: ${described.reason}`);
  return described;
};

test("a PHP-derived worker runs as the source's realized project user under keep-id", async () => {
  const app = await Effect.runPromise(
    plan(
      {
        web: { type: "php:8.3" },
        worker: { from: "web", command: ["sleep", "infinity"] },
      },
      keepIdCapabilities,
    ),
  );
  const source = app.services[web];
  const derived = app.services[worker];
  if (source === undefined || derived === undefined) throw new Error("Missing plan service");
  expect(source.projectUser).toEqual({ name: "www-data", uid: 33, gid: 33 });
  expect(derived.projectUser).toEqual(source.projectUser);
  expect(derived.user).toBeUndefined();
  expect(derived.processUser).toEqual({ source: "project-user", user: "www-data" });
  expect(createConfigOf(app, derived)).toMatchObject({ userSource: "plan", user: "www-data" });
  expect(source.processUser).toEqual({ source: "image" });
  expect(createConfigOf(app, source)).toMatchObject({ userSource: "image" });
  expect(derived.artifact).toEqual(source.artifact);
  expect(derived.home).toEqual(source.home);
  expect(derived.mounts.filter(({ type }) => type === "volume")).toEqual(
    source.mounts.filter(({ type }) => type === "volume"),
  );
  expect(serviceFeatureBuildSteps(derived.extensions)).toEqual(
    serviceFeatureBuildSteps(source.extensions).filter(({ phase }) => phase !== "app"),
  );
  const provider = {
    ...TestRuntimeProvider,
    id: ProviderId.make("test"),
    version: "1.0.0",
    platform: "linux" as const,
  };
  const sourceKey = await Effect.runPromise(buildKeyForService(provider, source));
  const workerAsSource = await Effect.runPromise(
    buildKeyForService(provider, { ...derived, name: source.name }),
  );
  expect(workerAsSource).toBe(sourceKey);
});

test.each([
  ["a named account", "nobody"],
  ["root", "root"],
])(
  "an explicit source user (%s) wins over the derived worker's project-user default",
  async (_label, user) => {
    const app = await Effect.runPromise(
      plan(
        {
          web: { type: "php:8.3", user },
          worker: { from: "web", command: ["sleep", "infinity"] },
        },
        keepIdCapabilities,
      ),
    );
    const source = app.services[web];
    const derived = app.services[worker];
    if (source === undefined || derived === undefined) throw new Error("Missing plan service");
    expect(source.user).toBe(user);
    expect(derived.user).toBe(user);
    expect(derived.projectUser).toEqual(source.projectUser);
    expect(derived.processUser).toEqual({ source: "user", user });
    expect(createConfigOf(app, derived)).toMatchObject({ userSource: "plan", user });
  },
);

test.each([
  [
    "opted out",
    {
      web: { type: "php:8.3", projectUser: false },
      worker: { from: "web", command: ["sleep", "infinity"] },
    },
    keepIdCapabilities,
  ],
  [
    "no catalog project user",
    {
      web: { type: "python:3.12" },
      worker: { from: "web", command: ["sleep", "infinity"] },
    },
    keepIdCapabilities,
  ],
  [
    "provider unsupported",
    {
      web: { type: "php:8.3" },
      worker: { from: "web", command: ["sleep", "infinity"] },
    },
    {
      ...TestRuntimeProvider.capabilities,
      artifactBuild: true,
      projectUserMapping: "unsupported" as const,
      bindOwnership: "unknown" as const,
    },
  ],
])(
  "keeps the container image user when the source realizes no project user (%s)",
  async (_label, services, capabilities) => {
    const app = await Effect.runPromise(plan(services, capabilities));
    const source = app.services[web];
    const derived = app.services[worker];
    if (source === undefined || derived === undefined) throw new Error("Missing plan service");
    expect(source.projectUser).toBeUndefined();
    expect(derived.projectUser).toBeUndefined();
    expect(derived.user).toBeUndefined();
    expect(derived.processUser).toEqual({ source: "image" });
    const config = createConfigOf(app, derived);
    expect(config.userSource).toBe("image");
    expect(config.user).toBeUndefined();
  },
);

const host = userInfo();
const hostIsUsable = host.uid !== 0 && host.gid !== 0;

test.skipIf(!hostIsUsable)(
  "a PHP-derived worker runs as the source's renumbered project account",
  async () => {
    const app = await Effect.runPromise(
      plan(
        {
          web: { type: "php:8.3" },
          worker: { from: "web", command: ["sleep", "infinity"] },
        },
        {
          ...TestRuntimeProvider.capabilities,
          artifactBuild: true,
          projectUserMapping: "image-renumber",
          bindOwnership: "host-ids",
        },
      ),
    );
    const source = app.services[web];
    const derived = app.services[worker];
    if (source === undefined || derived === undefined) throw new Error("Missing plan service");
    expect(source.projectUser).toEqual({
      name: "www-data",
      uid: Number(host.uid),
      gid: Number(host.gid),
    });
    expect(derived.projectUser).toEqual(source.projectUser);
    expect(derived.user).toBeUndefined();
    expect(derived.processUser).toEqual({ source: "project-user", user: "www-data" });
    expect(createConfigOf(app, derived)).toMatchObject({ userSource: "plan", user: "www-data" });
    expect(source.processUser).toEqual({ source: "image" });
    expect(createConfigOf(app, source)).toMatchObject({ userSource: "image" });
    expect(derived.artifact).toEqual(source.artifact);
    expect(derived.home).toEqual(source.home);
    expect(serviceFeatureBuildSteps(derived.extensions)).toEqual(
      serviceFeatureBuildSteps(source.extensions).filter(({ phase }) => phase !== "app"),
    );
  },
);

test("every container Lando derives from a service says which variables a secret supplies", async () => {
  const app = await Effect.runPromise(
    plan(
      {
        web: {
          type: "python:3.12",
          environment: { SALUTE: "${secret:DBPASS}" },
          build: { prepare: "true" },
          schedule: [{ name: "tick", every: "@hourly", run: "true" }],
        },
      },
      { ...TestRuntimeProvider.capabilities, artifactBuild: true },
    ),
  );
  const labeled = Object.values(app.services).map((service) => [
    service.name,
    serviceCreateLabels(app, service).planned["dev.lando.redacted-env"],
  ]);
  expect(Object.fromEntries(labeled)).toEqual({
    web: '["SALUTE"]',
    "web-schedule": '["SALUTE"]',
    "web-prepare": '["SALUTE"]',
    "python-env": '["SALUTE"]',
  });
});
