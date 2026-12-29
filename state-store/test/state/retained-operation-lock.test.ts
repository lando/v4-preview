import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Deferred, Effect, Fiber, Option } from "effect";
import { ADVISORY_LOCK_SUFFIX, peekAdvisoryLockRecord } from "../../src/lock.ts";
import { tryWithExistingSharedLock } from "../../src/lock-probe.ts";
import { PrivateFileAccessService } from "../../src/private-file-access.ts";
import { makeStateStore, withRetainedOperationLock } from "../../src/service.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { lockTestAccess } from "./lock-test-access.ts";
import { removeDir, tempLockDir } from "./native-lock-support.ts";

let root: string;
const rootsAt = (base: string) => ({
  userDataRoot: join(base, "data"),
  userConfRoot: join(base, "conf"),
  userCacheRoot: join(base, "cache"),
  systemPluginRoot: join(base, "system-plugins"),
});
const repoKey = "repo-key";
const lockDirectory = (base: string) => join(rootsAt(base).userDataRoot, "operation-locks");
const sentinel = (base: string, key = repoKey) => join(lockDirectory(base), `${key}${ADVISORY_LOCK_SUFFIX}`);
const makeStore = (base: string, privateFileAccess = lockTestAccess) =>
  makeStateStore({ privateFileAccess, roots: rootsAt(base) });

beforeEach(async () => {
  root = await tempLockDir();
});

afterEach(() => removeDir(root));

test("an idle retained operation lock admits a read-only shared lookup on the same empty inode", async () => {
  const store = makeStore(root, ownerOnlyFileAccess);
  const path = sentinel(root);
  const held = await Effect.runPromise(
    withRetainedOperationLock(
      store,
      repoKey,
      Effect.promise(async () => {
        expect(peekAdvisoryLockRecord(path)).toMatchObject({ resource: repoKey });
        expect(await Effect.runPromise(tryWithExistingSharedLock(path, Effect.succeed("HEAD")))).toEqual(
          Option.none(),
        );
        return stat(path);
      }),
    ),
  );

  const before = await readdir(lockDirectory(root));
  expect(before).toEqual([`${repoKey}${ADVISORY_LOCK_SUFFIX}`]);
  const idle = await stat(path);
  expect(idle).toMatchObject({ dev: held.dev, ino: held.ino, mode: held.mode, size: 0 });
  expect(await Effect.runPromise(tryWithExistingSharedLock(path, Effect.succeed("HEAD")))).toEqual(
    Option.some("HEAD"),
  );
  const after = await stat(path);
  expect(after).toMatchObject({ ino: idle.ino, mtimeMs: idle.mtimeMs, ctimeMs: idle.ctimeMs, size: 0 });
  expect(await readFile(path, "utf8")).toBe("");
  expect(await readdir(lockDirectory(root))).toEqual(before);
}, 30_000);

if (process.platform !== "win32") {
  test("an ordinary lock nested in the body still unlinks even when it uses the same key in another store", async () => {
    const nestedRoot = join(root, "nested");
    await Effect.runPromise(
      withRetainedOperationLock(
        makeStore(root),
        repoKey,
        makeStore(nestedRoot).withLock(repoKey, Effect.void),
      ),
    );
    expect(await readdir(lockDirectory(nestedRoot))).toEqual([]);
  });

  test("retention does not keep a sentinel whose initial permissions setup failed", async () => {
    const cause = new Error("permissions setup failed");
    const store = makeStore(root, {
      ...lockTestAccess,
      enforce: () => Promise.reject(cause),
    });
    const acquire = withRetainedOperationLock(store, repoKey, Effect.die("body should not run"));
    expect(await Effect.runPromise(Effect.flip(acquire))).toMatchObject({ _tag: "StateStoreError", cause });
    expect(await readdir(lockDirectory(root))).toEqual([]);
  });
}

test("failed verification on reacquisition leaves the retained inode available for shared reads", async () => {
  const path = sentinel(root);
  await Effect.runPromise(withRetainedOperationLock(makeStore(root), repoKey, Effect.void));
  const { dev, ino } = await stat(path);

  const cause = new Error("permissions verification failed");
  const store = makeStore(root, {
    ...lockTestAccess,
    verify: () => Promise.reject(cause),
  });
  const acquire = withRetainedOperationLock(store, repoKey, Effect.die("body should not run"));
  expect(await Effect.runPromise(Effect.flip(acquire))).toMatchObject({
    _tag: "StateStoreError",
    reason: "lock",
    lockFailure: "invalid",
    cause,
  });

  const read = tryWithExistingSharedLock(
    path,
    Effect.promise(() => stat(path)),
  ).pipe(Effect.provideService(PrivateFileAccessService, lockTestAccess));
  expect(await Effect.runPromise(read)).toMatchObject(Option.some({ dev, ino, size: 0 }));
});

test("interrupting a retained operation clears its diagnostics and releases the lock", async () => {
  const store = makeStore(root);
  await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const operation = yield* Effect.forkChild(
        withRetainedOperationLock(
          store,
          repoKey,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(operation);
    }),
  );
  const path = sentinel(root);
  expect(await readFile(path, "utf8")).toBe("");
  const read = tryWithExistingSharedLock(path, Effect.succeed("idle")).pipe(
    Effect.provideService(PrivateFileAccessService, lockTestAccess),
  );
  expect(await Effect.runPromise(read)).toEqual(Option.some("idle"));
});
