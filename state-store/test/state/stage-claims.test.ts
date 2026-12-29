import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { Effect, Exit, Scope } from "effect";
import { advisoryLockContended } from "../../src/lock-probe.ts";
import {
  InheritedDirectoryAccessError,
  PrivateFileAccessError,
  PrivateFileAccessService,
} from "../../src/private-file-access.ts";
import { existingStageDirectory, makeStageClaims, prepareStageDirectory } from "../../src/stage-claims.ts";
import { makeRecordingWorkerSpawn } from "../private-file-worker.ts";
import { lockTestAccess } from "./lock-test-access.ts";
import { removeDir, tempLockDir } from "./native-lock-support.ts";

test("only a still-empty directory with its creator's inherited ACL is absent to readers", async () => {
  const root = await tempLockDir();
  const path = join(root, "uses");
  const worker = makeRecordingWorkerSpawn(({ id, operation }) =>
    operation === "verify-directory"
      ? { kind: "response", line: JSON.stringify({ id, ok: false, inherited: true }) }
      : { kind: "response", ok: true },
  );
  const layer = PrivateFileAccessService.layerWithOptions({
    platform: "win32",
    arch: "x64",
    env: { SystemRoot: "C:\\Windows" },
    spawn: worker.spawn,
  });
  try {
    await fs.mkdir(path, { mode: 0o700 });
    await Effect.runPromise(
      Effect.flatMap(PrivateFileAccessService, (access) =>
        Effect.promise(async () => {
          expect(await existingStageDirectory(access, path)).toBeUndefined();
          expect(await fs.readdir(path)).toEqual([]);
          await expect(prepareStageDirectory(access, path)).rejects.toEqual(new PrivateFileAccessError(path));
          await fs.writeFile(join(path, ".pending"), "");
          await expect(existingStageDirectory(access, path)).rejects.toBeInstanceOf(PrivateFileAccessError);
        }),
      ).pipe(Effect.provide(layer)),
    );
  } finally {
    await removeDir(root);
  }
});

test("an empty replacement cannot stand in for the directory whose ACL was inspected", async () => {
  const root = await tempLockDir();
  const path = join(root, "staging");
  try {
    await fs.mkdir(path, { mode: 0o700 });
    const verify = async () => {
      await fs.rename(path, join(root, "moved"));
      await fs.mkdir(path, { mode: 0o700 });
      throw new InheritedDirectoryAccessError(path);
    };
    await expect(existingStageDirectory({ ...lockTestAccess, verify }, path)).rejects.toBeInstanceOf(
      PrivateFileAccessError,
    );
  } finally {
    await removeDir(root);
  }
});

test("a creator that finishes during inspection is observed after fresh verification", async () => {
  const root = await tempLockDir();
  try {
    const verify = async () => {
      if ((await fs.readdir(root)).length === 0) {
        await fs.writeFile(join(root, "claim.lck"), "");
        throw new InheritedDirectoryAccessError(root);
      }
    };
    expect((await existingStageDirectory({ ...lockTestAccess, verify }, root))?.path).toBe(root);
  } finally {
    await removeDir(root);
  }
});

test("an empty stage does not hide an ACL worker failure or timeout", async () => {
  const root = await tempLockDir();
  try {
    for (const cause of [new TypeError(), new DOMException("timed out", "TimeoutError")]) {
      const failure = new PrivateFileAccessError(root, cause);
      const access = { ...lockTestAccess, verify: () => Promise.reject(failure) };
      await expect(existingStageDirectory(access, root)).rejects.toBe(failure);
    }
  } finally {
    await removeDir(root);
  }
});

test("a parallel parent scope cannot release a claim before its payload is deleted", async () => {
  const root = await tempLockDir();
  const scope = await Effect.runPromise(Scope.make("parallel"));
  try {
    const directory = await prepareStageDirectory(lockTestAccess, join(root, "staging"));
    const claims = makeStageClaims("test stage", (prefix) => prefix === "test");
    const stage = await Effect.runPromise(
      claims.reserve(directory, "test").pipe(Effect.provideService(Scope.Scope, scope)),
    );
    await fs.writeFile(stage, "in use");
    let heldDuringDeletion = false;
    const unlink = fs.unlink;
    const deleting = spyOn(fs, "unlink").mockImplementation(async (path) => {
      if (path === stage)
        heldDuringDeletion = await Effect.runPromise(advisoryLockContended(`${stage}.lck`, "shared"));
      await unlink(path);
    });
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    } finally {
      deleting.mockRestore();
    }
    expect(heldDuringDeletion).toBe(true);
    expect(await fs.readdir(directory.path)).toEqual([]);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await removeDir(root);
  }
});
