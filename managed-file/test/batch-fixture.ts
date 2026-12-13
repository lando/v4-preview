import { afterEach } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, type Scope } from "effect";
import { type BatchOptions, makeManagedFileBatches } from "../src/batch.ts";

const roots: string[] = [];
export const ownerOnlyFileAccess: PrivateFileAccess = {
  enforce: (path) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(PrivateFileAccessService, (access) => Effect.promise(() => access.enforce(path))).pipe(
          Effect.provide(PrivateFileAccessService.layer),
        ),
      ),
    ),
  verify: (path) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(PrivateFileAccessService, (access) => Effect.promise(() => access.verify(path))).pipe(
          Effect.provide(PrivateFileAccessService.layer),
        ),
      ),
    ),
};
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
export const fixture = async (
  checkpoint?: BatchOptions["checkpoint"],
  privateFileAccess?: PrivateFileAccess,
) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-batch-")));
  roots.push(root);
  const appRoot = join(root, "app");
  const dataRoot = join(root, "data");
  await mkdir(appRoot);
  await mkdir(dataRoot);
  return {
    root,
    appRoot,
    dataRoot,
    batches: makeManagedFileBatches({
      journalRoot: () => dataRoot,
      ...(checkpoint === undefined ? {} : { checkpoint }),
      privateFileAccess: privateFileAccess ?? ownerOnlyFileAccess,
    }),
  };
};
export const scoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));

export const failure = async <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<E> => {
  const result = await scoped(Effect.result(effect));
  if (result._tag === "Success") throw new Error("Expected a typed failure");
  return result.failure;
};
