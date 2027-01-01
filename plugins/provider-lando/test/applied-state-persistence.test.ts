import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePrepareUninstallCleanup, providerPurgeHooks } from "@lando/engine/install/uninstall-discovery";
import { makePluginStateStore as makePluginStateStoreWithAccess } from "@lando/engine/plugins/context-state";
import { makeLandoPaths } from "@lando/paths";
import { Effect, Schema } from "effect";
import { makeRuntimeProvider, plugin } from "../src/index.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { podmanMarkerResponseFor } from "./provider-fixture.ts";

const makePluginStateStore = (
  store: Parameters<typeof makePluginStateStoreWithAccess>[0],
  root: Parameters<typeof makePluginStateStoreWithAccess>[1],
) => makePluginStateStoreWithAccess(store, root, ownerOnlyFileAccess);

import { APPLIED_STATE_VERSION } from "@lando/container-runtime/applied-state";
import {
  appliedPlanPath,
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  removeAppliedPlan,
} from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  AppliedAppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeStateStore as makeStateStoreUsing } from "@lando/state-store/service";

const makeStateStore = () => makeStateStoreUsing({ privateFileAccess: ownerOnlyFileAccess });

import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { inspectAppliedFileSync } from "../src/applied-file-sync.ts";
import { inspectAppliedPlan } from "../src/applied-state.ts";

const providerId = ProviderId.make("lando");

const servicePlan = (name: "web" | "database"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: name === "web" ? "node" : "postgres",
    provider: providerId,
    artifact: { kind: "ref", ref: name === "web" ? "node:22-alpine" : "postgres:16-alpine" },
    command: name === "web" ? ["node", "server.js"] : ["postgres"],
    mounts:
      name === "database"
        ? [
            {
              type: "volume",
              store: "applied_state_db",
              target: PortablePath.make("/var/lib/postgresql/data"),
              readOnly: false,
            },
          ]
        : [],
    endpoints:
      name === "web"
        ? [
            {
              kind: "published",
              port: 3000,
              protocol: "http",
              name: "http",
              publication: { bindAddress: "127.0.0.1", hostPort: 3000 },
            },
          ]
        : [{ kind: "internal", port: 5432, protocol: "tcp", name: "database" }],
    dependsOn:
      name === "web"
        ? [{ service: ServiceName.make("database"), condition: "service_started", required: true }]
        : [],
  });

const web = servicePlan("web");
const database = servicePlan("database");
const plan = makeAppliedAppPlanFixture({
  id: AppId.make("applied-state"),
  name: "applied-state",
  slug: "applied-state",
  root: AbsolutePath.make("/tmp/lando-applied-state-app"),
  provider: providerId,
  services: { [web.name]: web, [database.name]: database },
  stores: [{ name: "applied_state_db", scope: "app", kind: "data" }],
  primaryService: undefined,
});

const proxyUrl = "http://proxy-user:proxy-password@proxy.internal:8443";
const proxyPlan: AppliedAppPlan = makeAppliedAppPlanFixture({
  ...plan,
  services: {
    ...plan.services,
    [web.name]: makeServicePlanFixture({ ...web, environment: { HTTPS_PROXY: proxyUrl } }),
  },
  primaryService: plan.primaryService,
});

const withStateDir = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-applied-state-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("provider-lando applied state persistence", () => {
  test("purge leaves applied plans without verifiable storage identity on a stopped managed machine", () =>
    withStateDir(async (dataRoot) => {
      const pluginRoot = makeLandoPaths({ userDataRoot: dataRoot }).pluginStateDir(plugin.name);
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(pluginRoot));
      await Effect.runPromise(persistAppliedPlan(state, plan));
      const prepare = makePrepareUninstallCleanup(
        providerPurgeHooks([plugin]),
        async () => {
          throw Object.assign(new Error("no machine installed"), { code: "ENOENT" });
        },
        "darwin",
        { hostEnv: {} },
      );
      const prepared = await prepare(dataRoot, join(dataRoot, "cache"));
      await expect(prepared.cleanup()).rejects.toThrow("names no engine");
      expect<AppliedAppPlan | undefined>(
        await Effect.runPromise(loadAppliedPlanStrict(state, plan.id)),
      ).toEqual(plan);
    }));
  for (const damage of ["corrupt", "migration", "decode"] as const) {
    for (const operation of ["apply", "reconcile", "stop", "restart", "destroy-supplied"] as const) {
      test(`${operation} refuses ${damage} state before touching the runtime`, async () => {
        await withStateDir(async (stateDir) => {
          const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
          const path = await Effect.runPromise(persistAppliedPlan(state, plan));
          const encoded = Schema.encodeSync(AppliedAppPlan)(plan);
          const bytes =
            damage === "corrupt"
              ? "not json"
              : JSON.stringify({
                  version: damage === "migration" ? 1 : 2,
                  data:
                    damage === "decode"
                      ? {}
                      : {
                          ...encoded,
                          services: {
                            web: {
                              ...encoded.services[web.name],
                              mounts: [
                                {
                                  type: "bind",
                                  source: "/x",
                                  target: "/x",
                                  readOnly: false,
                                  realization: "accelerated",
                                },
                              ],
                            },
                          },
                        },
                });
          await writeFile(path, bytes);
          const requests: string[] = [];
          const provider = await Effect.runPromise(
            makeRuntimeProvider({
              platform: "linux",
              sanitizeAppliedPlan: (value) => value,
              appliedPlanState: state,
              appliedPlanStateDir: stateDir,
              podmanApi: {
                info: Effect.succeed({}),
                ping: Effect.void,
                request: (input) =>
                  Effect.sync(() => {
                    const marker = podmanMarkerResponseFor(input);
                    if (marker !== undefined) return marker;
                    requests.push(input.path);
                    return { status: 204, body: "" };
                  }),
              },
            }),
          );
          const target = { app: plan.id, service: web.name, plan };
          const action =
            operation === "apply" || operation === "reconcile"
              ? provider.apply({ ...plan, events: {} }, { reconcile: operation === "reconcile" })
              : operation === "stop"
                ? provider.bringDown(target, { containers: "stop" })
                : operation === "restart"
                  ? provider.restart(target)
                  : provider.bringDown(target, { containers: "remove", volumes: true });
          const failure = await Effect.runPromise(action.pipe(Effect.flip, Effect.scoped));
          expect(failure).toMatchObject({
            _tag: "ProviderUnavailableError",
            providerId: "lando",
            operation: "applied-state.read",
          });
          expect(failure.remediation).toContain(path);
          expect(requests).toEqual([]);
          expect(await readFile(path, "utf8")).toBe(bytes);
        });
      });
    }
  }
  test("list inspects only applied plans for the requested app", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const first: AppliedAppPlan = makeAppliedAppPlanFixture({
        ...plan,
        id: AppId.make("first-app"),
        name: "first-app",
        slug: "first-app",
        primaryService: plan.primaryService,
      });
      const second: AppliedAppPlan = makeAppliedAppPlanFixture({
        ...plan,
        id: AppId.make("second-app"),
        name: "second-app",
        slug: "second-app",
        primaryService: plan.primaryService,
      });
      await Effect.runPromise(persistAppliedPlan(state, first));
      await Effect.runPromise(persistAppliedPlan(state, second));
      const requests: string[] = [];
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          platform: "linux",
          sanitizeAppliedPlan: (value) => value,
          appliedPlanState: state,
          appliedPlanStateDir: stateDir,
          podmanApi: {
            info: Effect.succeed({}),
            ping: Effect.void,
            request: (input) =>
              Effect.sync(() => {
                requests.push(input.path);
                return { status: 404, body: "" };
              }),
          },
        }),
      );

      const all = await Effect.runPromise(provider.list({}));
      expect(all).toHaveLength(4);
      requests.length = 0;

      const filtered = await Effect.runPromise(provider.list({ app: first.id }));

      expect(filtered.map((row) => row.app)).toEqual([first.id, first.id]);
      expect(requests).toHaveLength(2);
      expect(requests.some((path) => path.includes(String(second.id)))).toBe(false);
    });
  });

  test("appliedPlanPath places each app in the applied-plans namespace", () => {
    expect(appliedPlanPath("/tmp/plugin-state/", plan.id)).toBe(
      "/tmp/plugin-state/applied-plans/applied-state.json",
    );
    expect(appliedPlanPath("/tmp/plugin-state", plan.id)).toBe(
      "/tmp/plugin-state/applied-plans/applied-state.json",
    );
  });

  test("credential-bearing proxy env round-trips across plugin state instances", async () => {
    await withStateDir(async (stateDir) => {
      const stateA = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const stateB = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));

      const written = await Effect.runPromise(persistAppliedPlan(stateA, proxyPlan));
      expect(written).toBe(appliedPlanPath(stateDir, proxyPlan.id));

      const raw = JSON.parse(await readFile(written, "utf8"));
      expect(raw.version).toBe(APPLIED_STATE_VERSION);
      expect(raw.data).toBeDefined();

      const loaded = await Effect.runPromise(loadAppliedPlanStrict(stateB, proxyPlan.id));
      expect(loaded?.services[web.name]?.environment.HTTPS_PROXY).toBe(proxyUrl);
    });
  });

  test("persistAppliedPlan replaces broader permissions with owner-only mode on POSIX", async () => {
    if (process.platform === "win32") return;

    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const path = appliedPlanPath(stateDir, plan.id);
      await Effect.runPromise(persistAppliedPlan(state, plan));
      await chmod(path, 0o644);

      await Effect.runPromise(persistAppliedPlan(state, proxyPlan));

      expect((await stat(path)).mode & 0o777).toBe(0o600);
    });
  });

  test("strict inspection separates missing, readable, and damaged applied receipts", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      expect(await Effect.runPromise(inspectAppliedPlan(state, plan.id))).toEqual({ status: "missing" });
      await Effect.runPromise(persistAppliedPlan(state, plan));
      expect(await Effect.runPromise(inspectAppliedPlan(state, plan.id))).toMatchObject({
        status: "readable",
        plan: { id: plan.id },
      });
      const path = appliedPlanPath(stateDir, plan.id);
      await writeFile(path, "not valid json");
      expect(await Effect.runPromise(inspectAppliedPlan(state, plan.id))).toEqual({
        status: "unreadable",
        path: appliedPlanPath(stateDir, plan.id),
        detail: { coordinate: "envelope", expectedVersion: APPLIED_STATE_VERSION, foundVersion: null },
      });
      await writeFile(path, JSON.stringify({ version: 99, data: {} }));
      expect(await Effect.runPromise(inspectAppliedPlan(state, plan.id))).toEqual({
        status: "newer-version",
        path: appliedPlanPath(stateDir, plan.id),
        storedVersion: 99,
        supportedVersion: APPLIED_STATE_VERSION,
      });
      expect(await Effect.runPromise(inspectAppliedPlan(state, plan.id))).toEqual({
        status: "newer-version",
        path: appliedPlanPath(stateDir, plan.id),
        storedVersion: 99,
        supportedVersion: APPLIED_STATE_VERSION,
      });
    });
  });
  test("file-sync fallback inspection checks applied state and owned Podman volumes", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const volumes = (entries: ReadonlyArray<unknown>) => ({
        request: () => Effect.succeed({ status: 200, body: JSON.stringify({ Volumes: entries }) }),
      });
      const emptyApi = volumes([]);
      expect(await Effect.runPromise(inspectAppliedFileSync(state, emptyApi, plan))).toEqual({
        status: "missing",
      });
      expect(
        await Effect.runPromise(
          inspectAppliedFileSync(state, volumes([{ Name: "applied-state-database-data", Labels: {} }]), plan),
        ),
      ).toEqual({ status: "missing" });
      expect(
        await Effect.runPromise(
          inspectAppliedFileSync(state, volumes([{ Name: "applied-state-old-app-mount", Labels: {} }]), plan),
        ),
      ).toEqual({ status: "unknown" });
      const ownedVolume = {
        Name: "applied-state-web-app-mount",
        Labels: {
          "dev.lando.app": String(plan.id),
          "dev.lando.sync.kind": "volume",
        },
      };
      expect(await Effect.runPromise(inspectAppliedFileSync(state, volumes([ownedVolume]), plan))).toEqual({
        status: "unknown",
      });
      await Effect.runPromise(persistAppliedPlan(state, plan));
      expect(await Effect.runPromise(inspectAppliedFileSync(state, emptyApi, plan))).toEqual({
        status: "ordinary",
      });
      expect(await Effect.runPromise(inspectAppliedFileSync(state, volumes([ownedVolume]), plan))).toEqual({
        status: "unknown",
      });
      const expectedNameWithoutOwner = { Name: "applied-state-web-app-mount", Labels: {} };
      expect(
        await Effect.runPromise(inspectAppliedFileSync(state, volumes([expectedNameWithoutOwner]), plan)),
      ).toEqual({ status: "unknown" });
      await writeFile(appliedPlanPath(stateDir, plan.id), "not valid json");
      expect(await Effect.runPromise(inspectAppliedFileSync(state, emptyApi, plan))).toEqual({
        status: "unknown",
      });
    });
  });
  test("file-sync inspection fails closed on foreign names, API errors, and malformed responses", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const planned: AppliedAppPlan = makeAppliedAppPlanFixture({
        ...plan,
        services: {
          ...plan.services,
          [web.name]: makeServicePlanFixture({
            ...web,
            mounts: [
              {
                type: "bind",
                role: "app",
                source: plan.root,
                target: PortablePath.make("/app"),
                readOnly: false,
                realization: "accelerated",
                excludes: [],
                includes: [],
                mountKey: "app-mount",
              },
            ],
          }),
        },
        fileSync: [
          {
            engineId: "mutagen",
            session: {
              app: { kind: "user", id: plan.id, root: plan.root },
              service: web.name,
              mountKey: "app-mount",
              source: plan.root,
              target: {
                _tag: "volume",
                name: "applied-state-web-app-mount",
                path: PortablePath.make("/app"),
              },
              mode: "two-way-safe",
              excludes: [".git"],
            },
          },
        ],
        primaryService: plan.primaryService,
      });
      const foreign = { Name: "applied-state-web-app-mount", Labels: { "dev.lando.app": "other" } };
      const foreignApi = {
        request: () => Effect.succeed({ status: 200, body: JSON.stringify({ Volumes: [foreign] }) }),
      };
      expect(await Effect.runPromise(inspectAppliedFileSync(state, foreignApi, planned))).toEqual({
        status: "unknown",
      });
      const failedApi = {
        request: () =>
          Effect.fail(
            new ProviderUnavailableError({
              providerId: "lando",
              operation: "listVolumes",
              message: "offline",
              remediation: "Install or start the `lando` provider and confirm it can perform `listVolumes`.",
            }),
          ),
      };
      expect(await Effect.runPromise(inspectAppliedFileSync(state, failedApi, planned))).toEqual({
        status: "unknown",
      });
      const malformedApi = { request: () => Effect.succeed({ status: 200, body: "{}" }) };
      expect(await Effect.runPromise(inspectAppliedFileSync(state, malformedApi, planned))).toEqual({
        status: "unknown",
      });
      await Effect.runPromise(persistAppliedPlan(state, planned));
      const emptyApi = {
        request: () => Effect.succeed({ status: 200, body: JSON.stringify({ Volumes: [] }) }),
      };
      expect(await Effect.runPromise(inspectAppliedFileSync(state, emptyApi, plan))).toMatchObject({
        status: "accelerated",
        engineId: planned.fileSync[0]?.engineId,
        sessions: [planned.fileSync[0]?.session],
      });
      await Effect.runPromise(persistAppliedPlan(state, { ...planned, fileSync: [] }));
      expect(await Effect.runPromise(inspectAppliedFileSync(state, emptyApi, plan))).toEqual({
        status: "unknown",
      });
    });
  });
  test("strict load returns undefined when the file is missing", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const loaded = await Effect.runPromise(loadAppliedPlanStrict(state, AppId.make("missing-app")));
      expect(loaded).toBeUndefined();
    });
  });

  test("strict load diagnoses newer state without modifying the file", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const path = appliedPlanPath(stateDir, plan.id);
      await Effect.runPromise(persistAppliedPlan(state, plan));
      const original = JSON.parse(await readFile(path, "utf8"));
      const bytes = JSON.stringify({ ...original, version: 99 });
      await writeFile(path, bytes);

      const failure = await Effect.runPromise(Effect.flip(loadAppliedPlanStrict(state, plan.id)));
      expect(failure).toMatchObject({
        _tag: "AppliedStateVersionError",
        operation: "applied-state.read",
        providerId: "lando",
        appId: plan.id,
        path,
        scope: "app",
        storedVersion: 99,
        supportedVersion: APPLIED_STATE_VERSION,
      });
      expect(failure.remediation).not.toContain("move it aside");
      expect(await readFile(path, "utf8")).toBe(bytes);
    });
  });

  test("strict load diagnoses a corrupt file", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const path = appliedPlanPath(stateDir, plan.id);
      await Effect.runPromise(persistAppliedPlan(state, plan));
      await writeFile(path, "not valid json");

      const failure = await Effect.runPromise(Effect.flip(loadAppliedPlanStrict(state, plan.id)));
      expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", details: { path } });
    });
  });

  test("removeAppliedPlan deletes the file and is a no-op when already missing", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      await Effect.runPromise(persistAppliedPlan(state, plan));
      await Effect.runPromise(removeAppliedPlan(state, plan.id));
      expect(await Effect.runPromise(loadAppliedPlanStrict(state, plan.id))).toBeUndefined();

      await Effect.runPromise(removeAppliedPlan(state, plan.id));
    });
  });

  test("listAppliedPlans returns empty when the namespace directory is missing", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      expect(await Effect.runPromise(listAppliedPlans(state, stateDir))).toEqual({
        plans: [],
        unreadable: [],
      });
    });
  });

  test("listAppliedPlans fails when the applied-state namespace cannot be read", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      await writeFile(join(stateDir, "applied-plans"), "not a directory");

      const result = await Effect.runPromiseExit(listAppliedPlans(state, stateDir));

      expect(result._tag).toBe("Failure");
      expect(String(result)).toContain("ProviderUnavailableError");
    });
  });

  test("listAppliedPlans enumerates persisted plans including the global app", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const globalPlan: AppliedAppPlan = makeAppliedAppPlanFixture({
        ...plan,
        id: AppId.make("global"),
        name: "global",
        slug: "global",
        primaryService: plan.primaryService,
      });
      await Effect.runPromise(persistAppliedPlan(state, plan));
      await Effect.runPromise(persistAppliedPlan(state, globalPlan));

      const listed = await Effect.runPromise(listAppliedPlans(state, stateDir));
      const ids = listed.plans.map((item) => String(item.id)).sort();
      expect(ids).toEqual(["applied-state", "global"]);
    });
  });
});
