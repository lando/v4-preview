import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import * as RedactionServiceLayer from "@lando/redaction/service";
import { GlobalConfig, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  type ArtifactBuildRequest,
  BuildOrchestrator,
  ConfigService,
  EventService,
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Queue, Schema } from "effect";
import * as BuildOrchestratorLayer from "../../src/services/build-orchestrator.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { GlobalConfigSources } from "../../src/services/config.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const PASSWORD = "s3cret-proxy-word";
const providerId = ProviderId.make("test");

const plan = makeAppPlanFixture({
  provider: providerId,
  services: Object.fromEntries(
    ["web", "db"].map((name) => [
      name,
      makeServicePlanFixture({
        name: ServiceName.make(name),
        type: "node",
        provider: providerId,
        artifact: { kind: "ref", ref: "debian:12" },
        extensions: {
          "@lando/core/service-features": { buildSteps: [{ phase: "build", command: "true" }] },
        },
      }),
    ]),
  ),
});

/** Builds the two-service app with `network` configured and reports everything the run left behind. */
const build = async (input: {
  readonly network: unknown;
  readonly env?: Readonly<Record<string, string>>;
  readonly envSource?: boolean;
}) => {
  const root = await mkdtemp(join(tmpdir(), "lando-build-proxy-"));
  try {
    const requests: ArtifactBuildRequest[] = [];
    const warnings = makeCommandWarnings();
    const config = Schema.decodeUnknownSync(GlobalConfig)({ network: input.network });
    const provider = {
      ...TestRuntimeProvider,
      buildArtifact: (request: ArtifactBuildRequest) =>
        Effect.gen(function* () {
          requests.push(request);
          yield* request.onOutput?.(`fetching through ${request.proxy?.https}\n`) ?? Effect.void;
          return { providerId, ref: request.ref };
        }),
    };
    const dependencies = Layer.mergeAll(
      LandoEventService.layer,
      RedactionServiceLayer.RedactionService.layer,
      Layer.succeed(
        PathsService,
        makeLandoPaths({ platform: "linux", home: root, env: {}, userCacheRoot: root, userDataRoot: root }),
      ),
      Layer.succeed(
        ConfigService,
        ConfigService.of({
          load: Effect.succeed(config),
          get: <K extends keyof GlobalConfig>(key: K) => Effect.succeed(config[key]),
        }),
      ),
      Layer.succeed(GlobalConfigSources, {
        env: input.env ?? {},
        platform: "linux",
        sources: { user: true, env: input.envSource ?? true },
      }),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([providerId]),
          select: () => Effect.succeed(provider),
        }),
      ),
      Layer.succeed(StateStore, makeTestStateStore().service),
    );
    const { built, events } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* (yield* EventService).subscribeQueue;
          const built = yield* (yield* BuildOrchestrator).build(plan);
          return { built, events: yield* Queue.clear(queue) };
        }),
      ).pipe(
        Effect.provideService(CommandWarnings, warnings),
        Effect.provide(
          Layer.mergeAll(dependencies, BuildOrchestratorLayer.layer.pipe(Layer.provide(dependencies))),
        ),
      ),
    );
    const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) =>
      entry.isFile(),
    );
    const written = await Promise.all(
      files.map((file) => readFile(join(file.parentPath, file.name), "utf8")),
    );
    return {
      requests,
      warnings: await Effect.runPromise(warnings.list),
      persisted: JSON.stringify([
        built.plan,
        [...events],
        requests.map(({ plan, labels }) => ({ plan, labels })),
      ]),
      transcripts: written.join("\n"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const REMOTE = `http://user:${PASSWORD}@proxy.example.test:8080`;

test.each([REMOTE, REMOTE.slice("http://".length)])(
  "builds use the proxy %s although services do not take it, and its password stays out of every record",
  async (url) => {
    const direct = await build({ network: {} });
    const proxied = await build({
      network: {
        proxy: { http: url, https: url, noProxy: ["corp.example.test"], injectIntoServices: false },
      },
    });

    expect(direct.requests.map(({ proxy }) => proxy)).toEqual([undefined, undefined]);
    expect(proxied.requests).toHaveLength(2);
    for (const { proxy } of proxied.requests) {
      expect(proxy).toMatchObject({ http: url, https: url });
      expect(proxy?.noProxy).toEqual(expect.arrayContaining(["corp.example.test", "localhost", ".internal"]));
    }
    expect(proxied.requests.map(({ buildKey }) => buildKey).sort()).toEqual(
      direct.requests.map(({ buildKey }) => buildKey).sort(),
    );
    expect(proxied.transcripts).toContain("fetching through");
    expect(proxied.transcripts).not.toContain(PASSWORD);
    expect(proxied.persisted).not.toContain(PASSWORD);
    expect(proxied.warnings).toEqual([]);
  },
);

test.each([
  ["localhost", "http://"],
  ["127.0.0.1", "http://"],
  ["[::1]", "http://"],
  ["127.0.0.1", ""],
])("leaves out a proxy at %s, which a build cannot reach, and warns once", async (host, scheme) => {
  const { requests, warnings } = await build({
    network: { proxy: { http: `${scheme}user:${PASSWORD}@${host}:3128`, https: REMOTE } },
  });

  expect(requests.map(({ proxy }) => proxy)).toEqual([
    expect.not.objectContaining({ http: expect.anything() }),
    expect.objectContaining({ https: REMOTE }),
  ]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    code: "LANDO_BUILD_PROXY_UNREACHABLE",
    context: { proxy: `${host}:3128` },
  });
  expect(JSON.stringify(warnings)).not.toContain(PASSWORD);
});

test.each([
  [true, REMOTE],
  [false, undefined],
])(
  "reads proxy environment variables only when environment sources are on (%s)",
  async (envSource, https) => {
    const { requests } = await build({ network: {}, env: { HTTPS_PROXY: REMOTE }, envSource });

    expect(requests.map(({ proxy }) => proxy?.https)).toEqual([https, https]);
  },
);
