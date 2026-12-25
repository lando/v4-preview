import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import { deriveAppPlanCacheKey } from "../../src/cache/app-plan.ts";
import { resolveAppCommandCacheSource } from "../../src/cache/command-index-observations.ts";
import {
  readAppCommandCache,
  readAppCommandCacheForCwdDetailed,
  writeAppCommandCacheStrict,
} from "../../src/cache/command-index-writer.ts";
import { resolveAppIdentity } from "../../src/planner/app-identity.ts";
import { clearAppDataIdentity, recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { APP_DATA_IDENTITY_VERSION } from "../../src/planner/data-identity-location.ts";
import { DEFAULT_APP_NAME } from "../../src/planner/naming.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

test("tooling source reports upgrade guidance for newer app data identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-data-tooling-newer-"));
  try {
    const identity = await Effect.runPromise(resolveAppIdentity(root));
    const paths = makeLandoPaths({ userDataRoot: join(root, "data"), env: {} });
    const directory = join(paths.roots.userDataRoot, "app-data-identity");
    const path = join(directory, `${identity.ownerKey}.json`);
    await mkdir(directory, { recursive: true });
    await writeFile(join(root, ".lando.yml"), "name: newer\nruntime: 4\n");
    await writeFile(
      path,
      JSON.stringify({ version: APP_DATA_IDENTITY_VERSION + 1, writtenBy: "4.15.0", data: {} }),
    );

    const failure = await Effect.runPromise(Effect.flip(resolveAppCommandCacheSource(root, paths.roots)));

    expect(failure).toMatchObject({
      _tag: "CacheError",
      cause: { _tag: "AppDataIdentityError", cause: { reason: "newer-version", path, writtenBy: "4.15.0" } },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["default", "paths", "roots", "env", "state-store"] as const)(
  "tooling follows %s identity records when created or cleared",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-data-tooling-"));
    const cacheRoot = join(root, "cache");
    const identity = await Effect.runPromise(resolveAppIdentity(root));
    const injected = makeLandoPaths({
      userDataRoot: join(root, "injected-data"),
      env: {},
      sources: { user: false, env: false },
    });
    // "roots" mirrors a CLI invocation: compilation gets the invocation's store, cold reads get only its roots.
    const options =
      mode === "roots"
        ? { cwd: root, cacheRoot, roots: injected.roots }
        : mode === "env"
          ? {
              cwd: root,
              env: {
                ...process.env,
                LANDO_USER_DATA_ROOT: injected.roots.userDataRoot,
                LANDO_USER_CACHE_ROOT: cacheRoot,
              },
            }
          : { cwd: root, cacheRoot };
    const paths = Layer.succeed(PathsService, injected);
    const store =
      mode === "state-store"
        ? makeTestStateStore().layer
        : mode === "roots" || mode === "env"
          ? DiskStateStore.layerAt(injected.roots)
          : DiskStateStore.layer.pipe(Layer.provide(mode === "paths" ? paths : Layer.empty));
    const reader = mode === "state-store" ? store : mode === "paths" ? paths : Layer.empty;
    const writer = mode === "roots" ? store : reader;
    try {
      await writeFile(join(root, ".lando.yml"), "name: renamed\nruntime: 4\n");
      const writeOptions = { ...options, landofile: { name: "renamed" }, entries: [] };
      const write = () =>
        Effect.runPromise(writeAppCommandCacheStrict(writeOptions).pipe(Effect.provide(writer)));
      const readWritten = () =>
        Effect.runPromise(readAppCommandCache(writeOptions).pipe(Effect.provide(writer)));
      const read = () =>
        Effect.runPromise(readAppCommandCacheForCwdDetailed(options).pipe(Effect.provide(reader)));
      await write();
      expect((await read()).status).toBe("fresh");
      expect(await readWritten()).not.toBeNull();

      await Effect.runPromise(recordAppDataIdentity(identity, "renamed").pipe(Effect.provide(store)));
      expect((await read()).status).toBe("fresh");
      expect(await readWritten()).not.toBeNull();
      await Effect.runPromise(clearAppDataIdentity(identity).pipe(Effect.provide(store)));
      expect((await read()).status).toBe("fresh");

      await Effect.runPromise(recordAppDataIdentity(identity, "original").pipe(Effect.provide(store)));
      expect(await read()).toMatchObject({ status: "stale", staleReason: "source" });
      expect(await readWritten()).toBeNull();
      await write();
      expect((await read()).status).toBe("fresh");
      expect(await readWritten()).not.toBeNull();

      await Effect.runPromise(clearAppDataIdentity(identity).pipe(Effect.provide(store)));
      expect(await read()).toMatchObject({ status: "stale", staleReason: "source" });
    } finally {
      await Effect.runPromise(clearAppDataIdentity(identity).pipe(Effect.provide(store)));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("plan cache keys distinguish the raw data name and app kind", () => {
  const input = {
    appRoot: "/app",
    hostProvider: "test",
    landofile: { name: "current" },
    pluginManifests: [],
  };
  const user = deriveAppPlanCacheKey({ ...input, dataName: "Original", kind: "user" });
  expect(deriveAppPlanCacheKey({ ...input, dataName: "original", kind: "user" })).not.toBe(user);
  expect(deriveAppPlanCacheKey({ ...input, dataName: "Original", kind: "scratch" })).not.toBe(user);
  expect(deriveAppPlanCacheKey({ ...input, dataName: "Original", kind: "global" })).not.toBe(user);
});

test("claiming the default data name of an unnamed app keeps its commands current", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-data-tooling-unnamed-"));
  const { roots } = makeLandoPaths({
    userDataRoot: join(root, "data"),
    env: {},
    sources: { user: false, env: false },
  });
  const store = DiskStateStore.layerAt(roots);
  const options = { cwd: root, cacheRoot: join(root, "cache"), roots };
  try {
    await writeFile(join(root, ".lando.yml"), "runtime: 4\n");
    await Effect.runPromise(
      writeAppCommandCacheStrict({ ...options, landofile: {}, entries: [] }).pipe(Effect.provide(store)),
    );
    const identity = await Effect.runPromise(resolveAppIdentity(root));
    await Effect.runPromise(recordAppDataIdentity(identity, DEFAULT_APP_NAME).pipe(Effect.provide(store)));

    const read = await Effect.runPromise(readAppCommandCacheForCwdDetailed(options));
    expect(read.status).toBe("fresh");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
