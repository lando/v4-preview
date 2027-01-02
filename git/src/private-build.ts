import type { BigIntStats } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { gitFs } from "./inert-git.ts";
import {
  type DirectoryIdentity,
  type OwnedDirectory,
  directoryIdentityOf,
  openOwnedDirectory,
  sameDirectoryIdentity,
} from "./owned-directory.ts";
import type { GitRepositoryError } from "./repository-error.ts";
import { samePath } from "./worktree-repository.ts";

export type PrivateBuild = {
  readonly path: string;
  readonly parent: OwnedDirectory;
  readonly name: string;
  readonly directory: OwnedDirectory;
  readonly beside: boolean;
};

const sameFolder = (info: BigIntStats | undefined, identity: DirectoryIdentity) =>
  info !== undefined && sameDirectoryIdentity(directoryIdentityOf(info), identity);

/**
 * Open the folder that holds the unfinished build. It lives in the private session folder, which no
 * container can write, and takes the destination parent's access before moving into place, so a
 * container that can write the destination's parent cannot swap the folder while Git writes into it.
 * When that move or access hand-off cannot work, it falls back to a hidden folder beside the destination.
 */
export const openPrivateBuild = Effect.fnUntraced(function* <E>(options: {
  readonly destinationParent: OwnedDirectory;
  readonly hidden: string;
  readonly session: string;
  readonly handles: OwnedDirectory[];
  readonly mode: number;
  readonly errors: {
    readonly destinationFailure: (error: GitRepositoryError) => E;
    readonly buildFolderNotDirectory: () => E;
  };
}) {
  const { destinationParent, hidden, session, handles, mode, errors } = options;
  const fail = (error: GitRepositoryError) => Effect.fail(errors.destinationFailure(error));
  const buildParentPath = dirname(hidden);
  const foldersParent = samePath(buildParentPath, destinationParent.path)
    ? destinationParent
    : yield* openOwnedDirectory(buildParentPath);
  if (foldersParent !== destinationParent) handles.push(foldersParent);
  let buildName = basename(hidden);
  const existing = yield* foldersParent.stat(buildName).pipe(Effect.catch(fail));
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink())
      return yield* Effect.fail(errors.buildFolderNotDirectory());
    yield* foldersParent.remove(buildName).pipe(Effect.catch(fail));
  }
  let buildParent = foldersParent;
  if (process.platform !== "win32") {
    const sessionDirectory = yield* openOwnedDirectory(
      yield* gitFs(() => realpath(session), "Could not open the private build folder."),
    );
    handles.push(sessionDirectory);
    handles.push(yield* sessionDirectory.makeDirectory("probe", 0o777));
    const tried = yield* sessionDirectory.move("probe", foldersParent, buildName).pipe(Effect.catch(fail));
    if (tried === "moved") {
      yield* foldersParent.removeEmpty(buildName).pipe(Effect.catch(fail));
      const mirror = yield* sessionDirectory.makeDirectory("access", 0o777);
      handles.push(mirror);
      if (yield* mirror.inheritAccess(destinationParent)) [buildParent, buildName] = [mirror, "checkout"];
    }
  }
  const beside = buildParent === foldersParent;
  const made = buildParent.makeDirectory(buildName, mode);
  const buildDirectory = yield* beside ? made.pipe(Effect.catch(fail)) : made;
  handles.push(buildDirectory);
  return {
    path: join(buildParent.path, buildName),
    parent: buildParent,
    name: buildName,
    directory: buildDirectory,
    beside,
  };
});

export const placePrivateBuild = Effect.fnUntraced(function* <E>(options: {
  readonly build: PrivateBuild;
  readonly destinationParent: OwnedDirectory;
  readonly destinationName: string;
  readonly mode?: number;
  readonly retainHandle?: boolean;
  readonly onMoved?: () => void;
  readonly errors: {
    readonly movedFolderChanged: () => E;
    readonly destinationExists: () => E;
    readonly crossDevice: () => E;
    readonly filesOpen: () => GitRepositoryError;
  };
}) {
  const { build, destinationParent, destinationName, mode, onMoved, errors } = options;
  const buildInfo = yield* build.parent.stat(build.name);
  if (!sameFolder(buildInfo, build.directory.identity))
    return yield* Effect.fail(errors.movedFolderChanged());
  if ((yield* destinationParent.stat(destinationName)) !== undefined)
    return yield* Effect.fail(errors.destinationExists());
  const result = yield* build.parent.move(build.name, destinationParent, destinationName);
  if (result === "cross-device") return yield* Effect.fail(errors.crossDevice());
  if (result === "files-open") return yield* Effect.fail(errors.filesOpen());
  onMoved?.();
  const placed = yield* destinationParent.stat(destinationName);
  if (!sameFolder(placed, build.directory.identity)) return yield* Effect.fail(errors.movedFolderChanged());
  if (mode !== undefined) yield* build.directory.setMode(mode);
  if (!options.retainHandle) yield* build.directory.close;
});

/**
 * Remove an unfinished build at the place it was built, only while that entry is still the folder
 * opened for this build. A moved build has no entry there and is left alone. Failures are returned so
 * each caller can ignore or report them.
 */
export const discardPrivateBuild = Effect.fnUntraced(function* (build: PrivateBuild | undefined) {
  if (build === undefined) return;
  const info = yield* build.parent.stat(build.name);
  if (sameFolder(info, build.directory.identity)) yield* build.parent.remove(build.name);
});

/** Roll back a worktree build, including the destination when the build already moved there. */
export const rollbackPrivateBuild = Effect.fnUntraced(function* (options: {
  readonly build: PrivateBuild;
  readonly destinationParent: OwnedDirectory;
  readonly destinationName: string;
  readonly moved: boolean;
}) {
  const { build, destinationParent, destinationName, moved } = options;
  if (!moved) return yield* discardPrivateBuild(build);
  const info = yield* destinationParent.stat(destinationName);
  if (sameFolder(info, build.directory.identity)) yield* destinationParent.remove(destinationName);
});
