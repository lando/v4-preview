import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "@lando/container-runtime/command-supervision";
import { createConfigFingerprint } from "@lando/container-runtime/create-fingerprint";
import { DEPENDENCY_ENVIRONMENT_EXTENSION_KEY, ServiceName, clonedServiceParent } from "@lando/sdk/schema";
import { TestFileSyncEngine, TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { selectRebuildPlan } from "../../src/operations/service-selection.ts";
import { serviceFeatureBuildSteps, serviceFeatureExtension } from "../../src/planner/extensions.ts";
import * as Registry from "../../src/plugins/registry.ts";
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
    environment: { LANDO_SERVICE_NAME: worker },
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

test("reuses finalized ownership, log-redirect and config build inputs without following source logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-derived-build-"));
  try {
    await writeFile(join(root, "server.conf"), "demo config\n");
    const document = {
      name: "derived",
      services: {
        web: {
          type: "nginx",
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
