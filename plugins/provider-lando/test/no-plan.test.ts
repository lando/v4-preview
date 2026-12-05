import { describe, expect, test } from "bun:test";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import {
  installSupervisedExecFixture,
  supervisedExecFixtureOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeRuntimeProvider } from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { AppPlan, ServicePlan } from "@lando/sdk/schema";
import { AbsolutePath, AppId, PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import { Cause, DateTime, Effect, Exit, Stream } from "effect";
import { runScopedExit } from "./scope-helpers.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("testapp");
const appRoot = AbsolutePath.make("/tmp/lando-no-plan-test");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-14T00:00:00Z"),
  source: "no-plan.test",
  runtime: 4 as const,
};

const node: ServicePlan = {
  name: ServiceName.make("node"),
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "-e", "setInterval(() => {}, 1000)"],
  environment: {},

  mounts: [
    {
      type: "bind",
      role: "app",
      source: appRoot,
      target: PortablePath.make("/app"),
      readOnly: false,
      excludes: [],
      includes: [],
      realization: "passthrough",
    },
  ],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const plan: AppPlan = {
  id: appId,
  name: "Test App",
  slug: "testapp",
  root: appRoot,
  provider: providerId,
  services: { [node.name]: node },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const makeMinimalFakeApi = (): PodmanApiClient => {
  const textEncoder = new TextEncoder();

  const frame = (text: string): Uint8Array => {
    const payload = textEncoder.encode(text);
    const output = new Uint8Array(8 + payload.length);
    output[0] = 1;
    output[4] = (payload.length >>> 24) & 0xff;
    output[5] = (payload.length >>> 16) & 0xff;
    output[6] = (payload.length >>> 8) & 0xff;
    output[7] = payload.length & 0xff;
    output.set(payload, 8);
    return output;
  };

  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request: EngineHttpRequest) =>
      Effect.sync((): EngineHttpResponse => {
        if (request.method === "POST" && request.path.includes("/exec")) {
          return { status: 201, body: JSON.stringify({ Id: "exec-fake-1" }) };
        }
        if (request.method === "GET" && request.path.includes("/exec/")) {
          return { status: 200, body: JSON.stringify({ Running: false, ExitCode: 0 }) };
        }
        if (
          request.method === "GET" &&
          request.path.startsWith("/containers/") &&
          request.path.endsWith("/json")
        )
          return { status: 200, body: JSON.stringify({ Id: "no-plan-container" }) };
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
    stream: (_request: EngineHttpRequest) => Stream.make(frame("ok\n")),
  };
  installSupervisedExecFixture(api);
  return api;
};

describe("provider-lando no-plan error messages", () => {
  test("exec without an applied plan fails with precise ProviderUnavailableError", async () => {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({ sanitizeAppliedPlan: stripHostProxyRunLando, platform: "linux" }),
    );
    const exit = await Effect.runPromiseExit(
      provider.exec({ app: appId, service: node.name }, { command: ["echo", "hi"] }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        const pue = failure.value as ProviderUnavailableError;
        expect(pue.operation).toBe("exec");
        expect(pue.message).toContain("No applied plan found for app");
        expect(pue.message).toContain(appId);
        expect(pue.message).not.toContain("does not implement");
        expect(pue.remediation).toContain("lando start");
      }
    }
  });

  test("execStream without an applied plan fails with precise ProviderUnavailableError", async () => {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({ sanitizeAppliedPlan: stripHostProxyRunLando, platform: "linux" }),
    );
    const exit = await runScopedExit(
      provider
        .execStream({ app: appId, service: node.name }, { command: ["echo", "hi"] })
        .pipe(Stream.runCollect),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        const pue = failure.value as ProviderUnavailableError;
        expect(pue.operation).toBe("execStream");
        expect(pue.message).toContain("No applied plan found for app");
        expect(pue.message).not.toContain("does not implement");
        expect(pue.remediation).toContain("lando start");
      }
    }
  });

  test("logs without an applied plan fails with precise ProviderUnavailableError", async () => {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({ sanitizeAppliedPlan: stripHostProxyRunLando, platform: "linux" }),
    );
    const exit = await Effect.runPromiseExit(
      provider.logs({ app: appId, service: node.name }, { follow: false }).pipe(Stream.runCollect),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        const pue = failure.value as ProviderUnavailableError;
        expect(pue.operation).toBe("logs");
        expect(pue.message).toContain("No applied plan found for app");
        expect(pue.message).not.toContain("does not implement");
        expect(pue.remediation).toContain("lando start");
      }
    }
  });

  test("inspect without an applied plan fails with precise ProviderUnavailableError", async () => {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({ sanitizeAppliedPlan: stripHostProxyRunLando, platform: "linux" }),
    );
    const exit = await Effect.runPromiseExit(provider.inspect({ app: appId, service: node.name }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        const pue = failure.value as ProviderUnavailableError;
        expect(pue.operation).toBe("inspect");
        expect(pue.message).toContain("No applied plan found for app");
        expect(pue.message).not.toContain("does not implement");
        expect(pue.remediation).toContain("lando start");
      }
    }
  });

  test("exec with target.plan bypasses no-plan guard and reaches the provider", async () => {
    const fakeApi = makeMinimalFakeApi();
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        podmanApi: fakeApi,
        ...supervisedExecFixtureOptions(fakeApi),
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
      }),
    );
    const result = await Effect.runPromise(
      provider.exec({ app: appId, service: node.name, plan }, { command: ["echo", "hi"] }),
    );

    expect(result).toHaveProperty("exitCode", 0);
  });
});
