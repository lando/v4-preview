import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPathsFromRoots } from "@lando/paths";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { makePluginStateStore, resolvePluginStateRoot } from "../../src/plugin.ts";
import { makeStateStore } from "../../src/service.ts";
import { lockTestAccess } from "./lock-test-access.ts";
import { removeDir, tempLockDir } from "./native-lock-support.ts";

const spec = { key: "record.json", schema: Schema.Int, version: 1, lock: "advisory" } as const;
const pathFailure = { _tag: "Failure", failure: { _tag: "StateStoreError", reason: "path" } };
let base: string;
let root: AbsolutePath;
let store: ReturnType<typeof makePluginStateStore>;

beforeEach(async () => {
  base = await tempLockDir();
  root = AbsolutePath.make(join(await realpath(base), "owner"));
  await mkdir(join(root, "locks"), { recursive: true });
  store = makePluginStateStore(makeStateStore({ privateFileAccess: lockTestAccess }), root, lockTestAccess);
});

afterEach(async () => {
  await removeDir(base);
});

test.each(["", ".", ".."])("plugin locks reject the degenerate key %j", async (key) => {
  const result = await Effect.runPromise(
    Effect.result(
      store.withLock(
        key,
        Effect.promise(() => Bun.file(`${root}.lck`).exists()),
        { timeoutMs: 0 },
      ),
    ),
  );
  expect(result).toMatchObject(pathFailure);
});

test.each(["", ".", ".."])("plugin buckets reject the degenerate key %j", async (key) => {
  expect(await Effect.runPromise(Effect.result(store.open({ ...spec, key })))).toMatchObject(pathFailure);
});

test.each([".", ".."])("plugin buckets reject the traversal namespace %j", async (namespace) => {
  expect(await Effect.runPromise(Effect.result(store.open({ ...spec, namespace })))).toMatchObject(
    pathFailure,
  );
});

test("a lock target linked to its plugin root cannot acquire a sentinel beside that root", async () => {
  await symlink(root, join(root, "locks", "alias"), "junction");
  const result = await Effect.runPromise(
    Effect.result(
      store.withLock(
        "alias",
        Effect.promise(() => Bun.file(`${root}.lck`).exists()),
        { timeoutMs: 0 },
      ),
    ),
  );
  expect(result).toMatchObject(pathFailure);
  expect(await Bun.file(`${root}.lck`).exists()).toBe(false);
});

test("a plugin cannot open its state root as a bucket through a link", async () => {
  await symlink(root, join(root, "alias"), "junction");
  expect(await Effect.runPromise(Effect.result(store.open({ ...spec, key: "alias" })))).toMatchObject(
    pathFailure,
  );
});

test("contained names beginning with dots remain usable as plugin keys and namespaces", async () => {
  const result = await Effect.runPromise(
    store.withLock(
      "..local",
      Effect.gen(function* () {
        const bucket = yield* store.open({ ...spec, key: "..record", namespace: ".cache" });
        yield* bucket.set(7);
        return yield* bucket.get;
      }),
      { timeoutMs: 0 },
    ),
  );
  expect(result).toBe(7);
});

test("plugin locks and buckets reject NUL bytes in keys and namespaces", async () => {
  expect(
    await Effect.runPromise(Effect.result(store.withLock("bad\0key", Effect.void, { timeoutMs: 0 }))),
  ).toMatchObject(pathFailure);
  expect(await Effect.runPromise(Effect.result(store.open({ ...spec, key: "bad\0key" })))).toMatchObject(
    pathFailure,
  );
  expect(await Effect.runPromise(Effect.result(store.open({ ...spec, namespace: "bad\0ns" })))).toMatchObject(
    pathFailure,
  );
});

test("resolvePluginStateRoot accepts valid unscoped and scoped plugin ids", () => {
  const paths = makeLandoPathsFromRoots(
    { userConfRoot: base, userCacheRoot: base, userDataRoot: base, systemPluginRoot: base },
    "linux",
  );
  for (const id of ["a", "plugin-a", "my_plugin.v2", "@lando/workspaces", "@example/mcp"]) {
    const resolved = resolvePluginStateRoot(paths, id);
    expect(Result.isSuccess(resolved)).toBe(true);
    if (Result.isSuccess(resolved)) expect(String(resolved.success)).toBe(paths.pluginStateDir(id));
  }
});

test.each([
  "",
  ".",
  "..",
  "../operation-locks",
  "../../etc",
  "@lando",
  "@lando/",
  "@lando/.",
  "@lando/..",
  "@lando/a/b",
  "@../pkg",
  "a/b",
  "a\\b",
  "plugin.",
  "@lando/pkg.",
  "registry.json",
  "REGISTRY.JSON",
  "package.json",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "node_modules",
  ".lando-plugin-mutation",
  "bad\0id",
  "a".repeat(215),
])("resolvePluginStateRoot rejects unsafe plugin id %j", (pluginId) => {
  const paths = makeLandoPathsFromRoots(
    { userConfRoot: base, userCacheRoot: base, userDataRoot: base, systemPluginRoot: base },
    "linux",
  );
  const resolved = resolvePluginStateRoot(paths, pluginId);
  expect(Result.isFailure(resolved)).toBe(true);
  if (Result.isFailure(resolved)) {
    expect(resolved.failure).toMatchObject({ _tag: "StateStoreError", reason: "path" });
  }
});
