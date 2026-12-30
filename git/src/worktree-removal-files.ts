import { type BigIntStats, constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, sep } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import type { IgnoreReceipt } from "./worktree-paths.ts";
import { worktreeProblem } from "./worktree-repository.ts";

const localFile = ".lando.local.yml";
const openFlags = constants.O_RDONLY | (sep === "\\" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

const sameFile = (left: BigIntStats, right: BigIntStats) =>
  left.isFile() &&
  right.isFile() &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;

export type ManagedWorktreeLocalProof = {
  readonly file: string;
  readonly stat: BigIntStats;
  readonly digest: string;
};

export const worktreeFilesDirty = (path: string) =>
  worktreeProblem(path, {
    reason: "dirty",
    message: "The worktree contains modified, untracked, or ignored files that would be lost.",
    remediation: "Preserve or review the files before retrying, or pass --force to discard them.",
  });

export const worktreeFilteredFiles = (path: string) =>
  worktreeProblem(path, {
    reason: "dirty",
    message: "The worktree has files that use a checkout filter Lando does not run.",
    remediation: "Check the files with `git status`, then pass `--force` to remove the checkout.",
  });

const readLocalSnapshot = (path: string) =>
  Effect.tryPromise(async () => {
    const file = join(path, localFile);
    const named = await lstat(file, { bigint: true });
    if (!named.isFile()) return undefined;
    const handle = await open(file, openFlags);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!sameFile(named, stat)) return undefined;
      const bytes = await handle.readFile();
      if (!sameFile(stat, await lstat(file, { bigint: true }))) return undefined;
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return {
        bytes,
        content,
        proof: { file, stat, digest: sha256Hex(bytes) } satisfies ManagedWorktreeLocalProof,
      };
    } finally {
      await handle.close();
    }
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

/** Return the exact file snapshot the caller must authenticate as a generated override. */
export const readWorktreeLocalForRemoval = (path: string) =>
  readLocalSnapshot(path).pipe(
    Effect.map((snapshot) => snapshot && { content: snapshot.content, proof: snapshot.proof }),
  );

/** Treat only the exact reviewed generated override as an unchanged ignored file. */
export const managedLocalReceipt = Effect.fnUntraced(function* (
  path: string,
  proof: ManagedWorktreeLocalProof,
) {
  const current = yield* readLocalSnapshot(path);
  if (
    current === undefined ||
    proof.file !== join(path, localFile) ||
    current.proof.file !== proof.file ||
    !sameFile(proof.stat, current.proof.stat) ||
    current.proof.digest !== proof.digest
  )
    return yield* worktreeFilesDirty(path);
  return { path: localFile, sha256: proof.digest } satisfies IgnoreReceipt;
});
