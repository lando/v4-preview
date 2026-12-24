import { beforeEach, describe, expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { ProviderInternalError, ProviderUnavailableError, ServiceNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { postExactServiceLifecycle, postServiceLifecycle } from "../src/service-lifecycle.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("lifecycle-app");
const serviceName = ServiceName.make("web");
const lifecycleActions = ["start", "stop", "restart"] as const;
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
const target = { app: appId, service: serviceName };

let fixtureRedaction = makeRedactionService();
beforeEach(() => {
  fixtureRedaction = makeRedactionService();
});

describe.each(["docker", "lando", "podman"] as const)("%s service lifecycle", (providerName) => {
  const ctx = {
    providerId: providerName,
    remediation: `Repair ${providerName} and retry.`,
    env: {},
  } as const;

  for (const action of lifecycleActions) {
    test(`posts /${action} once for the planned container`, async () => {
      // Given
      const calls: EngineHttpRequest[] = [];
      const api: EngineHttpApi = {
        request: (request) =>
          Effect.sync(() => {
            calls.push(request);
            return { status: 204, body: "" };
          }),
      };

      // When
      await Effect.runPromise(postServiceLifecycle(plan, target, action, { api, ctx }));

      // Then
      expect(calls.filter((call) => call.method !== "GET")).toEqual([
        { method: "POST", path: `/containers/lando-lifecycle-app--web/${action}` },
      ]);
    });

    test(`treats HTTP 304 as success for ${action}`, async () => {
      // Given
      const api: EngineHttpApi = { request: () => Effect.succeed({ status: 304, body: "" }) };

      // When
      const result = await Effect.runPromise(postServiceLifecycle(plan, target, action, { api, ctx }));

      // Then
      expect(result).toBeUndefined();
    });

    test(`maps HTTP 404 to ServiceNotFoundError for ${action}`, async () => {
      // Given
      const api: EngineHttpApi = { request: () => Effect.succeed({ status: 404, body: "" }) };

      // When
      const failure = await Effect.runPromise(
        postServiceLifecycle(plan, target, action, { api, ctx }).pipe(Effect.flip),
      );

      // Then
      expect(failure).toBeInstanceOf(ServiceNotFoundError);
      expect(failure).toMatchObject({ _tag: "ServiceNotFoundError", providerId: providerName });
    });
  }
});

describe("service lifecycle failures", () => {
  const ctx = {
    providerId: "podman",
    remediation: "Repair Podman and retry.",
    env: {},
    get redactor() {
      return Effect.runSync(fixtureRedaction.forProfile("secrets"));
    },
  } as const;

  test("redacts runtime-registered values in a failed stop response", async () => {
    // Given
    const canary = "opaque-lifecycle-canary-1261";
    Effect.runSync(fixtureRedaction.registerValues([canary]));
    const api: EngineHttpApi = {
      request: () =>
        Effect.succeed({ status: 500, body: JSON.stringify({ message: `engine said ${canary}` }) }),
    };
    // When
    const failure = await Effect.runPromise(
      postServiceLifecycle(plan, target, "stop", { api, ctx }).pipe(Effect.flip),
    );
    // Then
    if (!(failure instanceof ProviderUnavailableError))
      throw new TypeError("Expected ProviderUnavailableError");
    expect(failure.details).toEqual({ service: serviceName, body: '{"message":"engine said [redacted]"}' });
    expect(failure.message).not.toContain(canary);
    expect(failure.message).toContain("HTTP 500. engine said [redacted]");
    expect(failure.operation).toBe("stop");
    expect(failure.providerId).toBe(ctx.providerId);
  });

  test("fails when the service is absent from the plan", async () => {
    // Given
    const missingTarget = { app: appId, service: ServiceName.make("missing") };

    // When
    const failure = await Effect.runPromise(
      postServiceLifecycle(plan, missingTarget, "start", { api: {}, ctx }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ServiceNotFoundError);
  });

  test("fails through missingApi when request support is absent", async () => {
    // Given / When
    const failure = await Effect.runPromise(
      postServiceLifecycle(plan, target, "start", { api: {}, ctx }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", providerId: "podman" });
    expect(failure.remediation).toBe(ctx.remediation);
  });

  test("preserves the request failure as the cause of ProviderUnavailableError", async () => {
    // Given
    const requestFailure = new ProviderInternalError({
      providerId: "podman",
      operation: "podman-api",
      message: "socket parse failed",
      remediation:
        "Re-run the command after checking `podman` logs for the `podman-api` failure; if it persists, report the error with that operation name.",
    });
    const api: EngineHttpApi = { request: () => Effect.fail(requestFailure) };

    // When
    const failure = await Effect.runPromise(
      postServiceLifecycle(plan, target, "restart", { api, ctx }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.cause).toBe(requestFailure);
    expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", providerId: "podman" });
  });

  test("adds a redacted API reason to non-success status messages", async () => {
    // Given
    const api: EngineHttpApi = {
      request: () => Effect.succeed({ status: 500, body: '{"message":"daemon rejected request"}' }),
    };

    // When
    const failure = await Effect.runPromise(
      postServiceLifecycle(plan, target, "stop", { api, ctx }).pipe(Effect.flip),
    );

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.message).toBe("Container stop failed with HTTP 500. daemon rejected request");
    expect(failure.remediation).toBe(ctx.remediation);
  });
});

describe.each(["docker", "lando", "podman"] as const)("%s exact service lifecycle", (providerName) => {
  test("addresses the inspected container id instead of the planned name", async () => {
    const calls: EngineHttpRequest[] = [];
    const api: EngineHttpApi = {
      request: (request) =>
        Effect.sync(() => {
          calls.push(request);
          return { status: 204, body: "" };
        }),
    };

    await Effect.runPromise(
      postExactServiceLifecycle(
        target,
        { containerId: "sha256:inspected-container", imageIdentity: "sha256:inspected-image" },
        "start",
        { api, ctx: { providerId: providerName, remediation: `Repair ${providerName} and retry.`, env: {} } },
      ),
    );

    expect(calls).toEqual([{ method: "POST", path: "/containers/sha256%3Ainspected-container/start" }]);
  });
});

test.each([
  [
    "restart",
    (options: Parameters<typeof postServiceLifecycle>[3]) =>
      postServiceLifecycle(plan, target, "restart", options),
    120,
    "did not restart within 120 seconds",
  ],
  [
    "exact stop",
    (options: Parameters<typeof postServiceLifecycle>[3]) =>
      postExactServiceLifecycle(
        target,
        { containerId: "inspected", imageIdentity: "sha256:image" },
        "stop",
        options,
      ),
    90,
    "did not stop within 90 seconds",
  ],
] as const)(
  "an unanswered %s fails once the container's own grace has passed",
  async (_name, run, limit, message) => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const api: EngineHttpApi = {
          request: (request) =>
            request.method === "GET"
              ? Effect.succeed({
                  status: 200,
                  body: '{"State":{"Status":"running","Running":true},"Config":{"StopTimeout":60}}',
                })
              : Effect.never,
        };
        const child = yield* Effect.forkChild(
          run({ api, ctx: { providerId: "podman", remediation: "repair", env: {} } }).pipe(Effect.flip),
        );
        yield* TestClock.adjust(Duration.seconds(limit - 1));
        const early = child.pollUnsafe();
        yield* TestClock.adjust("1 second");
        return { early, failure: yield* Fiber.join(child) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(result.early).toBeUndefined();
    expect(result.failure).toMatchObject({
      _tag: "ProviderUnavailableError",
      remediation: "repair",
      details: { service: serviceName, stopDeadlineSeconds: limit },
      message: expect.stringContaining(message),
    });
  },
);

test("a restart whose inspection failed waits out the planned grace, or has no limit without one", async () => {
  const run = (extensions: AppPlan["services"][string]["extensions"]) => {
    const service = plan.services[serviceName];
    if (service === undefined) throw new Error("Missing planned service");
    const planned: AppPlan = { ...plan, services: { [serviceName]: { ...service, extensions } } };
    const api: EngineHttpApi = {
      request: (request) =>
        request.method === "GET"
          ? Effect.succeed({ status: 500, body: "unavailable" })
          : Effect.sleep("10 minutes").pipe(Effect.as({ status: 204, body: "" })),
    };
    return Effect.runPromise(
      Effect.gen(function* () {
        const child = yield* Effect.forkChild(
          postServiceLifecycle(planned, target, "restart", {
            api,
            ctx: { providerId: "podman", remediation: "repair", env: {} },
          }).pipe(Effect.result),
        );
        yield* TestClock.adjust("359 seconds");
        const early = child.pollUnsafe();
        yield* TestClock.adjust("10 minutes");
        return { early, result: yield* Fiber.join(child) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
  };

  const planned = await run({ compose: { stop_grace_period: "300s" } });
  expect(planned.early).toBeUndefined();
  expect(planned.result).toMatchObject({ failure: { details: { stopDeadlineSeconds: 360 } } });

  const unplanned = await run({});
  expect(unplanned.early).toBeUndefined();
  expect(unplanned.result).toMatchObject({ _tag: "Success" });
});

test.each(["start", "stop", "restart"] as const)(
  "a silent engine reaches the caller unchanged from %s",
  async (action) => {
    const silent = new ProviderUnavailableError({
      providerId: "podman",
      operation: "engine-liveness",
      message: "Podman stopped answering: no reply for 60 seconds.",
      remediation: "Restart it.",
    });
    const failure = await Effect.runPromise(
      postServiceLifecycle(plan, target, action, {
        api: {
          request: (request) =>
            request.method === "GET" ? Effect.succeed({ status: 200, body: "{}" }) : Effect.fail(silent),
        },
        ctx: { providerId: "podman", remediation: "repair", env: {} },
      }).pipe(Effect.flip),
    );
    expect(failure).toBe(silent);
  },
);
