import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import {
  ADVISORY_LOCK_SUFFIX,
  LockHolder,
  MAX_ADVISORY_LOCK_RECORD_BYTES,
  acquireAdvisoryLockAt,
  encodeAdvisoryLockRecord,
  peekAdvisoryLockRecord,
} from "../../src/lock.ts";
import { MAX_STATE_BUCKET_KEY_BYTES, MAX_STATE_LOCK_KEY_BYTES } from "../../src/path-resolution.ts";
import { makeStateStore } from "../../src/service.ts";
import { makeTestStateStore } from "../../src/testing.ts";
import { lockTestAccess } from "./lock-test-access.ts";

let root: string;
const makeRoots = (base: string) => ({
  userDataRoot: join(base, "data"),
  userConfRoot: join(base, "conf"),
  userCacheRoot: join(base, "cache"),
  systemPluginRoot: join(base, "system-plugins"),
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-state-hardening-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

for (const storeKind of ["disk", "memory"] as const) {
  const createStore = () => {
    const roots = makeRoots(root);
    return storeKind === "disk"
      ? makeStateStore({ privateFileAccess: lockTestAccess, roots })
      : makeTestStateStore({ roots }).service;
  };

  test(`${storeKind} StateStore.open rejects sentinel-colliding keys and over-budget keys`, async () => {
    const store = createStore();
    const bucketRoot = { path: AbsolutePath.make(join(root, "buckets")) };
    const invalidKeys = [
      "",
      ".",
      "..",
      "a/b",
      "a\\b",
      "bad\0key",
      `data${ADVISORY_LOCK_SUFFIX}`,
      "DATA.LCK",
      "k".repeat(MAX_STATE_BUCKET_KEY_BYTES + 1),
      "é".repeat(Math.floor(MAX_STATE_BUCKET_KEY_BYTES / 2) + 1),
    ];

    for (const key of invalidKeys) {
      const result = await Effect.runPromise(
        Effect.result(store.open({ root: bucketRoot, key, version: 1, schema: Schema.String })),
      );
      expect(result, `key=${JSON.stringify(key)}`).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "path", operation: "open" },
      });
    }

    const exactBudget = "k".repeat(MAX_STATE_BUCKET_KEY_BYTES);
    const opened = await Effect.runPromise(
      store.open({ root: bucketRoot, key: exactBudget, version: 1, schema: Schema.String }),
    );
    await Effect.runPromise(opened.set("ok"));
    expect(await Effect.runPromise(opened.get)).toBe("ok");
  });

  test(`${storeKind} StateStore.withLock rejects invalid keys and invalid lock options`, async () => {
    const store = createStore();
    for (const key of ["", ".", "..", "a/b", "bad\0lock", "l".repeat(MAX_STATE_LOCK_KEY_BYTES + 1)]) {
      const result = await Effect.runPromise(
        Effect.result(store.withLock(key, Effect.void, { timeoutMs: 0 })),
      );
      expect(result, `key=${JSON.stringify(key)}`).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "path", operation: "withLock" },
      });
    }

    const badOptions: Record<string, unknown> = { timeoutMs: 0, mode: "upgrade" };
    const invalidMode = await Effect.runPromise(
      Effect.result(store.withLock("valid-lock", Effect.void, badOptions as never)),
    );
    expect(invalidMode).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "invalid", operation: "withLock" },
    });

    const invalidTimeout = await Effect.runPromise(
      Effect.result(store.withLock("valid-lock", Effect.void, { timeoutMs: -1 })),
    );
    expect(invalidTimeout).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "invalid", operation: "withLock" },
    });
  });

  for (const codec of ["json", "binary"] as const) {
    test(`${storeKind} ${codec} bucket rejects non-finite numbers without writing unreadable state`, async () => {
      const store = createStore();
      const bucketRoot = { path: AbsolutePath.make(join(root, "codecs")) };
      const bucket = await Effect.runPromise(
        store.open({
          root: bucketRoot,
          key: `numbers-${codec}`,
          version: 1,
          codec,
          schema: Schema.Struct({ count: Schema.Number }),
          onCorrupt: "fail",
        }),
      );
      await Effect.runPromise(bucket.set({ count: 7 }));

      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const result = await Effect.runPromise(Effect.result(bucket.set({ count: bad })));
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "decode", operation: "set" },
        });
      }

      // Previous valid record stays intact and readable.
      expect(await Effect.runPromise(bucket.get)).toEqual({ count: 7 });
    });
  }
}

test("StateStore.withLock refuses a symlink inside operation-locks pointing to the operation-locks directory", async () => {
  const roots = makeRoots(root);
  const locksDir = join(roots.userDataRoot, "operation-locks");
  await mkdir(locksDir, { recursive: true });
  await symlink(locksDir, join(locksDir, "self"), "junction");

  const store = makeStateStore({ privateFileAccess: lockTestAccess, roots });
  const result = await Effect.runPromise(
    Effect.result(store.withLock("self", Effect.void, { timeoutMs: 0 })),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "StateStoreError", reason: "path", operation: "withLock" },
  });
  expect(await Bun.file(`${locksDir}${ADVISORY_LOCK_SUFFIX}`).exists()).toBe(false);
});

test("advisory holder records with heavily escaped control characters stay below 4096 bytes and parse cleanly", async () => {
  const encoded = encodeAdvisoryLockRecord({
    token: "t".repeat(64),
    pid: process.pid,
    createdAt: Date.now(),
    resource: "\u0000".repeat(512),
    command: "\u0001".repeat(128),
    app: "\u0002".repeat(128),
  });
  expect(encoded.length).toBeLessThanOrEqual(MAX_ADVISORY_LOCK_RECORD_BYTES);

  const sentinel = join(root, `escaped${ADVISORY_LOCK_SUFFIX}`);
  await writeFile(sentinel, encoded, { mode: 0o600 });
  const parsed = peekAdvisoryLockRecord(sentinel);
  expect(parsed).not.toBeNull();
  expect(parsed?.pid).toBe(process.pid);
  expect(parsed?.token).toBe("t".repeat(64));

  // Verify live acquisition with maximal escaped holder context writes a readable record.
  const liveSentinel = join(root, `live-escaped${ADVISORY_LOCK_SUFFIX}`);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const lock = yield* acquireAdvisoryLockAt(liveSentinel, "test", {
          privateFileAccess: lockTestAccess,
          resource: "\u0007".repeat(512),
        });
        const record = peekAdvisoryLockRecord(liveSentinel);
        expect(record).not.toBeNull();
        expect(record?.token).toBe(lock.token);
        expect(record?.pid).toBe(process.pid);
      }),
    ).pipe(
      Effect.provideService(LockHolder, {
        command: "\u0008".repeat(128),
        app: "😀".repeat(128),
      }),
    ),
  );
});
