import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLandofileIncludes } from "@lando/landofile/includes";
import { buildLandofileLoadScope } from "@lando/landofile/pipeline/materialize";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import { landofileRuntimeInputs } from "../../src/composition.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { appSteps } from "../../src/services/build-app-plan.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { pathsServiceLayer } from "../paths-service.ts";

test.each([
  ["VALUE: first", "VALUE: second", false],
  ["VALUE: '${secret:FIRST}'", "VALUE: '${secret:SECOND}'", false],
  ["VALUE: first", "VALUE: first # comment", true],
  ["LANDO_APP_NAME: first", "LANDO_APP_NAME: second", true],
  ["HTTP_PROXY: http://first", "HTTP_PROXY: http://second", true],
] as const)("app build identity tracks effective profile env: %s to %s", async (before, after, equal) => {
  const root = await mkdtemp(join(tmpdir(), "lando-profile-app-key-"));
  const includesRoot = join(root, "includes");
  const stateStore = makeStateStore({
    privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
  });
  const layer = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(Layer.merge(PluginRegistryLayer.layer, BunFileSystem.layer), pathsServiceLayer()),
    ),
  );
  const keyFor = async (env: string) => {
    await writeFile(
      join(includesRoot, "profile.yml"),
      `services:\n  web:\n    type: compose\n    image: alpine:3.21\n    home: false\n    environment:\n      ${env}\n    build:\n      app:\n        - echo build\n`,
    );
    const plan = await Effect.runPromise(
      Effect.gen(function* () {
        const authored = { name: "profile-app-key", includes: ["user:profile.yml"] };
        const loadScope = yield* buildLandofileLoadScope([
          { file: join(root, ".lando.yml"), value: authored },
        ]);
        const landofile = yield* resolveLandofileIncludes({
          landofile: authored,
          loadScope,
          appRoot: root,
          cacheRoot: join(root, "cache"),
          ports: { ...landofileRuntimeInputs().ports, resolveUserIncludesDir: () => includesRoot },
          stateStore,
        });
        return yield* planWithCapabilities(landofile, TestRuntimeProvider.capabilities);
      }).pipe(Effect.provide(layer)),
    );
    const steps = appSteps(plan);
    expect(steps).toHaveLength(1);
    return steps[0]?.step.buildKey;
  };
  try {
    await mkdir(includesRoot);
    const original = await keyFor(before);
    const changed = await keyFor(after);
    expect(changed === original).toBe(equal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
