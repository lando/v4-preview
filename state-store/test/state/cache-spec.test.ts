import { expect, expectTypeOf, test } from "bun:test";
import { renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AbsolutePath } from "@lando/sdk/schema";
import type { CacheStateBucketSpec } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { ADVISORY_LOCK_SUFFIX } from "../../src/lock.ts";
import { makeStateStore } from "../../src/service.ts";
import { makeTestStateStore } from "../../src/testing.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const rootsAt = (root: string) => ({
  userDataRoot: root,
  userCacheRoot: root,
  userConfRoot: root,
  systemPluginRoot: root,
});

const snapshotDirectory = async (directory: string): Promise<Record<string, string>> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const snapshot: Record<string, string> = {};
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    snapshot[entry.name] = entry.isDirectory()
      ? "directory"
      : Buffer.from(await readFile(join(directory, entry.name))).toString("base64");
  }
  return snapshot;
};

for (const backend of ["disk", "memory"] as const) {
  for (const violation of ["default", "onCorrupt", "onVersionMismatch", "onNewerVersion"] as const) {
    test(`${backend} rejects a JavaScript cache spec violating ${violation} at open`, async () => {
      const store =
        backend === "disk"
          ? makeStateStore({ privateFileAccess: ownerOnlyFileAccess })
          : makeTestStateStore().service;
      const spec: CacheStateBucketSpec<number, number> = {
        root: "userCache",
        key: "cache.json",
        schema: Schema.Number,
        version: 1,
        default: 0,
      };
      if (violation === "default") Reflect.deleteProperty(spec, "default");
      else Reflect.set(spec, violation, violation === "onVersionMismatch" ? () => 0 : "fail");

      const result = await Effect.runPromise(Effect.result(store.open(spec)));

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "decode", operation: "open" },
      });
    });
  }

  test(`${backend} reads a newer user cache envelope as absent`, async () => {
    const root = AbsolutePath.make(await mkdtemp(join(tmpdir(), "lando-cache-spec-")));
    try {
      const store =
        backend === "disk"
          ? makeStateStore({
              privateFileAccess: ownerOnlyFileAccess,
              roots: { userDataRoot: root, userCacheRoot: root, userConfRoot: root, systemPluginRoot: root },
            })
          : makeTestStateStore().service;
      const value = await Effect.runPromise(
        Effect.gen(function* () {
          const spec = {
            root: "userCache",
            key: "regenerable.json",
            schema: Schema.Number,
            version: 1,
            default: 0,
            onCorrupt: "quarantine",
          } as const;
          const newer = yield* store.open({ ...spec, version: 2 });
          yield* newer.set(7);
          const reader = yield* store.open(spec);
          return { read: yield* reader.get, stillPresent: yield* newer.get };
        }),
      );
      expect(value).toEqual({ read: 0, stillPresent: 7 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

const strictSpec = {
  root: "userCache",
  key: "strict.json",
  schema: Schema.Number,
  version: 2,
  default: 9,
  strict: true,
} as const satisfies CacheStateBucketSpec<number, number>;

const olderFrame = '{"version":1,"data":7}';
const newerFrame = '{"version":3,"data":7}';

for (const [name, raw, reason] of [
  ["corrupt", "not a valid state frame", "decode"],
  ["older", olderFrame, "version"],
  ["newer", newerFrame, "newer-version"],
] as const) {
  test(`disk strict cache bucket fails on ${name} frames and leaves the directory byte-identical`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-cache-spec-"));
    try {
      const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess, roots: rootsAt(root) });
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const bucket = yield* store.open(strictSpec);
          yield* Effect.promise(() => writeFile(bucket.path, raw));
          const before = yield* Effect.promise(() => snapshotDirectory(root));
          const result = yield* Effect.result(bucket.get);
          const after = yield* Effect.promise(() => snapshotDirectory(root));
          return { result, before, after };
        }),
      );
      expect(outcome.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason, operation: "get" },
      });
      expect(outcome.after).toEqual(outcome.before);
      expect(Object.keys(outcome.after)).toEqual(["strict.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`memory strict cache bucket fails on ${name} frames without changing the store`, async () => {
    const memory = makeTestStateStore();
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const bucket = yield* memory.service.open(strictSpec);
        yield* memory.writeRaw(bucket.path, raw);
        const before = memory.snapshot();
        const result = yield* Effect.result(bucket.get);
        const after = memory.snapshot();
        return { result, before, after };
      }),
    );
    expect(outcome.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "StateStoreError", reason, operation: "get" },
    });
    expect(outcome.after).toEqual(outcome.before);
  });
}

test("disk strict cache read does not touch a pre-existing advisory lock sentinel", async () => {
  if (process.platform === "win32") return;
  const root = await mkdtemp(join(tmpdir(), "lando-cache-spec-"));
  try {
    const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess, roots: rootsAt(root) });
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const bucket = yield* store.open({
          ...strictSpec,
          key: "locked.json",
          lock: "advisory",
        });
        yield* bucket.set(42);
        const sentinel = `${bucket.path}${ADVISORY_LOCK_SUFFIX}`;
        yield* Effect.promise(() => writeFile(sentinel, "untouched", { mode: 0o600 }));
        const before = yield* Effect.promise(() => snapshotDirectory(root));
        const value = yield* bucket.get;
        const after = yield* Effect.promise(() => snapshotDirectory(root));
        return { value, before, after, sentinel: sentinel.slice(root.length + 1) };
      }),
    );
    expect(outcome.value).toBe(42);
    expect(outcome.after).toEqual(outcome.before);
    expect(Object.keys(outcome.after)).toEqual(["locked.json", outcome.sentinel]);
    expect(outcome.after[outcome.sentinel]).toBe(Buffer.from("untouched").toString("base64"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("non-strict cache buckets keep discard and quarantine defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-cache-spec-"));
  try {
    const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess, roots: rootsAt(root) });
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const base = {
          root: "userCache" as const,
          schema: Schema.Number,
          version: 2,
          default: 9,
        };
        const corrupt = yield* store.open({ ...base, key: "corrupt.json" });
        yield* Effect.promise(() => writeFile(corrupt.path, "broken"));
        const corruptValue = yield* corrupt.get;
        const afterCorrupt = yield* Effect.promise(() => snapshotDirectory(root));

        const older = yield* store.open({ ...base, key: "older.json" });
        yield* Effect.promise(() => writeFile(older.path, olderFrame));
        const olderValue = yield* older.get;
        const olderBytes = yield* Effect.promise(() => readFile(older.path, "utf8"));

        const newer = yield* store.open({ ...base, key: "newer.json" });
        yield* Effect.promise(() => writeFile(newer.path, newerFrame));
        const newerValue = yield* newer.get;
        const newerBytes = yield* Effect.promise(() => readFile(newer.path, "utf8"));
        return {
          corruptValue,
          afterCorrupt,
          olderValue,
          olderBytes,
          newerValue,
          newerBytes,
        };
      }),
    );
    expect(outcome.corruptValue).toBe(9);
    expect(Object.keys(outcome.afterCorrupt).some((name) => name.startsWith("corrupt.json.corrupt-"))).toBe(
      true,
    );
    expect(outcome.olderValue).toBe(9);
    expect(outcome.olderBytes).toBe(olderFrame);
    expect(outcome.newerValue).toBe(9);
    expect(outcome.newerBytes).toBe(newerFrame);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("strict cache specs reject explicit read policies", async () => {
  for (const [policy, value] of [
    ["onCorrupt", "fail"],
    ["onVersionMismatch", () => 0],
    ["onNewerVersion", "fail"],
  ] as const) {
    const memory = makeTestStateStore();
    const spec: CacheStateBucketSpec<number, number> = {
      root: "userCache",
      key: "rejected.json",
      schema: Schema.Number,
      version: 1,
      default: 0,
      strict: true,
    };
    Reflect.set(spec, policy, value);
    const result = await Effect.runPromise(Effect.result(memory.service.open(spec)));
    expect(result, policy).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "StateStoreError", reason: "decode", operation: "open" },
    });
  }
});

test("strict cache spec type rejects explicit read policies", () => {
  type StrictSpec = typeof strictSpec;
  type CacheSpec = CacheStateBucketSpec<number, number>;
  expectTypeOf<StrictSpec & { readonly onCorrupt: "fail" }>().not.toExtend<CacheSpec>();
  expectTypeOf<StrictSpec & { readonly onVersionMismatch: () => number }>().not.toExtend<CacheSpec>();
  expectTypeOf<StrictSpec & { readonly onNewerVersion: "fail" }>().not.toExtend<CacheSpec>();
});

test("failed quarantine stops an update before it replaces the unreadable file", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-cache-spec-"));
  try {
    const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess, roots: rootsAt(root) });
    const bucket = await Effect.runPromise(
      store.open({
        root: "userCache",
        key: "broken.json",
        schema: Schema.Number,
        version: 1,
        default: 0,
        lock: "advisory",
      }),
    );
    await writeFile(bucket.path, "broken");
    const blocked = `${bucket.path}.corrupt-0`;
    await mkdir(blocked);
    const update = bucket.update((value) => (value ?? 0) + 1);
    const run = () => Effect.runPromise(Effect.result(update).pipe(Effect.provide(TestClock.layer())));
    expect(await run()).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "StateStoreError", reason: "io", operation: "quarantine", path: bucket.path },
    });
    expect(await readFile(bucket.path, "utf8")).toBe("broken");

    await rmdir(blocked);
    expect(await run()).toMatchObject({ _tag: "Success", success: 1 });
    expect(await readFile(blocked, "utf8")).toBe("broken");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unlocked reader accepts quarantine completed by another reader", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-cache-spec-"));
  try {
    const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess, roots: rootsAt(root) });
    const file = join(root, "broken.json");
    const bucket = await Effect.runPromise(
      store.open({
        root: "userCache",
        key: "broken.json",
        schema: Schema.Number,
        version: 1,
        default: 0,
        codec: {
          encode: String,
          decode: () => {
            renameSync(file, `${file}.corrupt-1`);
            throw new Error("Invalid payload");
          },
        },
      }),
    );
    await writeFile(file, "broken");
    expect(await Effect.runPromise(bucket.get)).toBe(0);
    expect(await readFile(`${file}.corrupt-1`, "utf8")).toBe("broken");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
