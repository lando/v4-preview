import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { environmentSettingsExtension } from "@lando/container-runtime/create-fingerprint";
import { SERVICE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { bringUp, previewBringUp } from "@lando/container-runtime/podman/bring-up";
import {
  fixtureContainerLabels,
  fixtureHelperOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { type Seed, seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import type { PreviewAppOptions } from "@lando/sdk/app";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  CertificateName,
  LANDO_DATA_ROOT_LABEL,
  PortablePath,
  type PreviewAppResult,
  type SecretFilePlan,
  SecretReference,
  ServiceName,
  type ServicePlan,
  type VolumeLocator,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  type ApplyOptions,
  PathsService,
  type RuntimeProviderShape,
  type SecretStoreShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TEST_CERTIFICATES,
  TestFileSyncEngine,
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
import { recordDatabaseMigration } from "@lando/state-store/database-migration";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect, Layer, Option, Result } from "effect";

import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { previewAppChanges } from "../../src/operations/preview-changes.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { appDataIdentityLocation } from "../../src/planner/data-identity-location.ts";
import { CertificateAuthorityResolver } from "../../src/plugins/certificate-authority-resolver.ts";
import { makeEnvSecretStore } from "../../src/services/secret-store.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { leafBind } from "../lifecycle/service-certificates-support.ts";
import {
  acceleratedPlan,
  target as recovered,
  recoveryHarness,
} from "./accelerated-start-recovery-support.ts";
import { imageIdOf, pulledDatabaseImage, unstamped, versionedPlan } from "./data-version-support.ts";
import { changedPlan, oldPlan, syncPlan } from "./start-file-sync-rotation-support.ts";
import { web as fixtureWeb, makeHarness, plan } from "./start-progress-topology-support.ts";

const secretPath = join(plan.root, "preview-token.txt");
const target = PortablePath.make("/run/secrets/token");
const tokenFile: SecretFilePlan = {
  name: "token",
  target,
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "file", path: AbsolutePath.make(secretPath) },
};
const service = (name: string, overrides: Partial<ServicePlan> = {}) =>
  makeServicePlanFixture({
    ...fixtureWeb,
    name: ServiceName.make(name),
    artifact: { kind: "ref", ref: "fixture" },
    command: ["serve"],
    endpoints: [],
    ...overrides,
  });
const web = service("web");
const db = service("db");
const appWith = (
  services: ReadonlyArray<ServicePlan>,
  stores: AppPlan["stores"] = [],
  overrides: Partial<AppPlan> = {},
): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(services.map((planned) => [planned.name, planned])),
    primaryService: undefined,
    stores,
    ...overrides,
  });

const operations = { start: startApp, restart: restartApp, rebuild: rebuildApp };
const secret = (reference: string) =>
  ({ _tag: "SecretRef", reference: SecretReference.make(reference) }) as const;

/** One fake engine that both the preview and the real operation see. */
const makeWorld = (
  planned: AppPlan,
  options: {
    readonly seeds?: ReadonlyArray<Seed>;
    readonly applied?: AppPlan;
    readonly secretStore?: SecretStoreShape;
    readonly provider?: Partial<RuntimeProviderShape>;
    readonly canPreview?: false;
    readonly layer?: Layer.Layer<CertificateAuthorityResolver | PathsService>;
    readonly records?: Pick<
      NonNullable<Parameters<typeof makeHarness>[0]>,
      "appliedPlans" | "locateVolume" | "resourceOwnership" | "resolveAppliedPlan" | "stateStore"
    >;
  } = {},
) => {
  const applied = options.applied;
  const { api, engine } = seededEngine(applied ?? planned, options.seeds ?? []);
  engine.assets.images.set("fixture", { Id: "sha256:image", Size: 1, Config: { Labels: {} } });
  const ctx = { providerId: "lando", remediation: "Retry.", env: {} };
  let reported: Awaited<ReturnType<typeof realReport>>["services"];
  const realReport = (applyPlan: AppPlan, applyOptions: ApplyOptions) =>
    Effect.runPromise(
      bringUp(applyPlan, {
        ...fixtureHelperOptions,
        ...applyOptions,
        api,
        ctx,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
      }),
    );
  const observe = (): ReadonlyArray<ServiceRuntimeInfo> =>
    [...engine.containers.entries.values()].map((container) => ({
      app: planned.id,
      appRoot: planned.root,
      service: ServiceName.make(container.config.Labels?.[SERVICE_LABEL] ?? "unknown"),
      providerId: planned.provider,
      containerId: container.id,
      status: container.status,
      labels: container.config.Labels ?? {},
      publications: { status: "unknown" },
    }));
  const halt = (disposition: "stop" | "remove", id?: string) => {
    for (const container of [...engine.containers.entries.values()]) {
      if (id !== undefined && container.id !== id) continue;
      if (disposition === "remove") engine.containers.remove(container.name);
      else if (container.status === "running") container.status = "exited";
    }
  };
  const previewApply: NonNullable<RuntimeProviderShape["previewApply"]> = (
    previewed,
    { reconcile, ...rest },
  ) =>
    previewBringUp(
      previewed,
      {
        ...fixtureHelperOptions,
        api,
        ctx,
        reconcile,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
        ...(applied === undefined ? {} : { applied }),
      },
      rest,
    );
  const store = options.secretStore;
  const harness = makeHarness({
    plannedApp: planned,
    providerCanInspectFileSync: false,
    providerCanPrepareFileSync: false,
    ...(applied === undefined ? { appliedPlans: [] } : { resolveAppliedPlan: () => Effect.succeed(applied) }),
    ...options.records,
    secretStore: store ?? makeEnvSecretStore({ env: { LANDO_SECRET_SET: "hunter2" } }),
    apply: (applyPlan, applyOptions) =>
      Effect.promise(async () => {
        const result = await realReport(applyPlan, applyOptions);
        reported = result.services;
        return result;
      }),
    providerOverrides: {
      getStatus: Effect.succeed({ state: "running" }),
      pullArtifact: ({ ref }) => Effect.succeed({ providerId: planned.provider, ref }),
      list: () => Effect.sync(observe),
      bringDown: (_target, { containers }) =>
        Effect.sync(() => {
          halt(containers);
          return containers === "stop"
            ? { kind: "stopped" as const, containers: [] }
            : { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
      bringDownObserved: (observed, containers) =>
        Effect.sync(() => {
          halt(containers, observed.containerId);
          return {
            service: observed.service,
            action: containers === "stop" ? ("stopped" as const) : ("removed" as const),
          };
        }),
      ...(options.canPreview === false ? {} : { previewApply }),
      ...options.provider,
    },
  });
  const appTarget = {
    plan: planned,
    root: planned.root,
    app: { kind: "user" as const, id: planned.id, root: planned.root },
  };
  return {
    engine,
    harness,
    preview: (request: PreviewAppOptions) =>
      Effect.runPromise(
        Effect.result(previewAppChanges(request, appTarget)).pipe(
          Effect.provide(
            options.layer === undefined ? harness.layer : Layer.merge(harness.layer, options.layer),
          ),
        ),
      ),
    run: async ({ operation, services, reconcile }: PreviewAppOptions) => {
      const outcome = await Effect.runPromise(
        Effect.result(
          operations[operation](
            {
              ...(services === undefined ? {} : { services }),
              ...(reconcile === undefined ? {} : { reconcile }),
            },
            appTarget,
          ),
        ).pipe(Effect.provide(harness.layer)),
      );
      return { result: Result.getOrThrow(outcome), services: reported };
    },
  };
};

/** What the start notice calls each definite answer. */
const applied = { keep: "kept", start: "started", create: "created", replace: "replaced" } as const;
const answers = ({ services }: PreviewAppResult) =>
  Object.fromEntries(
    services.flatMap((entry): ReadonlyArray<readonly [string, { action: string; reason?: string }]> => {
      switch (entry.action) {
        case "replace":
          return [[entry.service, { action: applied.replace, reason: entry.reason }]];
        case "keep":
        case "start":
        case "create":
          return [[entry.service, { action: applied[entry.action] }]];
        default:
          return [];
      }
    }),
  );
const seeded = (services: ReadonlyArray<ServicePlan>, seed: Partial<Seed> = {}): ReadonlyArray<Seed> =>
  services.map((planned) => ({ service: planned, ...seed }));

beforeEach(() => writeFileSync(secretPath, "current"));
afterAll(() => rmSync(secretPath, { force: true }));

const API = { API_URL: "hunter2-old" };
const withToken = service("web", { secretFiles: [tokenFile] });
const job = service("web-prepare", {
  extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: web.name, digest: "steps" } },
});
const dataStore = (name: string): AppPlan["stores"][number] => ({ name, scope: "app", kind: "data" });
const withData = service("db", {
  mounts: [{ type: "volume", store: "db-data", target: PortablePath.make("/data"), readOnly: false }],
});

describe("a preview answers what the operation then does", () => {
  test.each<{
    readonly label: string;
    readonly planned: AppPlan;
    readonly applied?: AppPlan;
    readonly seeds?: ReadonlyArray<Seed>;
    readonly request: PreviewAppOptions;
    readonly expected: ReadonlyArray<unknown>;
  }>([
    {
      label: "a first start",
      planned: appWith([web, db]),
      request: { operation: "start" },
      expected: [
        { service: "web", action: "create" },
        { service: "db", action: "create" },
      ],
    },
    {
      label: "an unchanged start",
      planned: appWith([web]),
      applied: appWith([web]),
      seeds: seeded([web]),
      request: { operation: "start" },
      expected: [{ service: "web", action: "keep" }],
    },
    {
      label: "a changed environment",
      planned: appWith([
        service("web", {
          environment: { API_URL: "hunter2-new" },
          extensions: environmentSettingsExtension(["API_URL"]),
        }),
        db,
      ]),
      applied: appWith([service("web", { environment: API }), db]),
      seeds: seeded([service("web", { environment: API }), db]),
      request: { operation: "start" },
      expected: [
        { service: "web", action: "replace", reason: "config", changedSettings: ["environment.API_URL"] },
        { service: "db", action: "keep" },
      ],
    },
    {
      label: "a changed command",
      planned: appWith([service("web", { command: ["serve", "hunter2"] })]),
      applied: appWith([web]),
      seeds: seeded([web]),
      request: { operation: "start" },
      expected: [{ service: "web", action: "replace", reason: "config", changedSettings: ["command"] }],
    },
    {
      label: "a changed image",
      planned: appWith([service("web", { artifact: { kind: "ref", ref: "test" } })]),
      applied: appWith([web]),
      seeds: seeded([web]),
      request: { operation: "start" },
      expected: [{ service: "web", action: "replace", reason: "config", changedSettings: ["image"] }],
    },
    {
      label: "a crashed container",
      planned: appWith([web]),
      applied: appWith([web]),
      seeds: seeded([web], { status: "exited", exitCode: 1 }),
      request: { operation: "start" },
      expected: [{ service: "web", action: "start" }],
    },
    {
      label: "a changed container no record describes",
      planned: appWith([service("web", { command: ["new"] })]),
      seeds: seeded([web]),
      request: { operation: "start" },
      expected: [{ service: "web", action: "replace", reason: "config" }],
    },
    {
      label: "an unchanged restart",
      planned: appWith([web]),
      applied: appWith([web]),
      seeds: seeded([web]),
      request: { operation: "restart" },
      expected: [{ service: "web", action: "start" }],
    },
    {
      label: "a changed restart",
      planned: appWith([service("web", { command: ["new"] })]),
      applied: appWith([web]),
      seeds: seeded([web]),
      request: { operation: "restart" },
      expected: [{ service: "web", action: "replace", reason: "config", changedSettings: ["command"] }],
    },
    {
      label: "a rebuild",
      planned: appWith([web, db]),
      applied: appWith([web, db]),
      seeds: seeded([web, db]),
      request: { operation: "rebuild" },
      expected: [
        { service: "web", action: "replace", reason: "reconcile" },
        { service: "db", action: "replace", reason: "reconcile" },
      ],
    },
    {
      label: "a start that replaces everything",
      planned: appWith([web]),
      applied: appWith([web]),
      seeds: seeded([web]),
      request: { operation: "start", reconcile: true },
      expected: [{ service: "web", action: "replace", reason: "reconcile" }],
    },
    {
      label: "a restart with a rotated secret file",
      planned: appWith([withToken]),
      applied: appWith([withToken]),
      seeds: seeded([withToken], { held: "earlier" }),
      request: { operation: "restart" },
      expected: [{ service: "web", action: "replace", reason: "secret-file" }],
    },
    {
      label: "a restart of one service",
      planned: appWith([service("web", { command: ["new"] }), db]),
      applied: appWith([web, db]),
      seeds: seeded([web, db]),
      request: { operation: "restart", services: [web.name] },
      expected: [{ service: "web", action: "replace", reason: "config", changedSettings: ["command"] }],
    },
  ])("$label", async ({ planned, applied: record, seeds, request, expected }) => {
    const world = makeWorld(planned, {
      ...(seeds === undefined ? {} : { seeds }),
      ...(record === undefined ? {} : { applied: record }),
    });
    const before = JSON.stringify(
      [...world.engine.containers.entries.values()].map(({ id, status }) => [id, status]),
    );
    const records = new Map(world.harness.stateStore.snapshot());
    const files = readdirSync(world.harness.userDataRoot, { recursive: true });
    const previewed = Result.getOrThrow(await world.preview(request));
    expect<ReadonlyArray<unknown>>(previewed.services).toEqual(expected);
    expect(previewed).toMatchObject({ dryRun: true, runtime: "running", operation: request.operation });
    expect(JSON.stringify(previewed)).not.toContain("hunter2");
    expect(world.engine.httpRequests.filter(({ method }) => method !== "GET")).toEqual([]);
    expect(world.harness.events).toEqual([]);
    expect(world.harness.stateStore.snapshot()).toEqual(records);
    expect(readdirSync(world.harness.userDataRoot, { recursive: true })).toEqual(files);
    expect(
      JSON.stringify([...world.engine.containers.entries.values()].map(({ id, status }) => [id, status])),
    ).toBe(before);

    const real = await world.run(request);
    expect<unknown>(real.services).toEqual(answers(previewed));
  });
});

test("a one-shot job that does not run is idle, and one that runs is named", async () => {
  const planned = appWith([web, job]);
  const finished = { service: job, status: "exited", exitCode: 0 } as const;
  const idle = makeWorld(planned, { applied: planned, seeds: [...seeded([web]), finished] });
  expect(Result.getOrThrow(await idle.preview({ operation: "start" })).services).toEqual([
    { service: "web", action: "keep" },
    { service: "web-prepare", action: "idle" },
  ]);
  const changed = service("web", { command: ["new"] });
  const runs = makeWorld(appWith([changed, job]), {
    applied: planned,
    seeds: [...seeded([web]), finished],
  });
  expect(answers(Result.getOrThrow(await runs.preview({ operation: "start" })))).toMatchObject({
    "web-prepare": { action: "started" },
  });
});

test("a removed service is listed with the data volume it leaves unused", async () => {
  const world = makeWorld(appWith([web]), {
    applied: appWith([web, withData], [dataStore("db-data")]),
    seeds: seeded([web, withData]),
  });
  const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
  expect(previewed.removed).toEqual([{ service: "db", observed: true }]);
  expect(previewed.volumesLeftUnused).toEqual(["db-data"]);
  const { result } = await world.run({ operation: "start" });
  expect(result.servicesRemoved).toEqual(["db"]);
});

test("a selected operation removes nothing and keeps the other services' volumes", async () => {
  const world = makeWorld(appWith([web, withData], [dataStore("db-data")]), {
    applied: appWith([web, withData], [dataStore("db-data")]),
    seeds: seeded([web, withData]),
  });
  const previewed = Result.getOrThrow(await world.preview({ operation: "rebuild", services: [web.name] }));
  expect(previewed.services.map((entry) => entry.service)).toEqual(["web"]);
  expect([previewed.removed, previewed.volumesLeftUnused]).toEqual([[], []]);
});

describe("a runtime that is not running", () => {
  const record = appWith([web, withData], [dataStore("db-data")]);

  test.each(["idle", "unavailable"] as const)("%s is reported, and nothing is started", async (state) => {
    const forbidden = () => Effect.die("the preview touched the runtime");
    const world = makeWorld(appWith([web]), {
      applied: record,
      provider: {
        getStatus:
          state === "idle"
            ? Effect.succeed({ state })
            : Effect.fail(
                new ProviderUnavailableError({
                  providerId: "lando",
                  operation: "getStatus",
                  message: "No answer.",
                  remediation: "Retry.",
                }),
              ),
        ensureReady: Effect.die("the preview started the runtime"),
        list: forbidden,
        previewApply: forbidden,
      },
    });
    const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
    expect(previewed).toMatchObject({
      runtime: state,
      services: [{ service: "web", action: "unknown" }],
      removed: [{ service: "db", observed: false }],
      volumesLeftUnused: ["db-data"],
      notes: [{ code: "runtime-not-observed" }],
    });
  });
});

describe("secrets", () => {
  const planned = appWith([
    service("web", {
      environment: { A: secret("SET"), B: secret("GONE") },
      secretFiles: [tokenFile],
    }),
    service("db", { environment: { B: secret("GONE") } }),
  ]);

  test("are listed by name with the services that need them, and a missing one is not a failure", async () => {
    unlinkSync(secretPath);
    const previewed = Result.getOrThrow(await makeWorld(planned).preview({ operation: "start" }));
    expect(
      previewed.secrets.map(({ message, remediation, ...secret }) => ({
        ...secret,
        explained: message !== undefined && remediation !== undefined,
      })),
    ).toEqual([
      {
        name: "SET",
        source: "store",
        store: "env",
        services: ["web"],
        needed: "yes",
        status: "available",
        explained: false,
      },
      {
        name: "GONE",
        source: "store",
        store: "env",
        services: ["web", "db"],
        needed: "yes",
        status: "missing",
        explained: true,
      },
      {
        name: secretPath,
        source: "host-file",
        services: ["web"],
        needed: "yes",
        status: "missing",
        explained: true,
      },
    ]);
    expect(JSON.stringify(previewed)).not.toContain("hunter2");
  });

  test("of a store other than the environment are never asked for", async () => {
    const asked = () => Effect.die("the preview contacted the store");
    const vault: SecretStoreShape = {
      id: "vault",
      schemes: [],
      get: asked,
      has: asked,
      list: Effect.die("the preview listed the store"),
    };
    const delivered = service("web", {
      secretFiles: [{ ...tokenFile, source: { kind: "value", value: secret("DB") } }],
    });
    const world = makeWorld(appWith([delivered]), {
      applied: appWith([delivered]),
      seeds: seeded([delivered], { held: "earlier" }),
      secretStore: vault,
    });
    const previewed = Result.getOrThrow(await world.preview({ operation: "restart" }));
    expect<unknown>(previewed.services).toEqual([
      { service: "web", action: "undecided", otherwise: "start", open: ["secret-files"] },
    ]);
    expect<unknown>(previewed.secrets).toEqual([
      { name: "DB", source: "store", store: "vault", services: ["web"], needed: "yes", status: "unchecked" },
    ]);
  });

  test("a restart that pulls its image first says so, and still lists what is missing", async () => {
    const missing = { B: secret("GONE") };
    const pulled = service("web", { pullPolicy: "always", environment: missing });
    const world = (now: ServicePlan) =>
      makeWorld(appWith([now]), {
        applied: appWith([pulled]),
        seeds: seeded([pulled]),
        provider: { capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true } },
      });
    const same = Result.getOrThrow(await world(pulled).preview({ operation: "restart" }));
    expect<unknown>(same.services).toEqual([
      { service: "web", action: "undecided", otherwise: "start", open: ["image-build"] },
    ]);
    expect(same.secrets).toMatchObject([{ name: "GONE", needed: "maybe", status: "missing" }]);
    // The changed command decides, whatever the pull brings.
    const changed = Result.getOrThrow(
      await world({ ...pulled, command: ["new"] }).preview({ operation: "restart" }),
    );
    expect<unknown>(changed.services).toEqual([
      { service: "web", action: "replace", reason: "config", changedSettings: ["command"] },
    ]);
    expect(changed.secrets).toMatchObject([{ name: "GONE", needed: "yes", status: "missing" }]);
  });

  test("a start that keeps its containers needs none", async () => {
    const world = makeWorld(planned, { applied: planned, seeds: seeded(Object.values(planned.services)) });
    const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
    expect(previewed.services.map(({ action }) => action)).toEqual(["keep", "keep"]);
    expect(previewed.secrets).toEqual([]);
  });
});

test("a due certificate replaces its container and is noted, even while the image is open", async () => {
  const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(makeHarness().layer)));
  const { certPath, keyPath } = serviceCertificatePaths(
    paths.certsDir,
    routeOwnerFromPlan(plan).ownerKey,
    "web",
  );
  const withLeaf = (sourceIdentity?: string) =>
    service("web", {
      pullPolicy: "always",
      certs: { cn: CertificateName.make("web"), sans: [CertificateName.make("web")], caId: "fake" },
      mounts: [
        { ...leafBind(certPath, "/etc/lando/certs/leaf/web.crt"), ...(sourceIdentity && { sourceIdentity }) },
        { ...leafBind(keyPath, "/etc/lando/certs/leaf/web.key"), ...(sourceIdentity && { sourceIdentity }) },
      ],
    });
  const before = withLeaf("expired");
  const world = makeWorld(appWith([withLeaf()]), {
    applied: appWith([before]),
    seeds: seeded([before]),
    provider: { capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true } },
    layer: Layer.merge(
      Layer.succeed(PathsService, paths),
      Layer.succeed(CertificateAuthorityResolver, {
        resolve: Effect.succeed({
          id: "fake",
          setup: () => Effect.die("the preview set up the authority"),
          root: Effect.succeed({ certificate: TEST_CERTIFICATES.rootA, trusted: true }),
          trustStores: Effect.succeed([]),
          issueCert: () => Effect.die("the preview issued a certificate"),
        }),
      }),
    ),
  });
  const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
  expect<unknown>(previewed.services).toEqual([{ service: "web", action: "replace", reason: "config" }]);
  expect(previewed.notes.map(({ code }) => code)).toEqual(["certificate-renewal"]);
});

test("a running provider without a preview says so instead of claiming nothing runs", async () => {
  const world = makeWorld(appWith([web]), { canPreview: false });
  const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
  expect(previewed).toMatchObject({ runtime: "running", services: [{ service: "web", action: "unknown" }] });
  expect(previewed.notes.map(({ code }) => code)).toEqual(["provider-cannot-preview"]);
});

test("the app's event steps are named once and not run", async () => {
  const planned = appWith([web], [], {
    events: {
      "pre-start": [{ step: "touch x", source: "project", sourceIndex: 0, status: "active" }],
      "post-start": [{ step: "touch y", source: "host", sourceIndex: 0, status: "deduped" }],
    },
  });
  const world = makeWorld(planned);
  const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
  expect(previewed.notes.map(({ code }) => code)).toEqual(["events-not-run"]);
  expect(previewed.notes[0]?.message).toContain("pre-start");
  expect(previewed.notes[0]?.message).not.toContain("post-start");
});

test("a missing secret file that a step can still write is not said to fail the command", async () => {
  unlinkSync(secretPath);
  const step = [{ step: "touch x", source: "project", sourceIndex: 0, status: "active" }] as const;
  const codes = async (operation: PreviewAppOptions["operation"], events: AppPlan["events"]) =>
    Result.getOrThrow(
      await makeWorld(appWith([withToken], [], { events }), {
        applied: appWith([withToken]),
        seeds: seeded([withToken], { status: "exited" }),
      }).preview({ operation }),
    ).notes.map(({ code }) => code);
  expect(await codes("start", { "pre-start": step })).toEqual(["events-not-run", "secret-file-can-appear"]);
  expect(await codes("start", { "post-start": step })).toEqual(["events-not-run"]);
  // A restart checks its secrets before it stops the app, so a step of the start that follows is too late.
  expect(await codes("restart", { "pre-start": step })).toEqual(["events-not-run"]);
  expect(await codes("restart", { "pre-restart": step })).toEqual([
    "events-not-run",
    "secret-file-can-appear",
  ]);
});

test("an unknown service is refused as the operation refuses it", async () => {
  const world = makeWorld(appWith([web]));
  expect(await world.preview({ operation: "restart", services: [ServiceName.make("nope")] })).toMatchObject({
    failure: { _tag: "ServiceNotFoundError", service: "nope" },
  });
});

test("a build secret counts for a rebuild, and not for a start that builds nothing", async () => {
  const built = service("web", {
    buildSecrets: [
      {
        id: "npm",
        name: "npm",
        uid: 0,
        gid: 0,
        mode: 0o444,
        source: { kind: "value", value: secret("GONE") },
      },
    ],
  });
  const planned = appWith([built]);
  const world = () => makeWorld(planned, { applied: planned, seeds: seeded([built]) });
  const named = async (operation: PreviewAppOptions["operation"]) =>
    Result.getOrThrow(await world().preview({ operation })).secrets.map(({ name, needed }) => [name, needed]);
  expect(await named("rebuild")).toEqual([["GONE", "yes"]]);
  expect(await named("start")).toEqual([]);
});

test("a secret file outside an unapproved project is refused before it is read", async () => {
  const outside = join(plan.root, "..", "outside-preview-token.txt");
  const planned = appWith([
    service("web", {
      secretFiles: [{ ...tokenFile, source: { kind: "file", path: AbsolutePath.make(outside) } }],
    }),
  ]);
  const world = makeWorld(planned);
  writeFileSync(outside, "hunter2");
  try {
    const records = new Map(world.harness.stateStore.snapshot());
    const refused = await world.preview({ operation: "start" });
    expect(refused).toMatchObject({ failure: { _tag: "HostApprovalRequiredError" } });
    expect(JSON.stringify(refused)).not.toContain("hunter2");
    expect(world.harness.stateStore.snapshot()).toEqual(records);
  } finally {
    rmSync(outside);
  }
});

test("a renamed app lists the containers under its earlier name and the volume they used", async () => {
  const old = appWith([web], [dataStore("old-data")], {
    id: AppId.make("earlier"),
    name: "earlier",
    services: {
      [web.name]: service("web", {
        mounts: [{ type: "volume", store: "old-data", target: PortablePath.make("/data"), readOnly: false }],
      }),
    },
  });
  const world = makeWorld(appWith([web]), {
    records: { appliedPlans: [old] },
    provider: {
      list: (filter) =>
        Effect.succeed(
          filter?.app === old.id
            ? [
                {
                  app: old.id,
                  appRoot: old.root,
                  service: web.name,
                  providerId: old.provider,
                  containerId: "old-web",
                  status: "running",
                  labels: fixtureContainerLabels(old, web),
                  publications: { status: "unknown" },
                },
              ]
            : [],
        ),
    },
  });
  const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
  expect(previewed.services).toEqual([{ service: "web", action: "create" }]);
  expect<unknown>(previewed.removed).toEqual([{ service: "web", earlierApp: "earlier", observed: true }]);
  expect(previewed.volumesLeftUnused).toEqual(["old-data"]);
});

test("a renamed app with an unfinished start is refused as the real start refuses it", async () => {
  const old = appWith([web], [], { id: AppId.make("earlier"), name: "earlier" });
  const { layer } = await Effect.runPromise(
    recoveryHarness({
      phase: "apply-intent",
      harnessOptions: { plannedApp: acceleratedPlan, appliedPlans: [old] },
    }),
  );
  const previewed = await Effect.runPromise(
    Effect.flip(previewAppChanges({ operation: "start" }, recovered)).pipe(Effect.provide(layer)),
  );
  const started = await Effect.runPromise(Effect.flip(startApp({}, recovered)).pipe(Effect.provide(layer)));
  expect(started._tag).toBe("FileSyncStartError");
  expect<unknown>(previewed).toEqual(started);
});

/** A runtime that has the named database images. It can pull any other, which a preview must not do. */
const databaseImages = (...local: readonly string[]): Partial<RuntimeProviderShape> => ({
  capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
  findArtifact: (spec) =>
    Effect.succeed(local.includes(spec.ref) ? pulledDatabaseImage(spec, plan.provider) : undefined),
  pullArtifact: () => Effect.die("the preview pulled an image"),
  exec: () => Effect.die("the preview ran a command in a container"),
});

const noted = async (world: ReturnType<typeof makeWorld>) =>
  Result.getOrThrow(await world.preview({ operation: "start" })).notes.map(({ code }) => code);

test.each([
  { volume: "present", applied: "nothing", notes: ["data-version-unchecked"] },
  { volume: "present", applied: "an app without the database", notes: ["data-version-unchecked"] },
  {
    volume: "unknown",
    applied: "nothing",
    notes: ["data-version-unchecked", "volume-owner-unchecked"],
  },
  { volume: "absent", applied: "nothing", notes: [] },
] as const)(
  "a database whose stored data no record covers says so: volume $volume, applied $applied",
  async ({ volume, applied, notes }) => {
    const planned = unstamped(versionedPlan(appWith([web]), service("db"), "11.4"));
    const world = makeWorld(planned, {
      provider: databaseImages("mariadb:11.4"),
      ...(applied === "nothing" ? {} : { applied: appWith([web]) }),
      records: {
        locateVolume: ({ store }) => {
          const names = { nativeName: store, coordinationKey: store };
          return Effect.succeed<VolumeLocator>(
            volume === "present"
              ? {
                  ...names,
                  presence: volume,
                  identity: {
                    ...names,
                    generation: "00000000-0000-4000-8000-000000000001",
                    ownerRoot: planned.root,
                    origin: "created",
                  },
                }
              : volume === "absent"
                ? { ...names, presence: volume }
                : names,
          );
        },
      },
    });
    expect(await noted(world)).toEqual([...notes]);
  },
);

describe("a data volume that another app or Lando installation owns", () => {
  const dataRoot = AbsolutePath.make("/lando/data");
  const base = appWith([web, withData], [dataStore("db-data")]);
  const planned: AppPlan = { ...base, identity: { ...planAppIdentity(base), dataRoot } };
  const locator = (owner: { readonly appRoot?: string; readonly dataRoot?: string | null }) => ({
    nativeName: "db-data",
    coordinationKey: "db-data",
    presence: "present" as const,
    labels: owner.dataRoot === null ? {} : { [LANDO_DATA_ROOT_LABEL]: owner.dataRoot ?? dataRoot },
    ...(owner.appRoot === undefined
      ? {}
      : {
          identity: {
            nativeName: "db-data",
            coordinationKey: "db-data",
            generation: "00000000-0000-4000-8000-000000000001",
            ownerRoot: AbsolutePath.make(owner.appRoot),
            origin: "created" as const,
          },
        }),
  });
  /** The real operation can look inside an unlabeled volume with a container; the preview must not. */
  const worldWith = (locate: () => VolumeLocator, applied?: AppPlan) => {
    const lookups: boolean[] = [];
    const world = makeWorld(planned, {
      ...(applied === undefined ? {} : { applied }),
      records: {
        locateVolume: (_ref, options) =>
          Effect.sync(() => {
            lookups.push(options?.metadataOnly === true);
            return locate();
          }),
      },
    });
    return { world, lookups };
  };

  test.each(
    (["start", "restart", "rebuild"] as const).flatMap((operation) => [
      { operation, owner: "another app", volume: locator({ appRoot: "/apps/other" }) },
      {
        operation,
        owner: "another installation",
        volume: locator({ appRoot: planned.root, dataRoot: "/other/lando" }),
      },
      { operation, owner: "nobody Lando knows", volume: locator({ appRoot: planned.root, dataRoot: null }) },
    ]),
  )("$operation refuses a volume of $owner as the command does", async ({ operation, volume }) => {
    const { world, lookups } = worldWith(() => volume);
    const previewed = Result.getFailure(await world.preview({ operation }));
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups).not.toContain(false);
    const refused = await world.run({ operation }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ _tag: "VolumeOperationError", store: "db-data" });
    expect<unknown>(Option.getOrUndefined(previewed)).toEqual(refused);
  });

  test("whose owner only the command can find out is noted, not promised", async () => {
    const unlabeled = worldWith(() => locator({}));
    const previewed = Result.getOrThrow(await unlabeled.world.preview({ operation: "start" }));
    expect(previewed.notes).toMatchObject([
      { code: "volume-owner-unchecked", message: expect.stringContaining("db-data") },
    ]);
    // A record from before data roots lets the command adopt the volume first.
    const adoptable = worldWith(() => locator({ appRoot: planned.root, dataRoot: null }), base);
    const adopted = Result.getOrThrow(await adoptable.world.preview({ operation: "start" }));
    expect(adopted.notes.map(({ code }) => code)).toEqual(["volume-owner-unchecked"]);
  });

  test("this app's own volume adds no note", async () => {
    const { world } = worldWith(() => locator({ appRoot: planned.root }));
    expect(Result.getOrThrow(await world.preview({ operation: "start" })).notes).toEqual([]);
  });
});

test.each(["start", "restart", "rebuild"] as const)(
  "%s refuses a data name record it cannot read as the command does",
  async (operation) => {
    const unreadable = new StateStoreError({
      reason: "decode",
      operation: "read",
      path: "/record",
      message: "Not JSON.",
      remediation: "Restore it.",
    });
    const memory = makeTestStateStore();
    const world = makeWorld(appWith([web]), {
      records: {
        stateStore: {
          ...memory,
          service: {
            ...memory.service,
            open: (spec) =>
              memory.service
                .open(spec)
                .pipe(
                  Effect.map((bucket) =>
                    spec.namespace === appDataIdentityLocation("key").namespace
                      ? { ...bucket, get: Effect.fail(unreadable) }
                      : bucket,
                  ),
                ),
          },
        },
      },
    });
    const previewed = Result.getFailure(await world.preview({ operation }));
    const refused = await world.run({ operation }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ _tag: "AppDataIdentityError" });
    expect<unknown>(Option.getOrUndefined(previewed)).toEqual(refused);
  },
);

describe("the stored data of a database is left to the real command", () => {
  const database = (version: string) => versionedPlan(appWith([web]), service("db"), version);
  const withArtifact = (
    planned: AppPlan,
    artifact: NonNullable<ServicePlan["artifact"]>,
    pullPolicy?: ServicePlan["pullPolicy"],
  ): AppPlan => {
    const existing = planned.services[db.name];
    if (existing === undefined) throw new Error("the fixture needs its database");
    return makeAppPlanFixture({
      ...planned,
      services: {
        ...planned.services,
        [db.name]: makeServicePlanFixture({
          ...existing,
          artifact,
          ...(pullPolicy === undefined ? {} : { pullPolicy }),
        }),
      },
      primaryService: planned.primaryService,
    });
  };
  const [before, after] = [database("10.6"), database("11.4")];
  const [oldTag, newTag] = ["mariadb:10.6", "mariadb:11.4"];
  test.each<{
    readonly label: string;
    readonly planned: AppPlan;
    readonly applied: AppPlan;
    readonly provider: Partial<RuntimeProviderShape>;
    readonly operation?: PreviewAppOptions["operation"];
    readonly unsettled?: true;
    readonly named: string | undefined;
  }>([
    {
      label: "that keeps its version",
      planned: after,
      applied: after,
      provider: databaseImages(newTag),
      named: undefined,
    },
    {
      label: "that keeps its version in a rebuild",
      planned: after,
      applied: after,
      provider: databaseImages(newTag),
      operation: "rebuild",
      named: undefined,
    },
    {
      label: "whose image changed version",
      planned: after,
      applied: before,
      provider: databaseImages(oldTag, newTag),
      named: "db (MariaDB 10.6 to 11.4)",
    },
    {
      label: "whose new image is not downloaded yet",
      planned: after,
      applied: before,
      provider: databaseImages(oldTag),
      named: "db",
    },
    {
      label: "whose new image is not downloaded yet and that ran an image Lando built",
      planned: after,
      applied: withArtifact(before, { kind: "ref", ref: "lando-build-db", origin: "build" }),
      provider: databaseImages(oldTag),
      named: "db",
    },
    {
      label: "whose unchanged image has to be downloaded again",
      planned: after,
      applied: after,
      provider: databaseImages(),
      named: undefined,
    },
    {
      label: "whose earlier start recorded no image",
      planned: after,
      applied: unstamped(after),
      provider: databaseImages(newTag),
      named: undefined,
    },
    {
      label: "after a restore or an unfinished move",
      planned: after,
      applied: after,
      provider: databaseImages(newTag),
      unsettled: true,
      named: "db",
    },
    {
      label: "whose image Lando builds first",
      planned: withArtifact(after, { kind: "build", context: AbsolutePath.make(plan.root) }),
      applied: withArtifact(after, { kind: "ref", ref: "lando-build-db", origin: "build" }),
      provider: databaseImages(),
      named: "db",
    },
    {
      label: "with another tag, on a runtime that is not running",
      planned: after,
      applied: before,
      provider: { ...databaseImages(), getStatus: Effect.succeed({ state: "idle" }) },
      named: "db",
    },
    {
      label: "with the same tag, on a runtime that is not running",
      planned: after,
      applied: after,
      provider: { ...databaseImages(), getStatus: Effect.succeed({ state: "idle" }) },
      named: undefined,
    },
    {
      label: "on a provider that cannot read images",
      planned: after,
      applied: before,
      provider: { capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: false } },
      named: undefined,
    },
  ])("$label", async ({ planned, applied, provider, operation = "start", unsettled, named }) => {
    const world = makeWorld(unstamped(planned), { applied, provider });
    if (unsettled === true) {
      const store = planned.stores.at(-1)?.name ?? "";
      const states = world.harness.stateStore.service;
      await Effect.runPromise(
        withPhysicalVolumeLock(
          states,
          { key: store, name: store, mode: "exclusive" },
          recordDatabaseMigration(states, { nativeName: store, coordinationKey: store }),
        ),
      );
    }
    const { notes } = Result.getOrThrow(await world.preview({ operation }));
    const [note] = notes.filter(({ code }) => code === "data-version-unchecked");
    expect(note?.message.match(/stored data of (.+), and it /u)?.[1]).toBe(named);
  });

  const pinned = `mariadb@sha256:${"f".repeat(64)}`;
  test.each<{
    readonly ref: string;
    readonly operation: PreviewAppOptions["operation"];
    readonly image: "downloaded" | "not downloaded" | "always pulled" | "never pulled";
    /** The applied plan is from before Lando recorded which version a service ran. */
    readonly record?: "without a version";
    readonly noted: boolean;
  }>([
    { operation: "rebuild", ref: "mariadb:lts", image: "downloaded", noted: true },
    { operation: "rebuild", ref: "mariadb", image: "downloaded", noted: true },
    { operation: "rebuild", ref: "mariadb:11", image: "downloaded", noted: true },
    { operation: "rebuild", ref: "mariadb:11.4", image: "downloaded", noted: false },
    { operation: "rebuild", ref: "mariadb:11.4.5-noble", image: "downloaded", noted: false },
    { operation: "rebuild", ref: "example.test:5000/db:v2-mariadb11.4", image: "downloaded", noted: false },
    { operation: "rebuild", ref: pinned, image: "downloaded", noted: false },
    {
      operation: "rebuild",
      ref: "mariadb:lts",
      image: "downloaded",
      record: "without a version",
      noted: true,
    },
    {
      operation: "rebuild",
      ref: "mariadb:11",
      image: "downloaded",
      record: "without a version",
      noted: true,
    },
    {
      operation: "rebuild",
      ref: "mariadb:11.4",
      image: "downloaded",
      record: "without a version",
      noted: false,
    },
    { operation: "rebuild", ref: pinned, image: "downloaded", record: "without a version", noted: false },
    { operation: "rebuild", ref: "mariadb:lts", image: "never pulled", noted: false },
    { operation: "start", ref: "mariadb:lts", image: "downloaded", noted: false },
    { operation: "start", ref: "mariadb:lts", image: "always pulled", noted: true },
    { operation: "start", ref: "mariadb:lts", image: "not downloaded", noted: true },
    { operation: "start", ref: pinned, image: "not downloaded", noted: false },
  ])(
    "a registry can answer a tag with another version: $operation, $ref, $image",
    async ({ operation, ref, image, record, noted }) => {
      const pullPolicy =
        image === "always pulled" ? "always" : image === "never pulled" ? "never" : undefined;
      const planned = withArtifact(after, { kind: "ref", ref }, pullPolicy);
      const world = makeWorld(unstamped(planned), {
        applied: record === undefined ? planned : unstamped(planned),
        provider: {
          ...databaseImages(),
          findArtifact: (spec) =>
            Effect.succeed(
              image === "not downloaded"
                ? undefined
                : pulledDatabaseImage({ ...spec, ref: newTag }, plan.provider),
            ),
        },
      });
      const { notes } = Result.getOrThrow(await world.preview({ operation }));
      expect(notes.map(({ code }) => code)).toEqual(noted ? ["data-version-unchecked"] : []);
    },
  );

  test("a tag that now names another image replaces the container, as the command does", async () => {
    const planned = withArtifact(after, { kind: "ref", ref: newTag });
    const newDb = planned.services[db.name];
    if (newDb === undefined) throw new Error("the fixture needs its database");
    const moved = `sha256:${"e".repeat(64)}`;
    const local: RuntimeProviderShape["findArtifact"] = (spec) => {
      const { digest: _digest, ...image } = pulledDatabaseImage(spec, plan.provider);
      return Effect.succeed(spec.ref === newTag ? { ...image, imageId: moved } : { ...image, ref: spec.ref });
    };
    const world: ReturnType<typeof makeWorld> = makeWorld(unstamped(planned), {
      applied: planned,
      records: {
        locateVolume: ({ store }) =>
          Effect.sync(() => {
            const names = { nativeName: store, coordinationKey: store };
            const generation = world.engine.assets.volumes.get(store)?.Labels?.[VOLUME_INSTANCE_LABEL];
            return generation === undefined
              ? { ...names, presence: "absent" }
              : {
                  ...names,
                  presence: "present",
                  identity: { ...names, generation, ownerRoot: planned.root, origin: "created" },
                };
          }),
      },
      seeds: seeded([web, newDb], { imageId: imageIdOf("11.4") }),
      provider: {
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        findArtifact: local,
        pullArtifact: (spec) =>
          Effect.map(local(spec), (image) => image ?? { ...spec, providerId: plan.provider }),
      },
    });
    world.engine.assets.images.set(newTag, { Id: moved, Size: 1 });
    const previewed = Result.getOrThrow(await world.preview({ operation: "start" }));
    expect<unknown>(previewed.services).toEqual([
      { service: "web", action: "keep" },
      { service: "db", action: "replace", reason: "config" },
    ]);
    expect(previewed.notes).toEqual([]);
    const real = await world.run({ operation: "start" });
    expect<unknown>(real.services).toEqual(answers(previewed));
  });
});

test("a changed accelerated file sync replaces every container, and stops no sync worker", async () => {
  const touched = () => Effect.die("the preview touched file sync");
  const preview = async (planned: AppPlan) => {
    const harness = makeHarness({
      plannedApp: planned,
      resolveAppliedPlan: () => Effect.succeed(oldPlan),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        createSession: touched,
        pauseSession: touched,
        resumeSession: touched,
        terminateSession: touched,
      },
      providerOverrides: {
        getStatus: Effect.succeed({ state: "running" }),
        list: () => Effect.succeed([]),
        previewApply: (previewed) =>
          Effect.succeed(
            Object.fromEntries(
              Object.keys(previewed.services).map((name) => [name, { change: { action: "keep" } }]),
            ),
          ),
      },
    });
    const { services } = await Effect.runPromise(
      previewAppChanges(
        { operation: "start" },
        {
          plan: planned,
          root: planned.root,
          app: { kind: "user", id: planned.id, root: planned.root },
        },
      ).pipe(Effect.provide(harness.layer)),
    );
    return services;
  };
  expect(await preview(changedPlan)).toEqual([
    { service: "web", action: "replace", reason: "file-sync" },
    { service: "worker", action: "replace", reason: "file-sync" },
  ]);
  expect(await preview(syncPlan(oldPlan))).toEqual([
    { service: "web", action: "keep" },
    { service: "worker", action: "keep" },
  ]);
});
