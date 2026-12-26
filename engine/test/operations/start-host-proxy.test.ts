import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";

import { ContainerHelperUnavailableError, HostProxyTransportUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { ConfigService, PathsService, ShellRunner } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Effect, Exit, Layer, Option, Schema, Scope } from "effect";
import { installEngineComposition } from "../../src/composition.ts";
import {
  startHostProxyRunLandoSession,
  withStartedHostProxy,
} from "../../src/operations/start-host-proxy.ts";
import { withStartedSshAgent } from "../../src/operations/start-ssh-agent.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import type { HostProxyShimTarget } from "../../src/subsystems/host-proxy/transport-shim.ts";

const X64_TARGET = { os: "linux", arch: "x64" } as const satisfies HostProxyShimTarget;
const ARM64_TARGET = { os: "linux", arch: "arm64" } as const satisfies HostProxyShimTarget;
const landofileRuntimeInputs = {
  ports: {
    resolveUserCacheRoot: () => "/tmp/lando-start-host-proxy-cache",
    resolveUserIncludesDir: () => "/tmp/lando-start-host-proxy-includes",
    sources: {},
  },
  templates: { modules: [] },
};

const prepareCalls: HostProxyShimTarget[] = [];
const prepareCacheRoots: string[] = [];
const tempDirs: string[] = [];
const previousComposition = globalThis.__landoEngineCompositionInputs;

const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make("/srv/apps/demo") };

const servicePlan = (eligible: boolean): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make("appserver"),
    type: "node",
    provider: ProviderId.make("lando"),
    mounts: [
      {
        type: "bind",
        role: "app",
        source: AbsolutePath.make("/srv/apps/demo"),
        target: PortablePath.make("/app"),
        readOnly: false,
        excludes: [],
        includes: [],
        realization: "passthrough",
      },
    ],
    extensions: eligible ? { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } } : {},
  });

const planFor = (eligible: boolean): AppPlan => {
  const service = servicePlan(eligible);
  return makeAppPlanFixture({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: AbsolutePath.make("/srv/apps/demo"),
    provider: ProviderId.make("lando"),
    services: { [service.name]: service },
    primaryService: undefined,
  });
};

const capabilitiesFor = (
  target: HostProxyShimTarget,
  hostReachability: ProviderCapabilities["hostReachability"],
): ProviderCapabilities => ({
  ...TestRuntimeProvider.capabilities,
  hostReachability,
  hostProxy: { containerTargets: [target] },
});

const config = Schema.decodeUnknownSync(GlobalConfig)({});
const runtimeLayer = Layer.mergeAll(
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      load: Effect.succeed(config),
      get: (key) => Effect.succeed(config[key]),
    }),
  ),
  PrivateFileAccessService.layer,
  LandoEventService.layer,
  Layer.succeed(
    RedactionService,
    RedactionService.of({
      ...makeRedactionService(),
    }),
  ),
  Layer.succeed(
    ShellRunner,
    ShellRunner.of({
      exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      run: () => Effect.die("unused shell run in start-host-proxy test"),
      runScript: () => Effect.die("unused shell runScript in start-host-proxy test"),
      interactive: () => Effect.die("unused shell interactive in start-host-proxy test"),
    }),
  ),
);

beforeEach(() => {
  prepareCalls.length = 0;
  prepareCacheRoots.length = 0;
  const composition = {
    bundledPluginModules: [],
    builtInCommands: { ids: [], aliases: [], topics: [] },
    builtInEventCommands: { refused: new Map(), asks: new Set<string>() },
    recordedCommandInputs: async () => new Map(),
    landofileRuntimeInputs,
    landofileSourcePorts: () => landofileRuntimeInputs.ports,
    hostProxyWorkerEntry: () => ({
      execPath: "/tmp/lando-start-host-proxy-missing-exec",
      entryPath: undefined,
      bunSourceEntryPath: "/tmp/lando-start-host-proxy-missing-entry.ts",
    }),
    locateContainerHelper: () => Effect.die("Unused container helper"),
    resolveContainerHelper: (target: HostProxyShimTarget, options: { readonly cacheRoot: string }) => {
      prepareCalls.push(target);
      prepareCacheRoots.push(options.cacheRoot);
      return Effect.fail(
        new ContainerHelperUnavailableError({ target, message: "prepare-spy", remediation: "prepare-spy" }),
      );
    },
  };
  installEngineComposition(composition);
});

afterEach(async () => {
  globalThis.__landoEngineCompositionInputs = previousComposition;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const isolatedRoots = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-start-host-proxy-"));
  tempDirs.push(root);
  return {
    userConfRoot: join(root, "conf"),
    userCacheRoot: join(root, "cache"),
    userDataRoot: join(root, "data"),
    systemPluginRoot: join(root, "system-plugins"),
    platform: "linux" as const,
    env: {},
  };
};

const runSession = (
  plan: AppPlan,
  capabilities: ProviderCapabilities,
  roots: Awaited<ReturnType<typeof isolatedRoots>>,
) => startHostProxyRunLandoSession(plan, app, capabilities, roots).pipe(Effect.provide(runtimeLayer));

const expectPrepareSpy = (exit: Exit.Exit<unknown, unknown>, target: HostProxyShimTarget): void => {
  expect(Exit.isFailure(exit)).toBe(true);
  expect(prepareCalls).toEqual([target]);
  if (!Exit.isFailure(exit)) return;
  const error = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(error)).toBe(true);
  if (Option.isNone(error)) return;
  expect(error.value).toBeInstanceOf(HostProxyTransportUnavailableError);
  if (!(error.value instanceof HostProxyTransportUnavailableError)) return;
  expect(error.value._tag).toBe("HostProxyTransportUnavailableError");
  expect(error.value.socketPath).toBe(`container-helper:${target.os}-${target.arch}`);
};

describe("startHostProxyRunLandoSession prepare port", () => {
  test("Windows transport validation preserves host filesystem paths", async () => {
    const roots = await isolatedRoots();
    const plan = planFor(true);
    const capabilities = {
      ...capabilitiesFor(X64_TARGET, "emulated"),
      hostProxy: {
        containerTargets: [X64_TARGET],
        tcpHostGateway: "host.containers.internal",
      },
    };
    const exit = await Effect.runPromiseExit(
      withStartedHostProxy(plan, app, capabilities, {
        platform: "win32",
        use: Effect.succeed,
      }).pipe(Effect.provide(runtimeLayer), Effect.provideService(PathsService, makeLandoPaths(roots))),
    );
    expectPrepareSpy(exit, X64_TARGET);
    expect(prepareCacheRoots).toEqual([join(roots.userCacheRoot, "tool-downloads", "container-helper")]);
  });

  test("Windows transport without a gateway fails before helper preparation", async () => {
    const roots = await isolatedRoots();
    const result = await Effect.runPromise(
      startHostProxyRunLandoSession(planFor(true), app, capabilitiesFor(X64_TARGET, "emulated"), {
        ...roots,
        transportPlatform: "win32",
      }).pipe(Effect.provide(runtimeLayer), Effect.result),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "HostProxyTransportUnavailableError",
        socketPath: "ProviderCapabilities.hostProxy.tcpHostGateway",
      },
    });
    expect(prepareCalls).toEqual([]);
  });
  test("nested SSH session survives host-proxy use and closes with the managed scope", async () => {
    // Given
    const base = planFor(false);
    const service = servicePlan(false);
    const plan = {
      ...base,
      services: { [service.name]: { ...service, extensions: { "@lando/core/ssh-agent": { mode: "host" } } } },
    };
    const scope = await Effect.runPromise(Scope.make());
    let closed = 0;
    const capabilities = capabilitiesFor(X64_TARGET, "none");
    // When
    const result = await Effect.runPromise(
      withStartedSshAgent(
        plan,
        app,
        capabilities,
        { mode: "host" },
        {
          managed: { scope },
          startSession: () =>
            Effect.succeed({
              appId: app.id,
              sessionId: "ssh",
              kind: "ssh",
              socketName: "agent.sock",
              mount: { _tag: "volume", volume: "agent" },
              closed: Promise.resolve(),
              close: async () => {
                closed++;
              },
            }),
          use: (agentPlan) => withStartedHostProxy(agentPlan, app, capabilities, { use: Effect.succeed }),
        },
      ).pipe(
        Effect.provide(runtimeLayer),
        Effect.provideService(PathsService, makeLandoPaths({ platform: "linux" })),
      ),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    // Then
    expect(result.services[service.name]?.environment.SSH_AUTH_SOCK).toBe("/run/lando/ssh-agent/agent.sock");
    expect(closed).toBe(1);
  });
  test("invokes the composition preparer with linux-x64 before worker spawn", async () => {
    // Given
    const roots = await isolatedRoots();
    const plan = planFor(true);
    const capabilities = capabilitiesFor(X64_TARGET, "emulated");

    // When
    const exit = await Effect.runPromiseExit(runSession(plan, capabilities, roots));

    // Then
    expectPrepareSpy(exit, X64_TARGET);
    expect(prepareCacheRoots).toEqual([join(roots.userCacheRoot, "tool-downloads", "container-helper")]);
  });

  test("invokes the composition preparer with linux-arm64 before worker spawn", async () => {
    // Given
    const roots = await isolatedRoots();
    const plan = planFor(true);
    const capabilities = capabilitiesFor(ARM64_TARGET, "emulated");

    // When
    const exit = await Effect.runPromiseExit(runSession(plan, capabilities, roots));

    // Then
    expectPrepareSpy(exit, ARM64_TARGET);
    expect(prepareCacheRoots).toEqual([join(roots.userCacheRoot, "tool-downloads", "container-helper")]);
  });

  test("skips the preparer when hostReachability is none", async () => {
    // Given
    const roots = await isolatedRoots();
    const plan = planFor(true);
    const capabilities = capabilitiesFor(X64_TARGET, "none");

    // When
    const session = await Effect.runPromise(runSession(plan, capabilities, roots));

    // Then
    expect(session).toBeUndefined();
    expect(prepareCalls).toEqual([]);
  });

  test("skips the preparer when no service is host-proxy eligible", async () => {
    // Given
    const roots = await isolatedRoots();
    const plan = planFor(false);
    const capabilities = capabilitiesFor(X64_TARGET, "emulated");

    // When
    const session = await Effect.runPromise(runSession(plan, capabilities, roots));

    // Then
    expect(session).toBeUndefined();
    expect(prepareCalls).toEqual([]);
  });
});
