import { describe, expect, test } from "bun:test";
import { runTooling } from "@lando/engine/operations/tooling";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import * as ProviderExecToolingEngine from "@lando/engine/services/tooling-engine";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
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
  readonly env?: Readonly<Record<string, string>>;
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
      calls.push({
        service: String(target.service),
        command: spec.command,
        ...(spec.env === undefined ? {} : { env: spec.env }),
      });
      const response = responses[i] ?? { exitCode: 0 };
      i += 1;
      return Effect.succeed({
        exitCode: response.exitCode,
        stdout: response.stdout ?? "",
        stderr: response.stderr ?? "",
      });
    },
    execStream: (target, spec) => {
      calls.push({
        service: String(target.service),
        command: spec.command,
        ...(spec.env === undefined ? {} : { env: spec.env }),
      });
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
  readonly onDiscover?: () => void;
}) => {
  const landofileLayer = Layer.succeed(
    LandofileService,
    LandofileService.of({
      discover: Effect.sync(() => {
        options.onDiscover?.();
        return compileTestLandofile(options.landofile);
      }),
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

describe("go service type — scenario: minimal HTTP server + lando go version tooling", () => {
  test("AppPlanner produces a go:1.22 plan exposing an HTTP endpoint and bind-mounted source", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { web: { type: "go:1.22" } },
    });

    const appPlan = await planLandofile(landofile);
    const web = appPlan.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("web service missing from go plan");

    expect(web.type).toBe("go:1.22");
    expect(web.endpoints).toEqual([
      {
        kind: "internal",
        port: 8080,
        protocol: "http",
        name: "web",
        primary: true,
        scan: { path: "/", okCodes: [] },
      },
    ]);
    expect(web.healthcheck).toBeUndefined();
    expect(String(web.workingDirectory)).toBe("/app");
    expect(String(serviceAppMount(web)?.target)).toBe("/app");
    // The default HTTPS route makes the service trust the local root, which is its only other bind.
    expect(
      web.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([
      expect.objectContaining({
        type: "bind",
        origin: "derived",
        target: "/etc/lando/certs/lando-local-ca.pem",
      }),
    ]);
    expect(web.environment.LANDO_SERVICE_TYPE).toBe("go:1.22");
    expect(web.environment.LANDO_APP_ROOT).toBe("/app");
    expect(web.environment.GOPATH).toBe("/go");
    expect(web.environment.CGO_ENABLED).toBe("0");
  });

  test("AppPlanner exposes the go web service as primary so lando go ... resolves to it without service: in tooling", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { web: { type: "go:1.22" } },
    });
    const appPlan = await planLandofile(landofile);
    const web = appPlan.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("web service missing");
    expect(appPlan.primaryService).toBe(web.name);
  });

  test("`lando go version` tooling alias routes through provider.exec to the go service", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { web: { type: "go:1.22" } },
      tooling: { go: { service: "web", cmd: "go" } },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "go version go1.22.0 linux/amd64\n" }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "go", input: { _tag: "RawArgv", argv: ["version"] } }).pipe(Effect.provide(layer)),
    );

    expect(result.tool).toBe("go");
    expect(result.service).toBe("web");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("go version go1.22.0 linux/amd64\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("web");
    expect(calls[0]?.command).toEqual(["sh", "-c", 'go "$@"', "lando-tooling", "version"]);
  });

  test("`lando go build ./...` passes through args while keeping the go service target", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { web: { type: "go:1.23" } },
      tooling: { go: { service: "web", cmd: ["go"] } },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "" }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "go", input: { _tag: "RawArgv", argv: ["build", "./..."] } }).pipe(
        Effect.provide(layer),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("web");
    expect(calls[0]?.command).toEqual(["go", "build", "./..."]);
  });

  test.each([false, true])("resolved tooling targets retain captured policy enabled=%s", async (enabled) => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      agentEnv: { enabled: !enabled },
      services: { web: { type: "go:1.22" } },
      tooling: { go: { service: "web", cmd: "go" } },
    });
    const capturedLandofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      ...(enabled ? {} : { agentEnv: { enabled: false } }),
      services: { web: { type: "go:1.22" } },
      tooling: { go: { service: "web", cmd: "go" } },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "go version go1.22.0 linux/amd64\n" }]);
    let discoveries = 0;
    const layer = makeToolingLayer({
      landofile,
      plan: appPlan,
      provider,
      onDiscover: () => {
        discoveries++;
      },
    });
    const saved = process.env.CLAUDECODE;
    process.env.CLAUDECODE = "1";
    try {
      const result = await Effect.runPromise(
        runTooling(
          { name: "go", input: { _tag: "RawArgv", argv: ["version"] } },
          {
            plan: appPlan,
            root: AbsolutePath.make(process.cwd()),
            app: { kind: "user", id: appPlan.id, root: appPlan.root },
            landofile: compileTestLandofile(capturedLandofile),
          },
        ).pipe(Effect.provide(layer)),
      );

      expect(result.exitCode).toBe(0);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "CLAUDECODE");
      else process.env.CLAUDECODE = saved;
    }

    expect(calls[0]?.env?.CLAUDECODE).toBe(enabled ? "1" : undefined);
    expect(discoveries).toBe(0);
  });
});
