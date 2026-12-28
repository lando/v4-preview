import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPathsFromRoots } from "@lando/paths";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import {
  isLegacyPluginStateOnlyDir,
  makePluginStateStore,
  migrateLegacyPluginState,
  preparePluginStateRoot,
  resolvePluginStateRoot,
} from "../../src/plugin.ts";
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

test("migrateLegacyPluginState atomically moves legacy state-only directories and cleans empty scope dirs", async () => {
  const paths = makeLandoPathsFromRoots(
    { userConfRoot: base, userCacheRoot: base, userDataRoot: base, systemPluginRoot: base },
    "linux",
  );
  const pluginId = "@lando/provider-lando";
  const legacyDir = join(paths.pluginsDir, pluginId);
  const appliedDir = join(legacyDir, "applied-plans");
  const locksDir = join(legacyDir, "locks");
  const hostProxyDir = join(legacyDir, "host-proxy");
  await mkdir(appliedDir, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  await mkdir(hostProxyDir, { recursive: true });
  await writeFile(join(appliedDir, "alpha.json"), "{corrupt-but-known-namespace");
  await writeFile(
    join(appliedDir, "alpha.json.tmp-12345678-1234-1234-1234-123456789abc"),
    "partial-atomic-write",
  );
  await writeFile(join(locksDir, "runtime.lck"), "lock");
  await writeFile(join(hostProxyDir, "machine-known-hosts-deadbeef"), "host-key");
  await writeFile(join(legacyDir, "custom.json"), JSON.stringify({ version: 1, data: { ok: true } }));

  expect(await isLegacyPluginStateOnlyDir(legacyDir, paths.pluginsDir, pluginId)).toBe(true);
  const prepared = await Effect.runPromise(preparePluginStateRoot(paths, pluginId));
  expect(String(prepared)).toBe(paths.pluginStateDir(pluginId));
  expect(await readFile(join(prepared, "applied-plans", "alpha.json"), "utf8")).toBe(
    "{corrupt-but-known-namespace",
  );
  expect(await readFile(join(prepared, "host-proxy", "machine-known-hosts-deadbeef"), "utf8")).toBe(
    "host-key",
  );
  expect(await readFile(join(prepared, "custom.json"), "utf8")).toBe(
    JSON.stringify({ version: 1, data: { ok: true } }),
  );
  await expect(lstat(legacyDir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(join(paths.pluginsDir, "@lando"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("migrateLegacyPluginState preserves installed packages, symlinks, registered plugins, unrelated files, and existing targets", async () => {
  const paths = makeLandoPathsFromRoots(
    { userConfRoot: base, userCacheRoot: base, userDataRoot: base, systemPluginRoot: base },
    "linux",
  );

  // Installed package with package.json is never migrated.
  const installed = join(paths.pluginsDir, "installed-pkg");
  await mkdir(installed, { recursive: true });
  await writeFile(join(installed, "package.json"), '{"name":"installed-pkg"}');
  expect(await migrateLegacyPluginState(paths, "installed-pkg")).toBe("conflict");
  expect((await lstat(installed)).isDirectory()).toBe(true);

  // Unrelated file even inside a known namespace directory is never migrated.
  const unrelated = join(paths.pluginsDir, "unrelated-dir");
  await mkdir(join(unrelated, "sessions"), { recursive: true });
  await writeFile(join(unrelated, "sessions", "notes.txt"), "user notes");
  expect(await migrateLegacyPluginState(paths, "unrelated-dir")).toBe("conflict");
  expect((await lstat(unrelated)).isDirectory()).toBe(true);

  // Registered plugin directory is never migrated even if its contents look like state.
  const registered = join(paths.pluginsDir, "registered-plugin");
  await mkdir(registered, { recursive: true });
  await writeFile(join(registered, "state.json"), JSON.stringify({ version: 1, data: {} }));
  await writeFile(
    join(paths.pluginsDir, "registry.json"),
    JSON.stringify({
      "registered-plugin": { name: "registered-plugin", version: "1.0.0", path: registered },
    }),
  );
  expect(await migrateLegacyPluginState(paths, "registered-plugin")).toBe("conflict");

  // Symlinked linked checkout is never followed or moved.
  const checkout = join(base, "linked-checkout");
  await mkdir(checkout, { recursive: true });
  await writeFile(join(checkout, "state.json"), JSON.stringify({ version: 1, data: {} }));
  const linked = join(paths.pluginsDir, "linked-plugin");
  await symlink(checkout, linked, "junction");
  expect(await migrateLegacyPluginState(paths, "linked-plugin")).toBe("conflict");
  expect((await lstat(linked)).isSymbolicLink()).toBe(true);

  // A nested directory junction or symlink inside a legacy directory is never followed or migrated.
  const nestedJunctionDir = join(paths.pluginsDir, "nested-junction-plugin");
  await mkdir(nestedJunctionDir, { recursive: true });
  await writeFile(join(nestedJunctionDir, "state.json"), JSON.stringify({ version: 1, data: {} }));
  await symlink(checkout, join(nestedJunctionDir, "sessions"), "junction");
  expect(await migrateLegacyPluginState(paths, "nested-junction-plugin")).toBe("conflict");
  expect((await lstat(nestedJunctionDir)).isDirectory()).toBe(true);
  await expect(lstat(paths.pluginStateDir("nested-junction-plugin"))).rejects.toMatchObject({
    code: "ENOENT",
  });

  // Existing destination in plugin-state/ is never overwritten.
  const dual = join(paths.pluginsDir, "dual-plugin");
  const dualTarget = paths.pluginStateDir("dual-plugin");
  await mkdir(dual, { recursive: true });
  await mkdir(dualTarget, { recursive: true });
  await writeFile(join(dual, "state.json"), JSON.stringify({ version: 1, data: { from: "legacy" } }));
  await writeFile(join(dualTarget, "state.json"), JSON.stringify({ version: 1, data: { from: "current" } }));
  expect(await migrateLegacyPluginState(paths, "dual-plugin")).toBe("none");
  expect(await readFile(join(dualTarget, "state.json"), "utf8")).toContain("current");
  expect(await readFile(join(dual, "state.json"), "utf8")).toContain("legacy");
});

test("preparePluginStateRoot refuses symlinked plugin-state destination parents with reason path", async () => {
  const outside = join(base, "outside");
  const dataRoot = join(base, "data-symlink-guard");
  await mkdir(outside, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  const paths = makeLandoPathsFromRoots(
    { userConfRoot: dataRoot, userCacheRoot: dataRoot, userDataRoot: dataRoot, systemPluginRoot: dataRoot },
    "linux",
  );
  const pluginId = "@acme/escaped";
  const legacyDir = join(paths.pluginsDir, pluginId);
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, "state.json"), JSON.stringify({ version: 1, data: { kept: true } }));
  await symlink(outside, join(dataRoot, "plugin-state"), "junction");

  const result = await Effect.runPromise(Effect.result(preparePluginStateRoot(paths, pluginId)));
  expect(result).toMatchObject(pathFailure);
  expect((await lstat(legacyDir)).isDirectory()).toBe(true);
  await expect(lstat(join(outside, "@acme", "escaped"))).rejects.toMatchObject({ code: "ENOENT" });
});
