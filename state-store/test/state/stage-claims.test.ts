import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { Effect, Exit, Scope } from "effect";
import { advisoryLockContended } from "../../src/lock-probe.ts";
import { makeStageClaims, prepareStageDirectory } from "../../src/stage-claims.ts";
import { lockTestAccess } from "./lock-test-access.ts";
import { removeDir, tempLockDir } from "./native-lock-support.ts";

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
