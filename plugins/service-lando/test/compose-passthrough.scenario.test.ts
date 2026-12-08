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

describe("compose passthrough — scenario: third-party image with default endpoint and app-root mount", () => {
  test("AppPlanner accepts a third-party image not in the canonical catalog and emits a default endpoint", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: {
        whoami: {
          type: "compose",
          home: false,
          image: "traefik/whoami:v1.10",
          ports: ["8080:80"],
          command: '--port 80 --name "two words"',
          entrypoint: 'worker --label "embedded spaces"',
        },
      },
    });

    const appPlan = await planLandofile(landofile);
    const whoami = appPlan.services[ServiceName.make("whoami")];
    if (whoami === undefined) throw new Error("whoami service missing from compose passthrough plan");

    expect(whoami.type).toBe("compose");
    expect(whoami.command).toEqual(["--port", "80", "--name", "two words"]);
    expect(whoami.entrypoint).toEqual(["worker", "--label", "embedded spaces"]);
    expect(whoami.artifact).toEqual({ kind: "ref", ref: "traefik/whoami:v1.10" });
    expect(whoami.endpoints).toEqual([
      {
        kind: "published",
        port: 80,
        protocol: "tcp",
        publication: { hostPort: 8080 },
      },
    ]);

    // compose is an l337 service and must not inject the LANDO_* env layer.
    // LANDO_HOST_IP is host-reachability realization from provider capability,
    // not part of that env layer, so it is excluded from this check.
    expect(
      Object.keys(whoami.environment).filter(
        (k) => (k === "LANDO" || k.startsWith("LANDO_")) && k !== "LANDO_HOST_IP",
      ),
    ).toEqual([]);
    expect(whoami.environment.LANDO_HOST_IP).toBe("host.lando.internal");

    expect(serviceAppMount(whoami)).toMatchObject({ target: "/app", readOnly: false });
    expect(whoami.mounts.filter((m) => m.type === "bind" && String(m.target) === "/app")).toHaveLength(1);

    expect(appPlan.networking?.perAppBridge).toEqual({ name: "lando-myapp", driver: "bridge" });
  });

  test("`lando whoami-probe` tooling alias routes a curl against the third-party service via provider.exec", async () => {
    const body = "Hostname: whoami\nIP: 172.20.0.2\nUser-Agent: lando-curl\n";
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: {
        whoami: {
          type: "compose",
          home: false,
          image: "traefik/whoami:v1.10",
          ports: ["8080:80"],
        },
      },
      tooling: {
        "whoami-probe": {
          service: "whoami",
          cmd: ["sh", "-c", "curl -sf http://localhost:80/", "whoami-probe"],
        },
      },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: body }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "whoami-probe", input: { _tag: "RawArgv", argv: [] } }).pipe(Effect.provide(layer)),
    );

    expect(result.tool).toBe("whoami-probe");
    expect(result.service).toBe("whoami");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Hostname: whoami");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("whoami");
  });

  test("third-party image with appMount: false skips the app-root bind and the LANDO_APP_ROOT env", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: {
        sidekick: {
          type: "compose",
          home: false,
          image: "traefik/whoami:v1.10",
          appMount: false,
          ports: ["9090:80"],
        },
      },
    });

    const appPlan = await planLandofile(landofile);
    const sidekick = appPlan.services[ServiceName.make("sidekick")];
    if (sidekick === undefined) throw new Error("sidekick service missing from compose passthrough plan");

    expect(serviceAppMount(sidekick)).toBeUndefined();
    expect(sidekick.mounts).toEqual([]);
    expect(
      Object.keys(sidekick.environment).filter(
        (k) => (k === "LANDO" || k.startsWith("LANDO_")) && k !== "LANDO_HOST_IP",
      ),
    ).toEqual([]);
    expect(sidekick.environment.LANDO_HOST_IP).toBe("host.lando.internal");
    expect(sidekick.endpoints).toEqual([
      {
        kind: "published",
        port: 80,
        protocol: "tcp",
        publication: { hostPort: 9090 },
      },
    ]);
    expect(appPlan.networking?.perAppBridge).toEqual({ name: "lando-myapp", driver: "bridge" });
  });
});
