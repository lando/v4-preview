import { describe, expect, test } from "bun:test";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import {
  type DockerApiClient,
  type DockerHttpRequest,
  type DockerHttpResponse,
  makeRuntimeProvider,
  persistAppliedPlan,
} from "@lando/provider-docker";
import { ProviderUnavailableError, ServiceNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { Cause, DateTime, Effect, Exit } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("lifecycle-app");
const serviceName = ServiceName.make("web");
const containerName = "lando-lifecycle-app--web";
const lifecycleActions = ["restart"] as const;
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-08-22T00:00:00Z"),
  source: "provider-docker/service-lifecycle.test.ts",
  runtime: 4 as const,
};

const service: ServicePlan = {
  name: serviceName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const plan: AppPlan = {
  id: appId,
  name: "Lifecycle App",
  slug: "lifecycle-app",
  root: AbsolutePath.make("/tmp/lifecycle-app"),
  provider: providerId,
  services: { [serviceName]: service },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const target = { app: appId, service: serviceName };
const missingPlanTarget = { app: appId, service: serviceName };

const makeFakeApi = (response: DockerHttpResponse) => {
  const calls: DockerHttpRequest[] = [];
  const api: DockerApiClient = {
    info: Effect.succeed({}),
    request: (input) => {
      calls.push(input);
      return Effect.succeed(response);
    },
  };
  return { api, calls };
};

const makeProvider = async (api: DockerApiClient, appliedPlan?: AppPlan) => {
  if (appliedPlan === undefined) {
    return Effect.runPromise(makeRuntimeProvider({ platform: "linux", env: {}, dockerApi: api }));
  }
  const appliedPlanState = makePluginStateStore(
    makeTestStateStore().service,
    AbsolutePath.make("/tmp/provider-docker-service-lifecycle-state"),
    ownerOnlyFileAccess,
  );
  await Effect.runPromise(persistAppliedPlan(appliedPlanState, appliedPlan));
  return Effect.runPromise(
    makeRuntimeProvider({ platform: "linux", env: {}, dockerApi: api, appliedPlanState }),
  );
};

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

describe("provider-docker service lifecycle", () => {
  for (const action of lifecycleActions) {
    test(`issues POST /${action} for the planned container and does not DELETE`, async () => {
      // Given
      const fake = makeFakeApi({ status: 204, body: "" });
      const provider = await makeProvider(fake.api, plan);

      // When
      await Effect.runPromise(provider[action](target));

      // Then
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.method).toBe("POST");
      expect(fake.calls[0]?.path.endsWith(`/${action}`)).toBe(true);
      expect(fake.calls[0]?.path.includes(containerName)).toBe(true);
      expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
    });

    test(`treats HTTP 304 as success for ${action}`, async () => {
      // Given
      const fake = makeFakeApi({ status: 304, body: "" });
      const provider = await makeProvider(fake.api, plan);

      // When
      const exit = await Effect.runPromiseExit(provider[action](target));

      // Then
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.path.endsWith(`/${action}`)).toBe(true);
    });

    test(`fails with ServiceNotFoundError when ${action} returns HTTP 404`, async () => {
      // Given
      const fake = makeFakeApi({ status: 404, body: "" });
      const provider = await makeProvider(fake.api, plan);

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
    });
  }
});
