import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLIED_STATE_VERSION } from "@lando/container-runtime/applied-state";
import { makePluginStateStore as makePluginStateStoreWithAccess } from "@lando/engine/plugins/context-state";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import type { PluginStateBucketSpec, PluginStateStore } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  AppliedAppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  planAppIdentity,
} from "@lando/sdk/schema";
import { makeStateStore as makeStateStoreUsing } from "@lando/state-store/service";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { makeRuntimeProvider } from "../src/index.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const makeStateStore = () => makeStateStoreUsing({ privateFileAccess: ownerOnlyFileAccess });
const makePluginStateStore = (
  store: Parameters<typeof makePluginStateStoreWithAccess>[0],
  root: Parameters<typeof makePluginStateStoreWithAccess>[1],
) => makePluginStateStoreWithAccess(store, root, ownerOnlyFileAccess);

const withFailingRemove = (state: PluginStateStore): PluginStateStore => ({
  open: <A, I>(spec: PluginStateBucketSpec<A, I>) =>
    state.open(spec).pipe(
      Effect.map((bucket) => ({
        ...bucket,
        remove: Effect.fail(
          new StateStoreError({
            reason: "io",
            operation: "remove",
            path: String(bucket.path),
            remediation: "Injected bucket remove failure for applied-state fixture.",
          }),
        ),
      })),
    ),
  withLock: state.withLock,
});

import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import {
  appliedPlanPath,
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  removeAppliedPlan,
} from "../src/applied-state.ts";

const providerId = ProviderId.make("docker");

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

/** Historical applied envelopes used `_tag` / filter `type`; rewrite current encode for pre-v8 fixtures. */
const withLegacyNetworkKeys = (encoded: unknown): unknown => {
  const data = structuredClone(encoded) as {
    services: Record<string, { endpoints?: ReadonlyArray<Record<string, unknown>> }>;
    routes: Array<{ filters?: ReadonlyArray<Record<string, unknown>> }>;
  };
  for (const [name, service] of Object.entries(data.services)) {
    data.services[name] = {
      ...service,
      endpoints: (service.endpoints ?? []).map((endpoint) => {
        if (!Object.hasOwn(endpoint, "kind") || Object.hasOwn(endpoint, "_tag")) return endpoint;
        const { kind, ...rest } = endpoint;
        return { ...rest, _tag: kind };
      }),
    };
  }
  data.routes = data.routes.map((route) => {
    if (route.filters === undefined) return route;
    return {
      ...route,
      filters: route.filters.map((filter) => {
        if (!Object.hasOwn(filter, "kind") || Object.hasOwn(filter, "type")) return filter;
        const { kind, ...rest } = filter;
        return { ...rest, type: kind };
      }),
    };
  });
  return data;
};

const withStateDir = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "docker-applied-state-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("provider-docker applied state persistence", () => {
  test.each([true, false, undefined, "off", "invalid"])(
    "loads v2 init %s without losing ownership or corrupt source bytes",
    async (init) => {
      // Given
      await withStateDir(async (root) => {
        const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(root));
        const path = await Effect.runPromise(persistAppliedPlan(state, plan));
        const encoded = withLegacyNetworkKeys(Schema.encodeSync(AppliedAppPlan)(plan)) as {
          services: Record<string, Record<string, unknown> & { extensions?: Record<string, unknown> }>;
          [key: string]: unknown;
        };
        const bytes = JSON.stringify({
          version: 2,
          data: {
            ...encoded,
            services: {
              ...encoded.services,
              web: {
                ...encoded.services[web.name],
                extensions: {
                  compose: {
                    ...(init === undefined ? {} : { init }),
                  },
                },
              },
            },
          },
        });
        await writeFile(path, bytes);
        // When
        const result = await Effect.runPromise(loadAppliedPlanStrict(state, plan.id).pipe(Effect.result));
        // Then
        if (init === "invalid") {
          expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
          expect(await readFile(path, "utf8")).toBe(bytes);
        } else {
          const loaded = result._tag === "Success" ? result.success : undefined;
          if (loaded === undefined) throw new Error("missing migrated plan");
          expect(loaded.services[web.name]?.init).toBe(init === "off" ? false : init);
          expect(loaded.services[web.name]?.extensions.compose).not.toHaveProperty("init");
          expect(planAppIdentity(loaded)).toEqual(planAppIdentity(plan));
        }
      });
    },
  );
  for (const damage of ["corrupt", "migration", "decode"] as const) {
    for (const operation of [
      "apply",
      "reconcile",
      "stop",
      "stop-supplied",
      "restart",
      "destroy",
      "destroy-supplied",
    ] as const) {
      test(`${operation} refuses ${damage} state after a successful cached read`, async () => {
        await withStateDir(async (stateDir) => {
          const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
          const path = await Effect.runPromise(persistAppliedPlan(state, plan));
          const requests: string[] = [];
          const provider = await Effect.runPromise(
            makeRuntimeProvider({
              platform: "linux",
              env: {},
              appliedPlanState: state,
              appliedPlanStateDir: stateDir,
              dockerApi: {
                info: Effect.succeed({ ID: "fixture-docker" }),
                request: (input) =>
                  Effect.sync(() => {
                    requests.push(input.path);
                    return { status: 204, body: "" };
                  }),
              },
            }),
          );
          await Effect.runPromise(provider.restart({ app: plan.id, service: web.name, plan }));
          requests.length = 0;
          const encoded = Schema.encodeSync(AppliedAppPlan)(plan);
          const bytes =
            damage === "corrupt"
              ? "not json"
              : JSON.stringify({
                  version: damage === "migration" ? 1 : 2,
                  data:
                    damage === "decode"
                      ? { ...encoded, services: "invalid" }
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
          const target = { app: plan.id, service: web.name };
          const desiredPlan = { ...plan, events: {} };
          const action =
            operation === "apply" || operation === "reconcile"
              ? provider.apply(desiredPlan, { reconcile: operation === "reconcile" })
              : operation === "stop"
                ? provider.bringDown({ app: plan.id }, { containers: "stop" })
                : operation === "stop-supplied"
                  ? provider.bringDown({ app: plan.id, plan }, { containers: "stop" })
                  : operation === "restart"
                    ? provider.restart({ ...target, plan })
                    : provider.bringDown(
                        { app: plan.id, ...(operation === "destroy-supplied" ? { plan } : {}) },
                        { containers: "remove", volumes: true },
                      );
          const failure = await Effect.runPromise(action.pipe(Effect.flip, Effect.scoped));
          expect(failure).toBeInstanceOf(ProviderUnavailableError);
          expect(failure).toMatchObject({ providerId: "docker", operation: "applied-state.read" });
          expect(failure.remediation).toContain(path);
          expect(failure.remediation).toContain("unflushed accelerated sync changes may be lost");
          expect(requests).toEqual([]);
          expect(await readFile(path, "utf8")).toBe(bytes);
        });
      });
    }
    test(`observation tolerates ${damage} while inventory reports its app and path`, async () => {
      await withStateDir(async (stateDir) => {
        const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
        const path = await Effect.runPromise(persistAppliedPlan(state, plan));
        await writeFile(
          path,
          damage === "corrupt"
            ? "not json"
            : JSON.stringify({ version: damage === "migration" ? 99 : 2, data: {} }),
        );
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            platform: "linux",
            env: {},
            appliedPlanState: state,
            appliedPlanStateDir: stateDir,
            dockerApi: {
              info: Effect.succeed({ ID: "fixture-docker" }),
              request: () => Effect.succeed({ status: 200, body: "[]" }),
            },
          }),
        );
        expect(await Effect.runPromise(provider.appliedPlans ?? Effect.die("missing inventory"))).toEqual([]);
        expect(await Effect.runPromise(provider.list({ includeUnplanned: true }))).toEqual([]);
        const expectedUnreadable =
          damage === "migration"
            ? {
                appId: plan.id,
                path,
                reason: "newer-version" as const,
                storedVersion: 99,
                supportedVersion: APPLIED_STATE_VERSION,
              }
            : { appId: plan.id, path, reason: "unreadable" as const };
        expect(await Effect.runPromise(listAppliedPlans(state, stateDir))).toEqual({
          plans: [],
          unreadable: [expectedUnreadable],
        });
      });
    });
  }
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

  test("strict load returns undefined when the file is missing", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const loaded = await Effect.runPromise(loadAppliedPlanStrict(state, AppId.make("missing-app")));
      expect(loaded).toBeUndefined();
    });
  });

  test("strict load diagnoses a newer version header", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const path = appliedPlanPath(stateDir, plan.id);
      await Effect.runPromise(persistAppliedPlan(state, plan));
      const original = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...original, version: 99 }));

      const failure = await Effect.runPromise(Effect.flip(loadAppliedPlanStrict(state, plan.id)));
      expect(failure).toMatchObject({ _tag: "AppliedStateVersionError", path, storedVersion: 99 });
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

  test("removeAppliedPlan propagates state-store failures and retains the plan", async () => {
    await withStateDir(async (stateDir) => {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      await Effect.runPromise(persistAppliedPlan(state, plan));

      const exit = await Effect.runPromiseExit(removeAppliedPlan(withFailingRemove(state), plan.id));

      expect(exit._tag).toBe("Failure");
      const failure = Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
        : undefined;
      expect(failure).toBeInstanceOf(ProviderUnavailableError);
      expect(failure?.operation).toBe("applied-state.remove");
      expect(failure?.cause).toBeInstanceOf(StateStoreError);
      expect(failure?.cause).toMatchObject({
        reason: "io",
        operation: "remove",
        path: appliedPlanPath(stateDir, plan.id),
      });
      expect<AppliedAppPlan | undefined>(
        await Effect.runPromise(loadAppliedPlanStrict(state, plan.id)),
      ).toEqual(plan);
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
