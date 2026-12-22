import { describe, expect, test } from "bun:test";
import { CapabilityError, ToolingExecError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  type LogChunk,
  type LogOptions,
  type LogTarget,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Cause, DateTime, Effect, Exit, Layer, Option, Stream } from "effect";

import { logsForPlan } from "../../src/operations/logs.ts";

const providerId = ProviderId.make("test");
const appId = AppId.make("logs-plan-app");
const web = ServiceName.make("web");
const database = ServiceName.make("database");

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-08-21T00:00:00Z"),
  source: "logs-test",
  runtime: 4 as const,
};

const makeService = (name: ServiceName) => ({
  name,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref" as const, ref: "node:22-alpine" },
  command: ["node", "-e", "console.log('ready')"],
  environment: {},
  processUser: { source: "image" as const },
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const plan: AppPlan = makeAppPlanFixture({
  id: appId,
  name: "Logs Plan App",
  slug: "logs-plan-app",
  root: AbsolutePath.make("/tmp/lando-logs-plan-app"),
  provider: providerId,
  services: { [web]: makeService(web), [database]: makeService(database) },
});

const recordingProvider = (): {
  readonly calls: Array<{
    readonly target: LogTarget;
    readonly options: LogOptions;
  }>;
  readonly provider: RuntimeProviderShape;
} => {
  const calls: Array<{
    readonly target: LogTarget;
    readonly options: LogOptions;
  }> = [];
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    logs: (target, options) => {
      calls.push({ target, options });
      const chunk: LogChunk = {
        service: target.service,
        stream: "stdout",
        line: `${String(target.service)} ready`,
      };
      return Stream.make(chunk);
    },
  };
  return { calls, provider };
};

const provide = (provider: RuntimeProviderShape) =>
  Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
    }),
  );

describe("logsForPlan", () => {
  test("passes the app plan into provider logs for each service", async () => {
    const { calls, provider } = recordingProvider();
    const result = await Effect.runPromise(logsForPlan(plan, {}).pipe(Effect.provide(provide(provider))));

    expect(result.app).toBe("Logs Plan App");
    expect(result.lines.map((line) => line.service)).toEqual(["web", "database"]);
    expect(calls.map((call) => String(call.target.service))).toEqual(["web", "database"]);
    expect(calls.every((call) => call.target.plan === plan)).toBe(true);
    expect(calls.every((call) => call.options.follow === false)).toBe(true);
  });

  test("forwards service, tail, and since to the provider", async () => {
    const { calls, provider } = recordingProvider();
    await Effect.runPromise(
      logsForPlan(plan, { services: [ServiceName.make("database")], tail: 20, since: "15m" }).pipe(
        Effect.provide(provide(provider)),
      ),
    );

    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.target.service)).toBe("database");
    expect(calls[0]?.target.plan).toBe(plan);
    expect(calls[0]?.options.follow).toBe(false);
    expect(calls[0]?.options.tail).toBe(20);
    expect(calls[0]?.options.since).toMatch(/^\d+$/u);
  });

  test("reads only the requested services, once each and in plan order", async () => {
    // Given a plan with a third service.
    const cache = ServiceName.make("cache");
    const wider: AppPlan = makeAppPlanFixture({
      ...plan,
      services: { ...plan.services, [cache]: makeService(cache) },
      primaryService: plan.primaryService,
    });
    const { calls, provider } = recordingProvider();

    // When two are requested out of plan order, one of them twice.
    const result = await Effect.runPromise(
      logsForPlan(wider, { services: [cache, web, cache] }).pipe(Effect.provide(provide(provider))),
    );

    // Then the third service is never read.
    expect(calls.map((call) => String(call.target.service))).toEqual(["web", "cache"]);
    expect(result.lines.map((line) => line.service)).toEqual(["web", "cache"]);
  });

  test("reads every service for an empty selection", async () => {
    const { calls, provider } = recordingProvider();
    await Effect.runPromise(logsForPlan(plan, { services: [] }).pipe(Effect.provide(provide(provider))));

    expect(calls.map((call) => String(call.target.service))).toEqual(["web", "database"]);
  });

  test("rejects the removed singular service option instead of reading every service", async () => {
    const { calls, provider } = recordingProvider();
    const legacyOptions = { service: database, tail: 20 };
    const exit = await Effect.runPromiseExit(
      logsForPlan(plan, legacyOptions).pipe(Effect.provide(provide(provider))),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ToolingExecError);
      if (error instanceof ToolingExecError) expect(error.remediation).toContain("services");
    }
    expect(calls).toEqual([]);
  });

  test("rejects an unknown service without calling the provider", async () => {
    const { calls, provider } = recordingProvider();
    const exit = await Effect.runPromiseExit(
      logsForPlan(plan, { services: [ServiceName.make("missing")] }).pipe(Effect.provide(provide(provider))),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ToolingExecError);
      if (!(error instanceof ToolingExecError)) return;
      expect(error.message).toContain("missing");
      expect(error.message).toContain("database");
      expect(error.remediation).toBe(
        "Choose one of: database, web. If you just added missing to the Landofile, run `lando start` first.",
      );
    }
    expect(calls).toEqual([]);
  });

  test("fails when the provider does not advertise serviceLogs", async () => {
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, serviceLogs: false },
    };
    const exit = await Effect.runPromiseExit(logsForPlan(plan).pipe(Effect.provide(provide(provider))));

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(CapabilityError);
      expect(error).toMatchObject({ capability: "serviceLogs" });
    }
  });
});
