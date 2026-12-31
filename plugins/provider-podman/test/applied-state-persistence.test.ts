import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLIED_STATE_VERSION } from "@lando/container-runtime/applied-state";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import type { PluginStateBucketSpec, PluginStateStore } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  AppliedAppPlan,
  ProviderId,
  ServiceName,
  planAppIdentity,
} from "@lando/sdk/schema";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Cause, Effect, Exit, Option, Schema, Stream } from "effect";
import {
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  removeAppliedPlan,
} from "../src/applied-state.ts";
import { makeRuntimeProvider } from "../src/index.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { podmanMarkerResponseFor, seededPodmanEngine } from "./provider-fixture.ts";

const providerId = ProviderId.make("podman");
const serviceName = ServiceName.make("web");
const proxyUrl = "http://proxy-user:proxy-password@proxy.internal:8443";

const planFor = (id: string, proxy?: string): AppliedAppPlan => {
  const appId = AppId.make(id);
  return makeAppliedAppPlanFixture({
    id: appId,
    name: id,
    slug: id,
    root: AbsolutePath.make(`/tmp/${id}`),
    provider: providerId,
    services: {
      [serviceName]: makeServicePlanFixture({
        name: serviceName,
        type: "node",
        provider: providerId,
        artifact: { kind: "ref", ref: "node:22-alpine" },
        command: ["node", "server.js"],
        environment: proxy === undefined ? {} : { HTTPS_PROXY: proxy },
      }),
    },
  });
};

const withStateRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-provider-podman-applied-state-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const stateFor = (root: string) =>
  makePluginStateStore(
    makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
    AbsolutePath.make(root),
    ownerOnlyFileAccess,
  );

const withFailingMutate = (state: PluginStateStore): PluginStateStore => ({
  open: <A, I>(spec: PluginStateBucketSpec<A, I>) =>
    state.open(spec).pipe(
      Effect.map((bucket) => ({
        ...bucket,
        mutate: <_B, E, R>(_body: (current: A | null) => Effect.Effect<unknown, E, R>) =>
          Effect.fail(
            new StateStoreError({
              reason: "io",
              operation: "mutate",
              path: String(bucket.path),
              remediation: "Injected mutate failure for podman applied-state fixture.",
            }),
          ),
      })),
    ),
  withLock: state.withLock,
});

describe("provider-podman applied state", () => {
  test.each([true, false, undefined, "off", "invalid"])(
    "loads v2 init %s atomically without losing ownership",
    async (init) => {
      // Given
      await withStateRoot(async (root) => {
        const state = stateFor(root);
        const plan = planFor("init-migration");
        const sibling = planFor("sibling");
        const path = await Effect.runPromise(persistAppliedPlan(state, plan));
        const encoded = Schema.encodeSync(AppliedAppPlan)(plan);
        const bytes = JSON.stringify({
          version: 2,
          data: {
            [sibling.id]: Schema.encodeSync(AppliedAppPlan)(sibling),
            [plan.id]: {
              ...encoded,
              services: {
                web: {
                  ...encoded.services[serviceName],
                  extensions: {
                    compose: {
                      ...(init === undefined ? {} : { init }),
                    },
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
          expect(loaded.services[serviceName]?.init).toBe(init === "off" ? false : init);
          expect(loaded.services[serviceName]?.extensions.compose).not.toHaveProperty("init");
          expect(planAppIdentity(loaded)).toEqual(planAppIdentity(plan));
          const peer = await Effect.runPromise(loadAppliedPlanStrict(state, sibling.id));
          expect(peer?.root).toBe(sibling.root);
        }
      });
    },
  );
  for (const damage of ["corrupt", "migration", "decode", "bad-member"] as const) {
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
        await withStateRoot(async (root) => {
          const state = stateFor(root);
          const plan = {
            ...planFor("guarded-app"),
            engineIdentity: await Effect.runPromise(seededPodmanEngine()),
          };
          const path = await Effect.runPromise(persistAppliedPlan(state, plan));
          const requests: string[] = [];
          const provider = await Effect.runPromise(
            makeRuntimeProvider({
              platform: "linux",
              env: {},
              conflictDetector: () => Effect.void,
              appliedPlanState: state,
              podmanApi: {
                ping: Effect.void,
                info: Effect.succeed({ version: { Version: "6.0.0" } }),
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
          await Effect.runPromise(provider.restart({ app: plan.id, service: serviceName, plan }));
          requests.length = 0;
          const encoded = Schema.encodeSync(AppliedAppPlan)(plan);
          const broken = {
            ...encoded,
            services: {
              web: {
                ...encoded.services[serviceName],
                mounts: [
                  { type: "bind", source: "/x", target: "/x", readOnly: false, realization: "accelerated" },
                ],
              },
            },
          };
          const bytes =
            damage === "corrupt"
              ? "not json"
              : JSON.stringify({
                  version: damage === "migration" || damage === "bad-member" ? 1 : 2,
                  data:
                    damage === "bad-member"
                      ? { [plan.id]: encoded, broken }
                      : { [plan.id]: damage === "decode" ? { ...encoded, services: "invalid" } : broken },
                });
          await writeFile(path, bytes);
          const target = { app: plan.id, service: serviceName };
          const action =
            operation === "apply" || operation === "reconcile"
              ? provider.apply({ ...plan, events: {} }, { reconcile: operation === "reconcile" })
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
          expect(failure).toMatchObject({ providerId: "podman", operation: "applied-state.read" });
          expect(failure.remediation).toContain(path);
          expect(failure.message).toContain("state for several apps");
          expect(requests).toEqual([]);
          expect(await readFile(path, "utf8")).toBe(bytes);
        });
      });
    }
    test(`observation tolerates ${damage} while inventory reports the protected record`, async () => {
      await withStateRoot(async (root) => {
        const state = stateFor(root);
        const plan = planFor("guarded-app");
        const path = await Effect.runPromise(persistAppliedPlan(state, plan));
        const encoded = Schema.encodeSync(AppliedAppPlan)(plan);
        await writeFile(
          path,
          damage === "corrupt"
            ? "not json"
            : JSON.stringify({
                version: damage === "migration" || damage === "bad-member" ? 1 : 2,
                data: { [plan.id]: encoded, broken: {} },
              }),
        );
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            platform: "linux",
            env: {},
            conflictDetector: () => Effect.void,
            appliedPlanState: state,
            podmanApi: {
              ping: Effect.void,
              info: Effect.succeed({ version: { Version: "6.0.0" } }),
              request: () => Effect.succeed({ status: 200, body: "[]" }),
            },
          }),
        );
        expect(await Effect.runPromise(provider.appliedPlans ?? Effect.die("missing inventory"))).toEqual([]);
        expect(await Effect.runPromise(provider.list({ includeUnplanned: true }))).toEqual([]);
        expect(await Effect.runPromise(listAppliedPlans(state))).toEqual({
          plans: [],
          unreadable: [{ path, reason: "unreadable" }],
        });
      });
    });
  }

  test.each([false, true])(
    "logs refuse unreadable applied state even with supplied plan=%s",
    async (supplied) => {
      await withStateRoot(async (root) => {
        const state = stateFor(root);
        const plan = planFor("log-app");
        const path = await Effect.runPromise(persistAppliedPlan(state, plan));
        await writeFile(path, "not json");
        const streams: string[] = [];
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            platform: "linux",
            env: {},
            conflictDetector: () => Effect.void,
            appliedPlanState: state,
            podmanApi: {
              ping: Effect.void,
              info: Effect.succeed({ version: { Version: "6.0.0" } }),
              request: () =>
                Effect.succeed({
                  status: 200,
                  body: JSON.stringify([
                    {
                      Id: "observed-log-container",
                      Labels: { "dev.lando.app": plan.id, "dev.lando.service": serviceName },
                    },
                  ]),
                }),
              stream: (input) => {
                streams.push(input.path);
                return Stream.empty;
              },
            },
          }),
        );
        const failure = await Effect.runPromise(
          Stream.runCollect(
            provider.logs(
              { app: plan.id, service: serviceName, ...(supplied ? { plan } : {}) },
              { follow: false },
            ),
          ).pipe(Effect.result),
        );
        expect(failure).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ProviderUnavailableError", operation: "applied-state.read" },
        });
        expect(streams).toEqual([]);
      });
    },
  );
  test("credential-bearing proxy env round-trips across fresh stores", async () => {
    await withStateRoot(async (root) => {
      const plan = planFor("proxy-app", proxyUrl);

      const path = await Effect.runPromise(persistAppliedPlan(stateFor(root), plan));
      const loaded = await Effect.runPromise(loadAppliedPlanStrict(stateFor(root), plan.id));

      expect(path).toBe(join(root, "applied-plans.json"));
      expect(loaded?.services[serviceName]?.environment.HTTPS_PROXY).toBe(proxyUrl);
    });
  });

  test("replacement corrects broader permissions to owner-only mode on POSIX", async () => {
    if (process.platform === "win32") return;

    await withStateRoot(async (root) => {
      const state = stateFor(root);
      const plan = planFor("mode-app");
      const path = await Effect.runPromise(persistAppliedPlan(state, plan));
      await chmod(path, 0o644);

      await Effect.runPromise(persistAppliedPlan(state, planFor("mode-app", proxyUrl)));

      expect((await stat(path)).mode & 0o777).toBe(0o600);
    });
  });

  test("list inspects only applied plans for the requested app", async () => {
    await withStateRoot(async (root) => {
      const state = stateFor(root);
      const first = planFor("first-app");
      const second = planFor("second-app");
      await Effect.runPromise(persistAppliedPlan(state, first));
      await Effect.runPromise(persistAppliedPlan(state, second));
      const requests: string[] = [];
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          platform: "linux",
          env: {},
          conflictDetector: () => Effect.void,
          appliedPlanState: state,
          podmanApi: {
            ping: Effect.void,
            info: Effect.succeed({ version: { Version: "6.0.0" } }),
            request: (input) =>
              Effect.sync(() => {
                requests.push(input.path);
                return { status: 404, body: "" };
              }),
          },
        }),
      );

      const all = await Effect.runPromise(provider.list({}));
      expect(all).toHaveLength(2);
      requests.length = 0;

      const filtered = await Effect.runPromise(provider.list({ app: first.id }));

      expect(filtered.map((row) => row.app)).toEqual([first.id]);
      expect(requests).toHaveLength(1);
      expect(requests.some((path) => path.includes(String(second.id)))).toBe(false);
    });
  });

  test("one collection preserves multiple apps and removes only the selected app", async () => {
    await withStateRoot(async (root) => {
      const state = stateFor(root);
      const first = planFor("first-app");
      const second = planFor("second-app");
      await Effect.runPromise(persistAppliedPlan(state, first));
      await Effect.runPromise(persistAppliedPlan(state, second));

      await Effect.runPromise(removeAppliedPlan(state, first.id));

      const plans = await Effect.runPromise(listAppliedPlans(state));
      expect(plans.plans.map((plan) => plan.id)).toEqual([second.id]);
      expect(await Effect.runPromise(loadAppliedPlanStrict(state, first.id))).toBeUndefined();
    });
  });

  test("removeAppliedPlan propagates state-store failures and retains the plan", async () => {
    await withStateRoot(async (root) => {
      const state = stateFor(root);
      const plan = planFor("retained-app");
      await Effect.runPromise(persistAppliedPlan(state, plan));

      const exit = await Effect.runPromiseExit(removeAppliedPlan(withFailingMutate(state), plan.id));

      expect(exit._tag).toBe("Failure");
      const failure = Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
        : undefined;
      expect(failure).toBeInstanceOf(ProviderUnavailableError);
      expect(failure?.operation).toBe("applied-state.remove");
      expect(failure?.cause).toBeInstanceOf(StateStoreError);
      expect((failure?.cause as StateStoreError | undefined)?.operation).toBe("mutate");
      expect<AppliedAppPlan | undefined>(
        await Effect.runPromise(loadAppliedPlanStrict(state, plan.id)),
      ).toEqual(plan);
    });
  });

  test("strict load diagnoses corrupt collection contents", async () => {
    await withStateRoot(async (root) => {
      const state = stateFor(root);
      const plan = planFor("corrupt-app");
      const path = await Effect.runPromise(persistAppliedPlan(state, plan));
      await writeFile(path, "not valid json");

      const failure = await Effect.runPromise(Effect.flip(loadAppliedPlanStrict(state, plan.id)));
      expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", details: { path } });
      expect(await Effect.runPromise(listAppliedPlans(state))).toEqual({
        plans: [],
        unreadable: [{ path, reason: "unreadable" }],
      });
    });
  });

  test("strict load diagnoses a newer collection version", async () => {
    await withStateRoot(async (root) => {
      const state = stateFor(root);
      const plan = planFor("version-app");
      const path = await Effect.runPromise(persistAppliedPlan(state, plan));
      const envelope = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...envelope, version: 99 }));

      const failure = await Effect.runPromise(Effect.flip(loadAppliedPlanStrict(state, plan.id)));
      expect(failure).toMatchObject({
        _tag: "AppliedStateVersionError",
        path,
        scope: "provider",
        storedVersion: 99,
      });
      expect(await Effect.runPromise(listAppliedPlans(state))).toEqual({
        plans: [],
        unreadable: [
          {
            path,
            reason: "newer-version",
            storedVersion: 99,
            supportedVersion: APPLIED_STATE_VERSION,
          },
        ],
      });
    });
  });

  test("listAppliedPlans reports when the applied-state collection cannot be read", async () => {
    await withStateRoot(async (root) => {
      await mkdir(join(root, "applied-plans.json"));

      const result = await Effect.runPromise(listAppliedPlans(stateFor(root)));

      expect(result).toEqual({
        plans: [],
        unreadable: [{ path: join(root, "applied-plans.json"), reason: "unreadable" }],
      });
    });
  });
});
