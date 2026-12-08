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

describe("meilisearch service type — scenario: index create + document post + query via lando meili tooling", () => {
  test("AppPlanner produces a meilisearch plan with HTTP endpoint, persistent storage, and /health healthcheck", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { search: { type: "meilisearch", home: false } },
    });

    const appPlan = await planLandofile(landofile);
    const search = appPlan.services[ServiceName.make("search")];
    if (search === undefined) throw new Error("search service missing from meilisearch plan");

    expect(search.type).toBe("meilisearch");
    expect(search.artifact).toEqual({
      kind: "ref",
      ref: "getmeili/meilisearch:v1.11",
    });
    expect(search.endpoints).toEqual([
      {
        kind: "internal",
        port: 7700,
        protocol: "http",
        name: "search",
        primary: true,
        scan: { path: "/", okCodes: [] },
      },
    ]);
    const volumes = search.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--search--meilisearch-data");
    expect(search.healthcheck?.kind).toBe("command");
    expect(search.healthcheck?.command).toEqual(["sh", "-c", "curl -sf http://localhost:7700/health"]);
    expect(search.environment.LANDO_SERVICE_TYPE).toBe("meilisearch");
    expect(search.environment.MEILI_MASTER_KEY).toBe("lando");
    expect(search.environment.MEILI_NO_ANALYTICS).toBe("true");
    expect(search.environment.MEILI_ENV).toBe("development");
  });

  test("`lando meili create-index` tooling alias creates a Meilisearch index via provider.exec", async () => {
    const createOutput =
      '{"taskUid":0,"indexUid":"movies","status":"enqueued","type":"indexCreation","enqueuedAt":"2026-05-28T12:00:00Z"}\n';
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { search: { type: "meilisearch" } },
      tooling: {
        meili: {
          service: "search",
          cmd: [
            "sh",
            "-c",
            'op="$1"; shift; name="$1"; shift; curl -sf -X POST -H "Authorization: Bearer $${MEILI_MASTER_KEY}" -H "Content-Type: application/json" --data "{\\"uid\\":\\"$${name}\\"}" "http://localhost:7700/indexes"',
            "meili",
          ],
        },
      },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: createOutput }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "meili", input: { _tag: "RawArgv", argv: ["create-index", "movies"] } }).pipe(
        Effect.provide(layer),
      ),
    );

    expect(result.tool).toBe("meili");
    expect(result.service).toBe("search");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(createOutput);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("search");
    expect(calls[0]?.command?.[0]).toBe("sh");
    expect(calls[0]?.command?.[1]).toBe("-c");
    expect(calls[0]?.command?.[3]).toBe("meili");
    expect(calls[0]?.command?.[4]).toBe("create-index");
    expect(calls[0]?.command?.[5]).toBe("movies");
  });

  test("`lando meili add-document` tooling alias posts a JSON document via provider.exec", async () => {
    const addOutput =
      '{"taskUid":1,"indexUid":"movies","status":"enqueued","type":"documentAdditionOrUpdate","enqueuedAt":"2026-05-28T12:01:00Z"}\n';
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { search: { type: "meilisearch" } },
      tooling: {
        meili: {
          service: "search",
          cmd: [
            "sh",
            "-c",
            'op="$1"; shift; name="$1"; shift; body="$1"; shift; curl -sf -X POST -H "Authorization: Bearer $${MEILI_MASTER_KEY}" -H "Content-Type: application/json" --data "$${body}" "http://localhost:7700/indexes/$${name}/documents"',
            "meili",
          ],
        },
      },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: addOutput }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({
        name: "meili",
        input: { _tag: "RawArgv", argv: ["add-document", "movies", '[{"id":1,"title":"Casablanca"}]'] },
      }).pipe(Effect.provide(layer)),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(addOutput);
    expect(calls[0]?.command?.[4]).toBe("add-document");
    expect(calls[0]?.command?.[5]).toBe("movies");
    expect(calls[0]?.command?.[6]).toBe('[{"id":1,"title":"Casablanca"}]');
  });

  test("`lando meili search` tooling alias queries a Meilisearch index via provider.exec", async () => {
    const searchOutput =
      '{"hits":[{"id":1,"title":"Casablanca"}],"query":"casa","processingTimeMs":1,"limit":20,"offset":0,"estimatedTotalHits":1}\n';
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { search: { type: "meilisearch" } },
      tooling: {
        meili: {
          service: "search",
          cmd: [
            "sh",
            "-c",
            'op="$1"; shift; name="$1"; shift; q="$1"; shift; curl -sf -X POST -H "Authorization: Bearer $${MEILI_MASTER_KEY}" -H "Content-Type: application/json" --data "{\\"q\\":\\"$${q}\\"}" "http://localhost:7700/indexes/$${name}/search"',
            "meili",
          ],
        },
      },
    });
    const appPlan = await planLandofile(landofile);

    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: searchOutput }]);
    const layer = makeToolingLayer({ landofile, plan: appPlan, provider });

    const result = await Effect.runPromise(
      runTooling({ name: "meili", input: { _tag: "RawArgv", argv: ["search", "movies", "casa"] } }).pipe(
        Effect.provide(layer),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(searchOutput);
    expect(calls[0]?.command?.[4]).toBe("search");
    expect(calls[0]?.command?.[5]).toBe("movies");
    expect(calls[0]?.command?.[6]).toBe("casa");
  });
});
