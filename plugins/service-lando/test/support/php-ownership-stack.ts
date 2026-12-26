import { expect } from "bun:test";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { resolveContainerHelper } from "@lando/container-runtime/container-helper/assets";
import * as Registry from "@lando/engine/plugins/registry";
import { buildKeyForService } from "@lando/engine/services/build-key";
import * as FileSystem from "@lando/engine/services/file-system";
import * as Planner from "@lando/engine/services/planner";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { buildArtifactWithSources } from "@lando/engine/testing/build-source-store";
import { makeTestStateStore, recordCreatedVolume } from "@lando/engine/testing/state-store";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { makeLandoPaths } from "@lando/paths";
import { bringDown, bringUp, layer as providerLayer } from "@lando/provider-lando";
import { emitLandofileYaml } from "@lando/sdk/landofile";
import {
  type CurrentExecutableAppPlan,
  LandofileShape,
  type ProviderCapabilities,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProvider } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as ServiceLando from "../../src/index.ts";
import { acquireTempAppRoot, writeFixture } from "./live-app-scope.ts";
import { liveBuildLabels, makeLiveBuildApi } from "./live-build-cache.ts";
import { PhpAcceptanceError, type PhpEvidence } from "./php-ownership-evidence.ts";

export const web = ServiceName.make("web");
export const canonicalBase = "docker.io/library/php:8.3-apache-bookworm";
export const phpPage = `<?php
preg_match('/^Uid:\\s+\\d+\\s+(\\d+)/m', file_get_contents('/proc/self/status'), $uid);
header('X-Effective-Uid: ' . $uid[1]);
if (isset($_GET['marker'])) { error_log('php-error-' . $_GET['marker']); }
echo 'php-ownership:' . PHP_SAPI;
`;

export const buildSteps = (service: ServicePlan) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      buildSteps: Schema.Array(Schema.Struct({ id: Schema.String, phase: Schema.String })),
    }),
  )(service.extensions["@lando/core/service-features"]).buildSteps;

export const requireWeb = (plan: CurrentExecutableAppPlan) => {
  const service = plan.services[web];
  if (service === undefined) throw new PhpAcceptanceError({ phase: "plan", message: "Missing web service" });
  return service;
};

export type PhpStack = {
  readonly plan: CurrentExecutableAppPlan;
  readonly authoredPlan: CurrentExecutableAppPlan;
  readonly api: ReturnType<typeof makeLiveBuildApi>;
};

export type PhpFixture = {
  readonly service: Readonly<Record<string, unknown>>;
  readonly dockerfile?: string;
};

export const planOwnershipFixture = Effect.fn("ServiceOwnership.plan")(function* (
  root: string,
  fixture: { readonly id: string; readonly services: Readonly<Record<string, PhpFixture["service"]>> },
  capabilities: ProviderCapabilities,
) {
  const authored = Schema.decodeUnknownSync(LandofileShape)({
    name: fixture.id,
    runtime: 4,
    provider: "lando",
    router: { enabled: false },
    services: fixture.services,
  });
  yield* writeFixture(root, ".lando.yml", emitLandofileYaml(Schema.encodeSync(LandofileShape)(authored)));
  const file = join(root, ".lando.yml");
  const loaded = yield* loadAuthoredDocuments(
    [{ file, value: Schema.encodeSync(LandofileShape)(authored) }],
    { appRoot: root, file },
  );
  return yield* planWithCapabilities(loaded, capabilities).pipe(
    Effect.provide(Planner.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths())))),
    Effect.provide(
      Layer.mergeAll(ServiceLando.services, Registry.layerWith({}, [ServiceLando.plugin]), FileSystem.layer),
    ),
  );
});

export const planPhpFixture = (
  root: string,
  fixture: { readonly id: string; readonly service: PhpFixture["service"] },
  capabilities: ProviderCapabilities,
) =>
  planOwnershipFixture(
    root,
    {
      id: fixture.id,
      services: {
        web: { type: "php:8.3", via: "apache", port: 8080, tls: { cert: false }, ...fixture.service },
      },
    },
    capabilities,
  );

export const acquirePhpStack = Effect.fn("PhpAcceptance.acquire")(function* (
  socketPath: string,
  fixture: PhpFixture,
  evidence: PhpEvidence,
) {
  evidence.phase = "plan";
  const root = yield* acquireTempAppRoot(`${evidence.id}-`);
  yield* Effect.promise(() => chmod(root, 0o755));
  yield* writeFixture(root, "index.php", phpPage);
  if (fixture.dockerfile !== undefined) yield* writeFixture(root, "Dockerfile", fixture.dockerfile);
  const api = makeLiveBuildApi(socketPath);
  const stateStore = makeTestStateStore();
  const endpointNamespace = socketPath.startsWith("/") ? `unix://${socketPath}` : socketPath;
  const pathsLayer = Layer.succeed(PathsService, makeLandoPaths());
  const provider = yield* RuntimeProvider.pipe(
    Effect.provide(
      providerLayer({
        platform: "linux",
        socketPath,
        podmanApi: api,
        resolveContainerHelper: (target) => resolveContainerHelper(target).pipe(Effect.provide(pathsLayer)),
        sanitizeAppliedPlan: stripHostProxyRunLando,
      }),
    ),
  );
  const authoredPlan = yield* planPhpFixture(
    root,
    { id: evidence.id, service: fixture.service },
    provider.capabilities,
  );
  // Transport isolation only: keep the real service/build plan, but never create or join a global network.
  const isolatedPlan = {
    ...authoredPlan,
    networking: { perAppBridge: authoredPlan.networking?.perAppBridge ?? null },
  };
  // Register BEFORE build/apply: even a partially failed bringUp owns resources needing teardown.
  evidence.cleanup = "pending";
  yield* Effect.addFinalizer(() =>
    bringDown(isolatedPlan, { api, volumes: true, purgeCaches: true }).pipe(
      Effect.provide(makeTestStateStore().layer),
      Effect.timeout("60 seconds"),
      Effect.tap((result) =>
        Effect.sync(() => {
          evidence.cleanup = "completed";
          evidence.facts.cleanupChanged = result.changed;
        }),
      ),
      Effect.tapCause(() =>
        Effect.sync(() => {
          evidence.cleanup = "failed";
        }),
      ),
      Effect.orDie,
    ),
  );
  evidence.facts.app = authoredPlan.id;
  evidence.facts.provider = authoredPlan.provider;
  evidence.facts.ownedStores = authoredPlan.stores.map((store) => store.name);
  evidence.facts.ownedNetwork = isolatedPlan.networking.perAppBridge?.name ?? "";
  const service = requireWeb(authoredPlan);
  evidence.phase = "build";
  const buildKey = yield* buildKeyForService(provider, service);
  const artifact = yield* Effect.promise(() =>
    buildArtifactWithSources(provider, {
      labels: liveBuildLabels(),
      app: authoredPlan.id,
      service: web,
      plan: authoredPlan,
      buildKey,
      ref: `lando-build-test-${crypto.randomUUID()}-php-ownership`,
    }),
  );
  evidence.facts.builtRef = artifact.ref;
  const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
    ...isolatedPlan,
    services: {
      ...authoredPlan.services,
      [web]: makeServicePlanFixture({ ...service, artifact: { kind: "ref", ref: artifact.ref } }),
    },
    primaryService: isolatedPlan.primaryService,
  });
  evidence.phase = "start";
  const started = yield* bringUp(plan, {
    api,
    endpointNamespace,
    locateVolume: provider.locateVolume,
    onVolumeCreated: (fact) =>
      recordCreatedVolume(provider, plan, fact).pipe(Effect.provide(stateStore.layer)),
    resolveContainerHelper: (target) => resolveContainerHelper(target).pipe(Effect.provide(pathsLayer)),
    helperTarget: { os: "linux", arch: process.arch === "arm64" ? "arm64" : "x64" },
  }).pipe(Effect.provide(stateStore.layer));
  expect(started.changed).toBe(true);
  return { plan, authoredPlan, api } satisfies PhpStack;
});
