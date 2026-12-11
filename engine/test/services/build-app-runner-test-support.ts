import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type StateStore,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import * as StateStoreLayer from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import * as BunProcessRunner from "../../src/services/process-runner.ts";

const stateStoreLayer = StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer));

import * as BuildOrchestratorLayer from "../../src/services/build-orchestrator.ts";
import * as LandoEventService from "../../src/services/event-service.ts";

export const providerId = ProviderId.make("test");

export const planWith = (
  stepsByService: Readonly<Record<string, ReadonlyArray<unknown>>>,
  overridesByService: Readonly<Record<string, Omit<Partial<ServicePlan>, "connection" | "nonSqlCreds">>> = {},
): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("app-build-runner"),
    name: "App build runner",
    slug: "app-build-runner",
    root: AbsolutePath.make("/tmp/app-build-runner"),
    provider: providerId,
    services: Object.fromEntries(
      Object.entries(stepsByService).map(([rawName, buildSteps]) => {
        const name = ServiceName.make(rawName);
        return [
          name,
          makeServicePlanFixture({
            name,
            type: "test",
            provider: providerId,
            artifact: { kind: "ref" as const, ref: `test/${rawName}:latest` },
            extensions: { "@lando/core/service-features": { buildSteps } },
            ...overridesByService[rawName],
          }),
        ];
      }),
    ),
    primaryService: undefined,
  });

export const makeLayer = (
  provider: RuntimeProviderShape,
  store: Layer.Layer<StateStore> = stateStoreLayer,
) => {
  const paths = Layer.succeed(PathsService, makeLandoPaths());
  const registry = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
    }),
  );
  // Live registry: values registered by the build's own redaction scope must apply.
  const redaction = Layer.effect(
    RedactionService,
    Effect.sync(() => makeRedactionService()),
  );
  const dependencies = Layer.mergeAll(LandoEventService.layer, paths, registry, store, redaction);
  return Layer.mergeAll(dependencies, BuildOrchestratorLayer.layer.pipe(Layer.provide(dependencies)));
};

export const withTempRoots = async <T>(run: () => Promise<T>): Promise<T> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-app-runner-regression-")));
  const previousCache = process.env.LANDO_USER_CACHE_ROOT;
  const previousData = process.env.LANDO_USER_DATA_ROOT;
  process.env.LANDO_USER_CACHE_ROOT = join(root, "cache");
  process.env.LANDO_USER_DATA_ROOT = join(root, "data");
  try {
    await mkdir(process.env.LANDO_USER_CACHE_ROOT, { recursive: true });
    await mkdir(process.env.LANDO_USER_DATA_ROOT, { recursive: true });
    return await run();
  } finally {
    if (previousCache === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = previousCache;
    if (previousData === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = previousData;
    await rm(root, { recursive: true, force: true });
  }
};
