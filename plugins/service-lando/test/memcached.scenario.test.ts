import { describe, expect, test } from "bun:test";
import { runTooling } from "@lando/engine/operations/tooling";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import * as ProviderExecToolingEngine from "@lando/engine/services/tooling-engine";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type CurrentExecutableAppPlan,
  LandofileShape,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema, Stream } from "effect";
import { services } from "../src/index.ts";
import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { emptyConfigServiceLayer } from "./support/agent-env-test-config.ts";
import {
  compileTestLandofile,
  toolingExecutionLayer,
  toolingValueResolverLayer,
} from "./support/compiled-landofile.ts";
import { execStreamFromResponse } from "./support/exec-stream-from-response.ts";

const providerId = ProviderId.make("lando");

const capabilities: ProviderCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "lando",
  hostReachability: "emulated",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyMounts: true,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "proxy",
  routeProvider: false,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "portable",
  providerExtensions: [],
};

interface ExecCall {
  readonly service: string;
  readonly command: ReadonlyArray<string>;
}

const makeProvider = (
  responses: ReadonlyArray<{ exitCode: number; stdout?: string; stderr?: string }>,
): { provider: RuntimeProviderShape; calls: ExecCall[] } => {
  const calls: ExecCall[] = [];
  let i = 0;
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    displayName: "Fake Lando",
    version: "0.0.0",
    platform: "linux",
    capabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "buildArtifact",
          message: "n/a",
          remediation:
            "Install or start the selected runtime provider and confirm it can perform `buildArtifact`.",
        }),
      ),
    pullArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "pullArtifact",
          message: "n/a",
          remediation:
            "Install or start the selected runtime provider and confirm it can perform `pullArtifact`.",
        }),
      ),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => Effect.succeed({ changed: false }),
    restart: () => Effect.void,
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    exec: (target, spec) => {
      calls.push({ service: String(target.service), command: spec.command });
      const response = responses[i] ?? { exitCode: 0 };
      i += 1;
      return Effect.succeed({
        exitCode: response.exitCode,
        stdout: response.stdout ?? "",
        stderr: response.stderr ?? "",
      });
    },
    execStream: (target, spec) => {
      calls.push({ service: String(target.service), command: spec.command });
      const response = responses[i] ?? { exitCode: 0 };
      i += 1;
      return execStreamFromResponse(response);
    },
    run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    logs: () => Stream.empty,
    inspect: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "inspect",
          message: "n/a",
          remediation: "Install or start the selected runtime provider and confirm it can perform `inspect`.",
        }),
      ),
    list: () => Effect.succeed([]),
  };
  return { provider, calls };
};

const planLandofile = (landofile: LandofileShape): Promise<CurrentExecutableAppPlan> =>
  Effect.runPromise(
    planWithCapabilities(compileTestLandofile(landofile), capabilities).pipe(
      Effect.provide(
        Layer.merge(
          services,
          AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
        ),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );

const makeToolingLayer = (options: {
  readonly landofile: LandofileShape;
  readonly plan: CurrentExecutableAppPlan;
  readonly provider: RuntimeProviderShape;
}) => {
  const landofileLayer = Layer.succeed(
    LandofileService,
    LandofileService.of({
      discover: Effect.sync(() => compileTestLandofile(options.landofile)),
    }),
  );
  const plannerLayer = Layer.succeed(
    AppPlanner,
    AppPlanner.of({
      plan: () => Effect.succeed(options.plan),
    }),
  );
  const registryLayer = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      capabilities: Effect.succeed(capabilities),
      select: () => Effect.succeed(options.provider),
    }),
  );
  return Layer.mergeAll(
    toolingExecutionLayer,
    landofileLayer,
    plannerLayer,
    registryLayer,
    LandoEventService.layer,
    ProviderExecToolingEngine.layer.pipe(Layer.provide(toolingValueResolverLayer)),
    emptyConfigServiceLayer,
  );
};

describe("memcached service type — scenario: Memcached + lando memcached-tool tooling", () => {
  test("AppPlanner produces a memcached plan with TCP endpoint and no persistent storage", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { cache: { type: "memcached", home: false } },
    });

    const appPlan = await planLandofile(landofile);
    const cache = appPlan.services[ServiceName.make("cache")];
    if (cache === undefined) throw new Error("cache service missing from memcached plan");

    expect(cache.type).toBe("memcached");
    expect(cache.artifact).toEqual({ kind: "ref", ref: "memcached:1.6" });
    expect(cache.endpoints).toEqual([
      { kind: "internal", port: 11211, protocol: "tcp", name: "cache", primary: true },
    ]);
    expect(cache.mounts.filter((mount) => mount.type === "volume")).toEqual([]);
    expect(cache.healthcheck?.kind).toBe("command");
    expect(cache.healthcheck).toEqual(tcpProbe(11211, 30));
    expect(cache.environment.LANDO_SERVICE_TYPE).toBe("memcached");
  });

  test("`lando memcached-tool stats` tooling alias routes through provider.exec to the cache service", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { cache: { type: "memcached" } },
      tooling: {
        "memcached-tool": {
          service: "cache",
          cmd: ["sh", "-c", 'printf "%s\\r\\n" "$*" | nc -q 1 127.0.0.1 11211', "memcached-tool"],
        },
      },
    });
    const appPlan = await planLandofile(landofile);

    const statsOutput =
      "STAT pid 1\r\nSTAT uptime 42\r\nSTAT curr_items 1\r\nSTAT cmd_set 1\r\nSTAT cmd_get 1\r\nEND\r\n";
    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: statsOutput }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "memcached-tool", input: { _tag: "RawArgv", argv: ["stats"] } }).pipe(
        Effect.provide(layer),
      ),
    );

    expect(result.tool).toBe("memcached-tool");
    expect(result.service).toBe("cache");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(statsOutput);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("cache");
    expect(calls[0]?.command).toEqual([
      "sh",
      "-c",
      'printf "%s\\r\\n" "$*" | nc -q 1 127.0.0.1 11211',
      "memcached-tool",
      "stats",
    ]);
  });

  test("set + get key sequence via tooling alias routes both commands through provider.exec", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { cache: { type: "memcached" } },
      tooling: {
        "memcached-tool": {
          service: "cache",
          cmd: ["sh", "-c", 'printf "%s\\r\\n" "$*" | nc -q 1 127.0.0.1 11211', "memcached-tool"],
        },
      },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([
      { exitCode: 0, stdout: "STORED\r\n" },
      { exitCode: 0, stdout: "VALUE foo 0 3\r\nbar\r\nEND\r\n" },
    ]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const setResult = await Effect.runPromise(
      runTooling({ name: "memcached-tool", input: { _tag: "RawArgv", argv: ["set foo 0 0 3\r\nbar"] } }).pipe(
        Effect.provide(layer),
      ),
    );
    expect(setResult.exitCode).toBe(0);
    expect(setResult.stdout).toBe("STORED\r\n");

    const getResult = await Effect.runPromise(
      runTooling({ name: "memcached-tool", input: { _tag: "RawArgv", argv: ["get foo"] } }).pipe(
        Effect.provide(layer),
      ),
    );
    expect(getResult.exitCode).toBe(0);
    expect(getResult.stdout).toContain("bar");

    expect(calls).toHaveLength(2);
    expect(calls[0]?.service).toBe("cache");
    expect(calls[1]?.service).toBe("cache");
  });
});
