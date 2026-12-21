import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";

export type ManagedEntryPlacement =
  | { readonly kind: "absent" }
  | { readonly kind: "dangling"; readonly link: string }
  | { readonly kind: "directory"; readonly path: string; readonly real: string }
  | { readonly kind: "symlink"; readonly link: string; readonly target?: string }
  | { readonly kind: "unresolved"; readonly path: string; readonly cause?: unknown };

export interface ManagedStoragePlacement {
  readonly runtime: ManagedEntryPlacement;
  readonly storage: ManagedEntryPlacement;
}

const judgeEntry = async (entryPath: string): Promise<ManagedEntryPlacement> => {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(entryPath);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return { kind: "absent" };
    return { kind: "unresolved", path: entryPath, cause };
  }
  if (info.isSymbolicLink()) {
    try {
      const target = await realpath(entryPath);
      return { kind: "symlink", link: entryPath, target };
    } catch (cause) {
      if (isErrnoCode(cause, "ENOENT")) return { kind: "dangling", link: entryPath };
      return { kind: "unresolved", path: entryPath, cause };
    }
  }
  if (!info.isDirectory()) return { kind: "unresolved", path: entryPath };
  try {
    return { kind: "directory", path: entryPath, real: await realpath(entryPath) };
  } catch (cause) {
    return { kind: "unresolved", path: entryPath, cause };
  }
};

/**
 * Classify the managed Linux runtime directory and its storage without following a link.
 * A non-dangling link at either entry is relocated storage; a dangling link is not storage.
 */
export const managedStoragePlacement = async (input: {
  readonly runtimeDir: string;
  readonly userDataRoot: string;
}): Promise<ManagedStoragePlacement> => {
  const runtime = await judgeEntry(input.runtimeDir);
  const storage =
    runtime.kind === "directory"
      ? await judgeEntry(join(input.runtimeDir, "storage"))
      : ({ kind: "absent" } as const);
  return { runtime, storage };
};
