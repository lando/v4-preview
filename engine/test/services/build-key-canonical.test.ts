import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContextContentDigest } from "@lando/container-runtime/image-build";
import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  BuildOrchestrator,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type StateBucketSpec,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import * as FileStateStore from "@lando/state-store/service";
import { DateTime, Effect, Layer } from "effect";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { appBuildKeyForStep, buildKeyForService } from "../../src/services/build-key.ts";
import * as AppBuildOrchestrator from "../../src/services/build-orchestrator.ts";
import * as AppEventService from "../../src/services/event-service.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { CORE_VERSION } from "../../src/version.ts";

const provider = {
  ...TestRuntimeProvider,
  id: ProviderId.make("test"),
  version: "1.0.0",
  platform: "linux",
} satisfies RuntimeProviderShape;
const service: ServicePlan = {
  name: ServiceName.make("web"),
  type: "node",
  provider: provider.id,
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata: { resolvedAt: DateTime.makeUnsafe("2026-10-02T00:00:00Z"), source: "canonical", runtime: 4 },
  extensions: {},
};
const key = (input: ServicePlan) => Effect.runPromise(buildKeyForService(provider, input));

test("hashes independently specified UTF-16 bytes for provider environment tuples in app-step keys", () => {
  const input = { ...service, environment: { a: "a", B: "B", é: "accent", "2": "two", "10": "ten" } };
  const fingerprint = appBuildKeyForStep({ command: ["true"], service: input, stepId: "compile" });
  expect(fingerprint).toBe(
    sha256Hex(
      `{"command":["true"],"landoVersion":${JSON.stringify(CORE_VERSION)},"service":{"environment":[["10","ten"],["2","two"],["B","B"],["a","a"],["é","accent"]],"mounts":[],"name":"web"},"stepId":"compile"}`,
    ),
  );
});

test("hashes only image inputs into the image key", async () => {
  const input = {
    ...service,
    environment: { a: "a" },
    command: ["serve"],
    entrypoint: ["/entry"],
    workingDirectory: PortablePath.make("/srv"),
    mounts: [
      {
        type: "bind" as const,
        source: "/host/a",
        target: PortablePath.make("/app/a"),
        readOnly: false,
        realization: "passthrough" as const,
      },
    ],
  };
  expect(await key(input)).toBe(
    sha256Hex(
      `{"landoVersion":${JSON.stringify(CORE_VERSION)},"provider":{"id":"test","platform":"linux","version":"1.0.0"},"service":{"buildSteps":[],"configSources":[],"name":"web","type":"node"}}`,
    ),
  );
});

test("distinguishes literal secret-looking commands from bindings while preserving embedded text", () => {
  const input = { service, stepId: "compile" };
  const whole = appBuildKeyForStep({ ...input, command: "${secret:TOKEN}" });
  const object = appBuildKeyForStep({ ...input, command: { _tag: "SecretRef", reference: "TOKEN" } });
  const embedded = appBuildKeyForStep({ ...input, command: "echo ${secret:TOKEN}" });
  expect(whole).not.toBe(object);
  expect(whole).toBe(
    sha256Hex(
      `{"command":"\u0024{secret:TOKEN}","landoVersion":${JSON.stringify(CORE_VERSION)},"service":{"environment":[],"mounts":[],"name":"web"},"stepId":"compile"}`,
    ),
  );
  expect(embedded).not.toBe(appBuildKeyForStep({ ...input, command: "echo TOKEN" }));
  expect(embedded).toBe(
    sha256Hex(
      `{"command":"echo \u0024{secret:TOKEN}","landoVersion":${JSON.stringify(CORE_VERSION)},"service":{"environment":[],"mounts":[],"name":"web"},"stepId":"compile"}`,
    ),
  );
});

test("sorts build-arg tuples by UTF-16 and preserves literal secret-looking arguments", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-canonical-args-"));
  try {
    await writeFile(join(root, "Dockerfile"), "FROM alpine\n");
    const contentDigest = await buildContextContentDigest(root);
    const input: ServicePlan = {
      ...service,
      artifact: {
        kind: "build",
        context: AbsolutePath.make(root),
        args: { a: "embedded ${secret:TOKEN}", B: "${secret:TOKEN}", "2": "two", "10": "ten" },
      },
    };
    const fingerprint = await key(input);
    expect(fingerprint).toBe(
      sha256Hex(
        `{"landoVersion":${JSON.stringify(CORE_VERSION)},"provider":{"id":"test","platform":"linux","version":"1.0.0"},"service":{"artifact":{"args":[["10","ten"],["2","two"],["B","\u0024{secret:TOKEN}"],["a","embedded \u0024{secret:TOKEN}"]],"contentDigest":${JSON.stringify(contentDigest)},"kind":"build"},"buildSteps":[],"configSources":[],"name":"web","type":"node"}}`,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves command order when app-step inputs have the same tokens", () => {
  const original = appBuildKeyForStep({ command: ["serve", "web"], service, stepId: "run" });
  const reordered = appBuildKeyForStep({ command: ["web", "serve"], service, stepId: "run" });
  expect(reordered).not.toBe(original);
});

test("preserves mount order when app-step mounts have the same members", () => {
  const mounts = ["a", "B"].map((name) => ({
    type: "bind" as const,
    source: `/host/${name}`,
    target: PortablePath.make(`/app/${name}`),
    readOnly: false,
    realization: "passthrough" as const,
  }));
  const appKey = (input: ServicePlan) =>
    appBuildKeyForStep({ command: ["true"], service: input, stepId: "run" });
  const original = appKey({ ...service, mounts });
  const reordered = appKey({ ...service, mounts: [...mounts].reverse() });
  expect(reordered).not.toBe(original);
});

test("preserves build-step order when artifact steps have the same members", async () => {
  const buildSteps = [
    { id: "a", phase: "build", command: "first" },
    { id: "B", phase: "build", command: "second" },
  ];
  const original = await key({ ...service, extensions: { "@lando/core/service-features": { buildSteps } } });
  const reordered = await key({
    ...service,
    extensions: { "@lando/core/service-features": { buildSteps: [...buildSteps].reverse() } },
  });
  expect(reordered).not.toBe(original);
});

test("sorts config source keys by UTF-16 while retaining their content digests", async () => {
  const configSources = [
    { key: "a", digest: "first" },
    { key: "B", digest: "second" },
  ];
  const fingerprint = await key({
    ...service,
    extensions: { "@lando/core/service-features": { configSources } },
  });
  expect(fingerprint).toBe(
    sha256Hex(
      `{"landoVersion":${JSON.stringify(CORE_VERSION)},"provider":{"id":"test","platform":"linux","version":"1.0.0"},"service":{"buildSteps":[],"configSources":[{"digest":"second","key":"B"},{"digest":"first","key":"a"}],"name":"web","type":"node"}}`,
    ),
  );
});

test("does not skip the provider when a version-1 persisted build result has the old changed key", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-canonical-build-"));
  try {
    const oldKey = sha256Hex(
      `{"landoVersion":${JSON.stringify(CORE_VERSION)},"provider":{"id":"test","platform":"linux","version":"1.0.0"},"service":{"buildSteps":[],"configSources":[],"environment":[["a","a"],["B","B"]],"mounts":[],"name":"web","type":"node"}}`,
    );
    const input = { ...service, environment: { a: "a", B: "B" } };
    expect(await key(input)).not.toBe(oldKey);
    let builds = 0;
    const runtime = {
      ...provider,
      buildArtifact: () =>
        Effect.sync(() => {
          builds += 1;
          return { providerId: provider.id, ref: "web:fresh" };
        }),
    };
    const paths = Layer.succeed(PathsService, makeLandoPaths({ userCacheRoot: root, userDataRoot: root }));
    const store = Layer.effect(
      StateStore,
      Effect.map(StateStore, (live) => ({
        ...live,
        open: <A, I>(spec: StateBucketSpec<A, I>) =>
          live.open({ ...spec, root: { path: AbsolutePath.make(root) } }),
      })),
    ).pipe(Layer.provide(FileStateStore.layer.pipe(Layer.provide(BunProcessRunner.layer))));
    const dependencies = Layer.mergeAll(
      paths,
      store,
      AppEventService.layer,
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([provider.id]),
          capabilities: Effect.succeed(provider.capabilities),
          select: () => Effect.succeed(runtime),
        }),
      ),
    );
    const layer = Layer.mergeAll(dependencies, AppBuildOrchestrator.layer.pipe(Layer.provide(dependencies)));
    const plan: AppPlan = {
      id: AppId.make("scratch-canonical"),
      name: "scratch-canonical",
      slug: "scratch-canonical",
      root: AbsolutePath.make(root),
      provider: provider.id,
      services: { [service.name]: input },
      routes: [],
      stores: [],
      fileSync: [],
      metadata: service.metadata,
      extensions: {},
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const bucket = yield* openArtifactBuildResults(yield* StateStore);
        yield* recordArtifactBuildResult(bucket, {
          owner: "scratch-canonical",
          providerId: String(provider.id),
          buildKey: oldKey,
          service: service.name,
          phase: "artifact",
          outcome: "complete",
          durationMs: 1,
          artifactRef: "web:old",
          transcriptPath: AbsolutePath.make(join(root, "old.log")),
        });
      }).pipe(Effect.provide(dependencies)),
    );
    const built = await Effect.runPromise(
      Effect.flatMap(BuildOrchestrator, (orchestrator) => orchestrator.build(plan)).pipe(
        Effect.provide(layer),
      ),
    );
    expect(builds).toBe(1);
    expect(built.services[service.name]?.artifact).toEqual({
      kind: "ref",
      ref: "web:fresh",
      origin: "build",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
