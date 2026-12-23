import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { type LoadScopedLandofile, ServiceName } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { loadBuiltinRecipe } from "./recipe-output.ts";

export const bundledSimpletestBaseUrl = async (id: string, answers: Readonly<Record<string, unknown>>) => {
  const root = await mkdtemp(join(tmpdir(), "drupal-testing-"));
  try {
    return await simpletestBaseUrl(await loadBuiltinRecipe(id, answers, root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

export const simpletestBaseUrl = async (landofile: LoadScopedLandofile) => {
  const plan = await Effect.runPromise(
    planWithCapabilities(landofile, {
      ...TestRuntimeProvider.capabilities,
      composeKnobs: { supported: ["shm_size"] },
    }).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
      Effect.provide(BunFileSystem.layer),
    ),
  );
  return plan.services[ServiceName.make("appserver")]?.environment.SIMPLETEST_BASE_URL;
};
