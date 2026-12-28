import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withResolvedCwd } from "@lando/landofile/app-resolution";
import { resolveLandoRoots } from "@lando/paths";
import { CommandRegistry, LandofileService } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import { readFreshAppCommandCacheForCwd } from "../../src/cache/command-index-writer.ts";
import { resolveAppIdentity } from "../../src/planner/app-identity.ts";
import { recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import * as CommandRegistryLayer from "../../src/services/command-registry.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";

test("live registry retains TypeScript and included disable sources in its command cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-registry-source-"));
  const file = join(root, ".lando.ts");
  const included = join(root, "tasks.yml");
  try {
    await writeFile(
      file,
      'export default { name: "sources", tooling: { off: false }, includes: [{ kind: "tooling", namespace: "extra", source: "./tasks.yml", flatten: true }] };',
    );
    await writeFile(included, "tooling:\n  included: false\n");
    const loaded = await Effect.runPromise(
      loadLandofileLayers(root, file).pipe(
        Effect.provide(makeTestStateStore().layer),
        Effect.provide(approvedTypeScriptFixture(root)),
      ),
    );
    const cached = await Effect.runPromise(
      withResolvedCwd(
        root,
        Effect.gen(function* () {
          yield* Effect.flatMap(CommandRegistry, (registry) => registry.list).pipe(
            Effect.provide(
              CommandRegistryLayer.layer.pipe(
                Layer.provide(
                  Layer.succeed(LandofileService, LandofileService.of({ discover: Effect.succeed(loaded) })),
                ),
              ),
            ),
          );
          return yield* readFreshAppCommandCacheForCwd({ cwd: root });
        }),
      ),
    );
    expect(cached?.entries).toEqual([
      {
        id: "app:included",
        summary: "",
        visibility: "public",
        sourceKind: "tooling",
        _tag: "Disabled",
        source: { path: included, task: "included" },
      },
      {
        id: "app:off",
        summary: "",
        visibility: "public",
        sourceKind: "tooling",
        _tag: "Disabled",
        source: { path: file, task: "off" },
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registry writes an index fresh under the invocation's data root", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-registry-roots-"));
  try {
    const file = join(root, ".lando.yml");
    await writeFile(file, "name: renamed\ntooling:\n  off: false\n");
    const env = {
      ...process.env,
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
    };
    const roots = resolveLandoRoots({ env });
    const identity = await Effect.runPromise(resolveAppIdentity(root));
    await Effect.runPromise(
      recordAppDataIdentity(identity, "original").pipe(Effect.provide(DiskStateStore.layerAt(roots))),
    );
    const loaded = await Effect.runPromise(
      loadLandofileLayers(root, file).pipe(Effect.provide(makeTestStateStore().layer)),
    );
    await Effect.runPromise(
      withResolvedCwd(
        root,
        Effect.flatMap(CommandRegistry, (registry) => registry.list).pipe(
          Effect.provide(
            CommandRegistryLayer.layer.pipe(
              Layer.provide(
                Layer.succeed(LandofileService, LandofileService.of({ discover: Effect.succeed(loaded) })),
              ),
            ),
          ),
          Effect.provideService(HostExecutionDefaults, { cwd: root, env, platform: process.platform }),
        ),
      ),
    );
    const cached = await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: root, env, roots }));
    expect(cached?.entries.map((entry) => entry.id)).toEqual(["app:off"]);
    expect(await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: root, env }))).toEqual(cached);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
