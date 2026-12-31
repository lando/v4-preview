import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePluginStateStore as makePluginStateStoreWithAccess } from "@lando/engine/plugins/context-state";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { loadAppliedPlanStrict, makeRuntimeProvider, persistAppliedPlan } from "@lando/provider-lando";
import { ProviderUnavailableError, ServiceNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import type { ListFilter } from "@lando/sdk/services";
import { makeStateStore as makeStateStoreUsing } from "@lando/state-store/service";
import { Cause, Effect, Exit } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { podmanMarkerResponse } from "./provider-fixture.ts";

const makeStateStore = () => makeStateStoreUsing({ privateFileAccess: ownerOnlyFileAccess });
const makePluginStateStore = (
  store: Parameters<typeof makePluginStateStoreWithAccess>[0],
  root: Parameters<typeof makePluginStateStoreWithAccess>[1],
) => makePluginStateStoreWithAccess(store, root, ownerOnlyFileAccess);

import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";

const providerId = ProviderId.make("lando");
const appId = AppId.make("lifecycle-app");
const serviceName = ServiceName.make("web");
const containerName = "lando-lifecycle-app--web";
const lifecycleActions = ["restart"] as const;

const service: ServicePlan = makeServicePlanFixture({
  name: serviceName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
});

const plan: AppPlan = makeAppPlanFixture({
  id: appId,
  name: "Lifecycle App",
  slug: "lifecycle-app",
  root: AbsolutePath.make("/tmp/lifecycle-app"),
  provider: providerId,
  services: { [serviceName]: service },
});

const target = { app: appId, service: serviceName, plan };
const missingPlanTarget = { app: appId, service: serviceName };

const markerPath = "/volumes/lando-storage-identity-v1";
const makeFakeApi = (
  response: EngineHttpResponse,
  inspectedPlan: AppPlan = plan,
  readMarker: () => EngineHttpResponse = podmanMarkerResponse,
) => {
  const calls: EngineHttpRequest[] = [];
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.void,
    request: (input) => {
      calls.push(input);
      if (input.method === "GET" && input.path === markerPath) return Effect.succeed(readMarker());
      if (input.method === "GET" && input.path.startsWith("/containers/json?")) {
        return Effect.succeed({
          status: 200,
          body: JSON.stringify(
            Object.values(inspectedPlan.services).map((service) => {
              const name = landoServiceContainerName(inspectedPlan.slug, service.name);
              return {
                Id: `${name}-id`,
                Names: [`/${name}`],
                State: "running",
                Labels: {
                  "dev.lando.app": inspectedPlan.id,
                  "dev.lando.app-root": inspectedPlan.root,
                  "dev.lando.service": service.name,
                },
              };
            }),
          ),
        });
      }
      if (input.method === "GET" && input.path.startsWith("/containers/")) {
        const reference = decodeURIComponent(input.path.slice("/containers/".length).split("/")[0] ?? "");
        const service = Object.values(inspectedPlan.services).find((service) => {
          const name = landoServiceContainerName(inspectedPlan.slug, service.name);
          return reference === name || reference === `${name}-id`;
        });
        return Effect.succeed(
          service === undefined
            ? { status: 404, body: "{}" }
            : {
                status: 200,
                body: JSON.stringify({
                  Id: `${landoServiceContainerName(inspectedPlan.slug, service.name)}-id`,
                  Config: {
                    Labels: {
                      "dev.lando.app": inspectedPlan.id,
                      "dev.lando.app-root": inspectedPlan.root,
                      "dev.lando.service": service.name,
                    },
                  },
                }),
              },
        );
      }
      if (input.method === "GET" && input.path.startsWith("/networks/")) {
        return Effect.succeed({ status: 404, body: "{}" });
      }
      return Effect.succeed(response);
    },
  };
  return { api, calls };
};

const makeProvider = (api: PodmanApiClient) =>
  Effect.runPromise(
    makeRuntimeProvider({
      podmanApi: api,
      sanitizeAppliedPlan: stripHostProxyRunLando,
      platform: "linux",
    }),
  );

const hasStringTag = (value: object): value is { readonly _tag: string } =>
  typeof Reflect.get(value, "_tag") === "string";

const typedFailure = (exit: Exit.Exit<unknown, unknown>): { readonly _tag: string } => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) {
    throw new Error("expected a typed failure");
  }
  const failure = Cause.findErrorOption(exit.cause);
  expect(failure._tag).toBe("Some");
  if (failure._tag !== "Some") {
    throw new Error("expected a typed failure");
  }
  const value = failure.value;
  if (typeof value !== "object" || value === null || !hasStringTag(value)) {
    throw new Error("expected a tagged failure");
  }
  return value;
};

describe("provider-lando service lifecycle", () => {
  test.each([
    { filter: {}, ids: ["planned"] },
    { filter: { includeUnplanned: false }, ids: ["planned"] },
    { filter: { includeUnplanned: true }, ids: ["planned", "untracked-planned-app", "orphan"] },
    {
      filter: { includeUnplanned: true, includeScratch: true },
      ids: ["planned", "untracked-planned-app", "orphan", "scratch"],
    },
    { filter: { includeUnplanned: true, app: AppId.make("orphan") }, ids: ["orphan"] },
    { filter: { includeUnplanned: true, app: AppId.make("scratch") }, ids: [] },
  ] satisfies ReadonlyArray<{ readonly filter: ListFilter; readonly ids: ReadonlyArray<string> }>)(
    "lists only opted-in unplanned containers: $filter",
    async ({ filter, ids }) => {
      const directory = await mkdtemp(join(tmpdir(), "lando-list-unplanned-"));
      try {
        const store = makePluginStateStore(makeStateStore(), AbsolutePath.make(directory));
        await Effect.runPromise(persistAppliedPlan(store, plan));
        const calls: EngineHttpRequest[] = [];
        const api: PodmanApiClient = {
          info: Effect.succeed({}),
          ping: Effect.void,
          request: (input) => {
            calls.push(input);
            return Effect.succeed({
              status: 200,
              body: JSON.stringify(
                input.path.startsWith("/containers/json?")
                  ? [
                      {
                        Id: "planned",
                        State: "running",
                        Labels: {
                          "dev.lando.app": appId,
                          "dev.lando.service": "web",
                          "dev.lando.app-root": "/relabeled",
                        },
                      },
                      {
                        Id: "untracked-planned-app",
                        State: "running",
                        Labels: { "dev.lando.app": appId, "dev.lando.service": "extra" },
                      },
                      {
                        Id: "orphan",
                        State: "running",
                        Labels: { "dev.lando.app": "orphan", "dev.lando.service": "db" },
                      },
                      {
                        Id: "scratch",
                        State: "running",
                        Labels: {
                          "dev.lando.app": "scratch",
                          "dev.lando.service": "db",
                          "dev.lando.scratch": "TRUE",
                        },
                      },
                    ]
                  : {
                      Id: "planned",
                      State: { Running: true },
                      Config: {
                        Labels: {
                          "dev.lando.app": appId,
                          "dev.lando.app-root": plan.root,
                          "dev.lando.service": "web",
                        },
                      },
                    },
              ),
            });
          },
        };
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            podmanApi: api,
            appliedPlanState: store,
            appliedPlanStateDir: directory,
            platform: "linux",
            sanitizeAppliedPlan: stripHostProxyRunLando,
          }),
        );
        const result = await Effect.runPromise(provider.list(filter));
        expect(result.map((snapshot) => snapshot.containerId)).toEqual(ids);
        const plannedRoot = result.find((snapshot) => snapshot.containerId === "planned")?.appRoot;
        if (ids.includes("planned")) {
          expect(plannedRoot === "/relabeled").toBe(filter.includeUnplanned === true);
          expect(result.find((snapshot) => snapshot.containerId === "planned")?.labels).toEqual({
            "dev.lando.app": appId,
            "dev.lando.app-root": plan.root,
            "dev.lando.service": "web",
          });
        }
        expect(calls.some((call) => call.path.startsWith("/containers/json?"))).toBe(
          filter.includeUnplanned === true,
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test("quiesces services from the applied plan after one is removed from the Landofile", async () => {
    const directory = await mkdtemp(join(tmpdir(), "lando-quiesce-applied-"));
    try {
      const store = makePluginStateStore(makeStateStore(), AbsolutePath.make(directory));
      const oldServiceName = ServiceName.make("old-worker");
      const oldService = { ...service, name: oldServiceName };
      const appliedPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: { ...plan.services, [oldServiceName]: oldService },
        primaryService: plan.primaryService,
      });
      const fake = makeFakeApi({ status: 204, body: "" }, appliedPlan);
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          podmanApi: fake.api,
          appliedPlanState: store,
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "linux",
        }),
      );
      const quiesce = provider.quiesceForFileSync;
      if (quiesce === undefined) throw new Error("managed provider must support file sync quiescence");
      const engineIdentity = await Effect.runPromise(
        provider.readEngineIdentity ?? Effect.succeed(undefined),
      );
      if (engineIdentity === undefined) throw new Error("fixture storage marker is missing");
      const persistPlaced = (candidate: AppPlan) =>
        Effect.runPromise(persistAppliedPlan(store, appliedPlanRecord({ ...candidate, engineIdentity })));
      await persistPlaced(plan);
      await Effect.runPromise(quiesce({ app: plan.id, plan }));
      fake.calls.length = 0;
      await persistPlaced(appliedPlan);
      const receipt = await Effect.runPromise(quiesce({ app: plan.id, plan }));
      expect(receipt.shutdownObservations).toEqual(
        expect.arrayContaining([
          {
            appId: plan.id,
            providerId,
            service: oldServiceName,
            containerId: "lando-lifecycle-app--old-worker-id",
            status: "unknown",
            reason: "state-unavailable",
          },
        ]),
      );
      const stopped = fake.calls.filter((call) => call.method === "POST" && call.path.endsWith("/stop"));
      expect(stopped.map((call) => call.path)).toContain(
        "/containers/lando-lifecycle-app--old-worker-id/stop",
      );
      expect(stopped.map((call) => call.path)).toContain("/containers/lando-lifecycle-app--web-id/stop");
      expect(
        fake.calls.filter((call) => call.path.startsWith("/volumes/") && call.path !== markerPath),
      ).toEqual([]);
      expect((await Effect.runPromise(loadAppliedPlanStrict(store, plan.id)))?.engineIdentity).toEqual(
        engineIdentity,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each(["missing", "replacement"] as const)(
    "#4426 quiesce never stops or deletes saved containers when the marker is %s",
    async (condition) => {
      const directory = await mkdtemp(join(tmpdir(), "lando-quiesce-storage-"));
      try {
        const store = makePluginStateStore(makeStateStore(), AbsolutePath.make(directory));
        let marker: EngineHttpResponse = podmanMarkerResponse();
        const fake = makeFakeApi({ status: 204, body: "" }, plan, () => marker);
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            podmanApi: fake.api,
            appliedPlanState: store,
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
          }),
        );
        const quiesce = provider.quiesceForFileSync;
        if (quiesce === undefined) throw new Error("managed provider must support file sync quiescence");
        const engineIdentity = await Effect.runPromise(
          provider.readEngineIdentity ?? Effect.succeed(undefined),
        );
        if (engineIdentity === undefined) throw new Error("fixture storage marker is missing");
        await Effect.runPromise(persistAppliedPlan(store, appliedPlanRecord({ ...plan, engineIdentity })));
        marker =
          condition === "missing"
            ? { status: 404, body: "" }
            : podmanMarkerResponse("2d80609e-9ae7-4860-98db-b1b54f2336ed");
        fake.calls.length = 0;

        const failure = typedFailure(await Effect.runPromiseExit(quiesce({ app: plan.id, plan })));

        expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", operation: "storage-identity" });
        expect(fake.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET ${markerPath}`]);
        expect((await Effect.runPromise(loadAppliedPlanStrict(store, plan.id)))?.engineIdentity).toEqual(
          engineIdentity,
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  for (const action of lifecycleActions) {
    test(`issues POST /${action} for the planned container and does not DELETE`, async () => {
      // Given
      const fake = makeFakeApi({ status: 204, body: "" });
      const provider = await makeProvider(fake.api);

      // When
      await Effect.runPromise(provider[action](target));

      // Then
      const mutations = fake.calls.filter((call) => call.method !== "GET");
      expect(mutations).toHaveLength(1);
      expect(mutations[0]?.method).toBe("POST");
      expect(mutations[0]?.path.endsWith(`/${action}`)).toBe(true);
      expect(mutations[0]?.path.includes(containerName)).toBe(true);
    });

    test(`treats HTTP 304 as success for ${action}`, async () => {
      // Given
      const fake = makeFakeApi({ status: 304, body: "" });
      const provider = await makeProvider(fake.api);

      // When
      const exit = await Effect.runPromiseExit(provider[action](target));

      // Then
      expect(Exit.isSuccess(exit)).toBe(true);
      const mutations = fake.calls.filter((call) => call.method !== "GET");
      expect(mutations).toHaveLength(1);
      expect(mutations[0]?.method).toBe("POST");
      expect(mutations[0]?.path.endsWith(`/${action}`)).toBe(true);
    });

    test(`fails with ServiceNotFoundError when ${action} returns HTTP 404`, async () => {
      // Given
      const fake = makeFakeApi({ status: 404, body: "" });
      const provider = await makeProvider(fake.api);

      // When
      const exit = await Effect.runPromiseExit(provider[action](target));

      // Then
      expect(typedFailure(exit)).toBeInstanceOf(ServiceNotFoundError);
    });

    test(`fails like waitForExit when ${action} has no applied plan`, async () => {
      // Given
      const provider = await Effect.runPromise(
        makeRuntimeProvider({ sanitizeAppliedPlan: stripHostProxyRunLando, platform: "linux" }),
      );

      // When
      const waitFailure = typedFailure(
        await Effect.runPromiseExit(Effect.scoped(provider.waitForExit(missingPlanTarget))),
      );
      const actionFailure = typedFailure(await Effect.runPromiseExit(provider[action](missingPlanTarget)));

      // Then
      expect(actionFailure._tag).toBe(waitFailure._tag);
      expect(actionFailure).toBeInstanceOf(ProviderUnavailableError);
      if (actionFailure instanceof ProviderUnavailableError) {
        expect(actionFailure.message).toContain("No applied plan found for app");
      }
    });
  }
});
