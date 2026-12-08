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
  serviceAppMount,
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

describe("static service type — scenario: nginx-backed dist/ serve + lando curl tooling", () => {
  test("AppPlanner produces a static plan with HTTP endpoint and read-only app mount", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { web: { type: "static" } },
    });

    const appPlan = await planLandofile(landofile);
    const web = appPlan.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("web service missing from static plan");

    expect(web.type).toBe("static:nginx");
    expect(web.artifact).toEqual({ kind: "ref", ref: "nginx:1.30-alpine" });
    expect(web.endpoints).toEqual([
      {
        kind: "internal",
        port: 80,
        protocol: "http",
        name: "web",
        primary: true,
        scan: { path: "/", okCodes: [] },
      },
    ]);
    expect(serviceAppMount(web)?.readOnly).toBe(true);
    expect(web.healthcheck?.kind).toBe("command");
    expect(web.healthcheck).toEqual(tcpProbe(80, 10));
    expect(web.environment.LANDO_SERVICE_TYPE).toBe("static:nginx");
    expect(web.environment.LANDO_WEBROOT).toBe("/app");
  });

  test("AppPlanner with webroot: /app/dist sets LANDO_WEBROOT", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { web: { type: "static", webroot: "/app/dist" } },
    });

    const appPlan = await planLandofile(landofile);
    const web = appPlan.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("web service missing from static plan");

    expect(web.type).toBe("static:nginx");
    expect(web.environment.LANDO_WEBROOT).toBe("/app/dist");
    expect(serviceAppMount(web)?.readOnly).toBe(true);
    expect(web.endpoints).toEqual([
      {
        kind: "internal",
        port: 80,
        protocol: "http",
        name: "web",
        primary: true,
        scan: { path: "/", okCodes: [] },
      },
    ]);
  });

  test("`lando curl` tooling alias fetches a known file from the static service via provider.exec", async () => {
    const fileBody = "<!doctype html><html><body>hello</body></html>\n";
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { web: { type: "static", webroot: "/app/dist" } },
      tooling: {
        curl: {
          service: "web",
          cmd: ["sh", "-c", 'curl -sf "http://localhost:80/$1"', "curl"],
        },
      },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: fileBody }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "curl", input: { _tag: "RawArgv", argv: ["index.html"] } }).pipe(
        Effect.provide(layer),
      ),
    );

    expect(result.tool).toBe("curl");
    expect(result.service).toBe("web");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(fileBody);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("web");
    expect(calls[0]?.command).toEqual([
      "sh",
      "-c",
      'curl -sf "http://localhost:80/$1"',
      "curl",
      "index.html",
    ]);
  });
});
