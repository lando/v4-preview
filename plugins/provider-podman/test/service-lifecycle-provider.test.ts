import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpRequest, EngineHttpResponse } from "@lando/container-runtime/engine-api";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { type PodmanApiClient, makeRuntimeProvider } from "@lando/provider-podman";
import { ProviderUnavailableError, ServiceNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import type { ListFilter } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Cause, Effect, Exit } from "effect";
import { persistAppliedPlan } from "../src/applied-state.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { podmanMarkerResponseFor, seededPodmanEngine } from "./provider-fixture.ts";

const providerId = ProviderId.make("podman");
const appId = AppId.make("lifecycle-app");
const missingAppId = AppId.make("missing-lifecycle-app");
const serviceName = ServiceName.make("web");
const containerName = "lando-lifecycle-app--web";
const lifecycleActions = ["restart"] as const;

const service: ServicePlan = makeServicePlanFixture({
  name: serviceName,
  type: "compose",
  provider: providerId,
  artifact: { kind: "ref", ref: "busybox:1.37" },
});

const plan: AppliedAppPlan = makeAppliedAppPlanFixture({
  id: appId,
  name: "Lifecycle App",
  slug: "lifecycle-app",
  root: AbsolutePath.make("/tmp/lifecycle-app"),
  provider: providerId,
  services: { [serviceName]: service },
});

const target = { app: appId, service: serviceName };
const missingPlanTarget = { app: missingAppId, service: serviceName };
const temporaryDirectories: string[] = [];

const makeFakeApi = (response: EngineHttpResponse) => {
  const calls: EngineHttpRequest[] = [];
  const api: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.void,
    request: (input) => {
      const marker = podmanMarkerResponseFor(input);
      if (marker !== undefined) return Effect.succeed(marker);
      calls.push(input);
      return Effect.succeed(response);
    },
  };
  return { api, calls };
};

const makeProvider = async (api: PodmanApiClient) => {
  const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-podman-lifecycle-"));
  temporaryDirectories.push(stateDir);
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
    AbsolutePath.make(stateDir),
    ownerOnlyFileAccess,
  );
  const engineIdentity = await Effect.runPromise(seededPodmanEngine());
  await Effect.runPromise(persistAppliedPlan(state, appliedPlanRecord({ ...plan, engineIdentity })));
  return Effect.runPromise(
    makeRuntimeProvider({
      podmanApi: api,
      platform: "linux",
      env: {},
      conflictDetector: () => Effect.void,
      appliedPlanState: state,
    }),
  );
};

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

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

describe("provider-podman service lifecycle", () => {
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
      const calls: EngineHttpRequest[] = [];
      const api: PodmanApiClient = {
        info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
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
      const provider = await makeProvider(api);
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
      const fake = makeFakeApi({ status: 204, body: "" });
      const provider = await makeProvider(fake.api);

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
