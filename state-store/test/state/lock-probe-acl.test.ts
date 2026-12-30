import { expect, test } from "bun:test";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { Deferred, Effect, Fiber, Option } from "effect";
import { acquireAdvisoryLockAt } from "../../src/lock.ts";
import { advisoryLockContended, tryWithExistingSharedLock } from "../../src/lock-probe.ts";
import { NativeLockLoader, nativeLock } from "../../src/native-lock.ts";
import { PrivateFileAccessError, PrivateFileAccessService } from "../../src/private-file-access.ts";
import {
  acquireExclusive,
  removeDir,
  runWithScope,
  sentinelPath,
  tempLockDir,
} from "./native-lock-support.ts";

// Use the real host kernel lock, with Windows' non-unlinking handle semantics.
const loadWindowsStyleLock: typeof nativeLock = async () => {
  const open = await nativeLock();
  return (path, intent) => {
    const { unlinkIfCurrent: _, ...handle } = open(path, intent);
    return handle;
  };
};

const unexpectedPermissionCheck = async () => {
  throw new Error("unexpected ACL access in a read-only lock probe");
};

test("absent and contended Windows probes skip the body and ACL worker", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    const read = tryWithExistingSharedLock(path, Effect.die("body must be skipped")).pipe(
      Effect.provideService(NativeLockLoader, loadWindowsStyleLock),
      Effect.provideService(PrivateFileAccessService, {
        enforce: unexpectedPermissionCheck,
        verify: unexpectedPermissionCheck,
      }),
    );
    expect(await Effect.runPromise(read)).toEqual(Option.none());
    expect(await readdir(dir)).toEqual([]);
    expect(await runWithScope(acquireExclusive(path).pipe(Effect.andThen(read)))).toEqual(Option.none());
  } finally {
    await removeDir(dir);
  }
});

test.each(["verified", "unavailable", "timeout"])("Windows ACL proof: %s", async (outcome) => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    await writeFile(path, "diagnostics", { mode: 0o600 });
    const before = await stat(path);
    const denied = new PrivateFileAccessError(
      path,
      outcome === "timeout" ? new DOMException("ACL helper deadline expired", "TimeoutError") : undefined,
    );
    let verified = false;
    const access = {
      enforce: unexpectedPermissionCheck,
      verify: async (candidate: string) => {
        expect(candidate).toBe(path);
        expect(await Effect.runPromise(advisoryLockContended(path, "exclusive"))).toBe(true);
        if (outcome !== "verified") throw denied;
        verified = true;
      },
    };
    const read = Effect.sync(() => {
      expect(verified).toBe(true);
      return "HEAD";
    });
    const probe = tryWithExistingSharedLock(path, read).pipe(
      Effect.provideService(NativeLockLoader, loadWindowsStyleLock),
      Effect.provideService(PrivateFileAccessService, access),
    );
    const result = await Effect.runPromise(Effect.result(probe));
    if (outcome === "verified") {
      expect(result).toMatchObject({ _tag: "Success", success: Option.some("HEAD") });
    } else {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "refused", path, cause: denied },
      });
      if (result._tag === "Failure") expect(result.failure.cause).toBe(denied);
    }
    expect(await Effect.runPromise(advisoryLockContended(path, "exclusive"))).toBe(false);
    expect(await readFile(path, "utf8")).toBe("diagnostics");
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  } finally {
    await removeDir(dir);
  }
});

test("a Windows reader refuses an inconclusive probe while a new writer is still setting the ACL", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  const denied = new PrivateFileAccessError(path);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const setupStarted = yield* Deferred.make<void>();
        const finishSetup = yield* Deferred.make<void>();
        let checks = 0;
        const writer = yield* Effect.forkChild(
          Effect.scoped(
            acquireAdvisoryLockAt(path, "writer", {
              privateFileAccess: {
                enforce: () =>
                  Effect.runPromise(
                    Deferred.succeed(setupStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishSetup)),
                    ),
                  ),
                verify: async () => undefined,
              },
            }),
          ),
        );
        const result = yield* Effect.gen(function* () {
          yield* Deferred.await(setupStarted);
          const probe = tryWithExistingSharedLock(path, Effect.die("setup has not finished")).pipe(
            Effect.provideService(PrivateFileAccessService, {
              enforce: unexpectedPermissionCheck,
              verify: async () => {
                checks += 1;
                expect(await Effect.runPromise(advisoryLockContended(path, "exclusive"))).toBe(true);
                throw denied;
              },
            }),
          );
          const refusal = yield* Effect.flip(probe);
          expect(checks).toBe(1);
          expect(yield* advisoryLockContended(path, "exclusive")).toBe(false);
          expect(yield* Effect.promise(() => readFile(path, "utf8"))).toBe("");
          return refusal;
        }).pipe(Effect.timeout(2_000), Effect.ensuring(Deferred.succeed(finishSetup, undefined)));
        yield* Fiber.join(writer);
        expect(result).toMatchObject({ reason: "lock", lockFailure: "refused", path });
        expect(result.cause).toBe(denied);
      }).pipe(Effect.provideService(NativeLockLoader, loadWindowsStyleLock)),
    );
  } finally {
    await removeDir(dir);
  }
});

test.skipIf(process.platform !== "win32")(
  "native Windows probes reject an inherited ACL without repairing it and accept an explicitly private ACL",
  async () => {
    const dir = await tempLockDir();
    const path = sentinelPath(dir);
    try {
      // A regular file created in the temp directory has an unprotected, inherited ACL.
      await writeFile(path, "diagnostics", { flag: "wx", mode: 0o600 });
      const before = await stat(path);
      await Effect.runPromise(
        Effect.gen(function* () {
          const access = yield* PrivateFileAccessService;
          yield* Effect.promise(async () => {
            await expect(access.verify(path)).rejects.toBeInstanceOf(PrivateFileAccessError);
          });

          const denied = tryWithExistingSharedLock(path, Effect.die("the unverified body must not run"));
          expect(yield* Effect.flip(denied)).toMatchObject({
            _tag: "StateStoreError",
            reason: "lock",
            lockFailure: "refused",
            path,
          });
          expect(yield* advisoryLockContended(path, "exclusive")).toBe(false);

          yield* Effect.promise(async () => {
            await expect(access.verify(path)).rejects.toBeInstanceOf(PrivateFileAccessError);
            expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
            expect(await readFile(path, "utf8")).toBe("diagnostics");
            await access.enforce(path);
          });
        }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );

      const read = Effect.gen(function* () {
        expect(yield* advisoryLockContended(path, "exclusive")).toBe(true);
        return yield* Effect.promise(() => readFile(path, "utf8"));
      });
      expect(await Effect.runPromise(tryWithExistingSharedLock(path, read))).toEqual(
        Option.some("diagnostics"),
      );
      expect(await Effect.runPromise(advisoryLockContended(path, "exclusive"))).toBe(false);
    } finally {
      await removeDir(dir);
    }
  },
  180_000,
);
