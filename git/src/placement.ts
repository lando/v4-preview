import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";
import { Effect } from "effect";
import { gitFs, optionalStat } from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
import { samePath, underPath } from "./worktree-repository.ts";

const hiddenFolderName = (identity: string) =>
  `.lando-${new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 12)}`;

/** The hidden sibling used to build a folder before moving it into place. */
export const hiddenFolderPath = (path: string, identity: string, parent = dirname(path)) =>
  join(parent, hiddenFolderName(identity));

const hiddenParentFor = (path: string, checkouts: readonly string[]) => {
  const containing = checkouts.filter((checkout) => samePath(checkout, path) || underPath(checkout, path));
  const outermost =
    containing.find(
      (checkout) => !containing.some((other) => !samePath(other, checkout) && underPath(other, checkout)),
    ) ?? containing[0];
  return outermost === undefined ? dirname(path) : dirname(outermost);
};

// A folder at the build name is disposable and may be cleared; a folder at the removal name
// may hold the user's work and is only moved back or named in an error.
/** Keep the hidden build folder outside every checkout the destination lies inside. */
export const hiddenFolderFor = (path: string, checkouts: readonly string[], commonDir: string) =>
  hiddenFolderPath(path, JSON.stringify([commonDir, path]), hiddenParentFor(path, checkouts));

/** Keep the hidden removal folder separate from the build folder and outside every checkout. */
export const removalFolderFor = (path: string, checkouts: readonly string[], commonDir: string) =>
  hiddenFolderPath(path, JSON.stringify(["removal", commonDir, path]), hiddenParentFor(path, checkouts));

/** Windows refuses to move a folder while another program, such as a virus scanner, has a file in it open. */
const heldOpenDelaysMs = [50, 100, 200, 400, 800, 1600, 3200];

export type FolderMove = "moved" | "cross-device" | "files-open";
type MoveAttempt = FolderMove | "held";

export const retryHeldOpen = Effect.fnUntraced(function* <E>(attempt: Effect.Effect<MoveAttempt, E>) {
  for (const delay of heldOpenDelaysMs) {
    const result = yield* attempt;
    if (result !== "held") return result;
    yield* Effect.sleep(delay);
  }
  const last = yield* attempt;
  return last === "held" ? "files-open" : last;
});

export const moveFolder = (
  folder: string,
  target: string,
  noun: "workspace" | "worktree",
): Effect.Effect<FolderMove, ReturnType<typeof repositoryError>> =>
  retryHeldOpen(
    gitFs(async () => {
      try {
        await rename(folder, target);
        return "moved" as const;
      } catch (cause) {
        if (isErrnoCode(cause, "EXDEV")) return "cross-device" as const;
        if (
          ["EPERM", "EBUSY", "EACCES"].some(
            (code) => process.platform === "win32" && isErrnoCode(cause, code),
          )
        )
          return "held" as const;
        throw cause;
      }
    }, `Could not move the finished ${noun} into place.`),
  );

export const publishFolder = Effect.fnUntraced(function* (
  folder: string,
  target: string,
  noun: "workspace" | "worktree",
) {
  // A rename would replace an empty folder.
  if ((yield* gitFs(() => optionalStat(target), "Could not inspect the new folder.")) !== undefined)
    return yield* repositoryError("path-conflict", `The ${noun} folder already exists.`, [target]);
  const moved = yield* moveFolder(folder, target, noun);
  if (moved === "moved") return;
  if (moved === "cross-device")
    return yield* repositoryError(
      "git-failed",
      `Could not move the ${noun} into place because the destination is on another file system.`,
      [folder],
    );
  return yield* repositoryError(
    "git-failed",
    `Windows could not move the ${noun} into place because another program has its files open.`,
    [folder],
  );
});
