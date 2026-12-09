import type { Stats } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { ContainerPlanError } from "./container-plan-error.ts";

/** The filesystem operations publication uses; tests inject interleavings and host quirks. */
export interface PrivateCopyFs {
  readonly stat: (path: string) => Promise<Pick<Stats, "mode" | "isFile">>;
  readonly readFile: (path: string) => Promise<Uint8Array>;
  /** Create `path` exclusively, write `contents`, fsync, and close. */
  readonly writeSynced: (path: string, contents: Uint8Array) => Promise<void>;
  readonly mkdir: (
    path: string,
    options: { readonly recursive?: boolean; readonly mode: number },
  ) => Promise<unknown>;
  readonly chmod: (path: string, mode: number) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly rm: (
    path: string,
    options: { readonly recursive: boolean; readonly force: boolean },
  ) => Promise<void>;
}

export const nodePrivateCopyFs: PrivateCopyFs = {
  stat,
  readFile,
  writeSynced: async (path, contents) => {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  mkdir,
  chmod,
  rename,
  rm,
};

const errorCode = (cause: unknown): unknown =>
  cause instanceof Error && "code" in cause ? cause.code : undefined;

const absent = (cause: unknown): boolean => errorCode(cause) === "ENOENT" || errorCode(cause) === "ENOTDIR";

// Windows only maps the owner write bit onto the read-only attribute.
const permissionBits = (mode: number): number =>
  process.platform === "win32" ? mode & 0o200 : mode & 0o7777;

type PublishedCopy =
  | { readonly kind: "missing" }
  | { readonly kind: "present"; readonly digestMatches: boolean; readonly bits: number | undefined };

const inspectCopy = async (
  fs: PrivateCopyFs,
  paths: { readonly published: string; readonly source: string },
  digest: string,
): Promise<PublishedCopy> => {
  try {
    await fs.stat(paths.published);
  } catch (cause) {
    if (absent(cause)) return { kind: "missing" };
    throw cause;
  }
  try {
    const info = await fs.stat(paths.source);
    if (!info.isFile()) return { kind: "present", digestMatches: false, bits: undefined };
    return {
      kind: "present",
      digestMatches: sha256Hex(await fs.readFile(paths.source)) === digest,
      bits: permissionBits(info.mode),
    };
  } catch (cause) {
    if (absent(cause)) return { kind: "present", digestMatches: false, bits: undefined };
    throw cause;
  }
};

/** Best-effort removal of a Lando-owned staging entry; a leftover hidden entry is harmless garbage. */
const discard = async (fs: PrivateCopyFs, path: string): Promise<void> => {
  try {
    await fs.rm(path, { recursive: true, force: true });
  } catch {
    // Never let cleanup replace the outcome it follows.
  }
};

const stageFile = async (fs: PrivateCopyFs, path: string, contents: Uint8Array, mode: number) => {
  await fs.writeSynced(path, contents);
  await fs.chmod(path, mode);
};

// Windows refuses to replace a read-only file, so the doomed copy loses that attribute first.
const replaceFile = async (fs: PrivateCopyFs, from: string, to: string, mode: number) => {
  try {
    await fs.rename(from, to);
  } catch (cause) {
    if (process.platform !== "win32" || (errorCode(cause) !== "EPERM" && errorCode(cause) !== "EACCES"))
      throw cause;
    await fs.chmod(to, mode | 0o200);
    await fs.rename(from, to);
  }
};

/**
 * Repair the published file in place. A fresh staged file beside it is renamed
 * over it, so the path never disappears: a container that binds the old inode
 * keeps it, later binds see identical bytes, and concurrent repairers converge.
 * When the published bytes are right and a freshly staged file reads back with
 * the same permission bits, the host cannot represent the requested mode any
 * better, so the copy is accepted instead of being repaired on every start.
 */
const repairCopy = async (
  fs: PrivateCopyFs,
  paths: { readonly published: string; readonly source: string; readonly key: string },
  found: Extract<PublishedCopy, { readonly kind: "present" }>,
  wanted: { readonly contents: Uint8Array; readonly mode: number },
): Promise<void> => {
  const staging = join(paths.published, `.${paths.key}.${crypto.randomUUID()}`);
  try {
    await stageFile(fs, staging, wanted.contents, wanted.mode);
    const stagedBits = permissionBits((await fs.stat(staging)).mode);
    if (found.digestMatches && found.bits === stagedBits) {
      await discard(fs, staging);
      return;
    }
    await replaceFile(fs, staging, paths.source, wanted.mode);
  } catch (cause) {
    await discard(fs, staging);
    throw cause;
  }
};

/** First publication: a whole staged directory renamed into place; a lost race adopts the winner's copy. */
const publishDirectory = async (
  fs: PrivateCopyFs,
  paths: { readonly directory: string; readonly published: string; readonly key: string },
  wanted: { readonly contents: Uint8Array; readonly mode: number },
): Promise<boolean> => {
  const staging = join(paths.directory, `.${paths.key}.${crypto.randomUUID()}`);
  try {
    await fs.mkdir(staging, { mode: 0o700 });
    await stageFile(fs, join(staging, paths.key), wanted.contents, wanted.mode);
    await fs.rename(staging, paths.published);
    return true;
  } catch (cause) {
    await discard(fs, staging);
    if (errorCode(cause) === "EEXIST" || errorCode(cause) === "ENOTEMPTY") return false;
    throw cause;
  }
};

/**
 * Publish `contents` as `<root>/file-mode-mounts/<digest>-<mode>/<digest>-<mode>`.
 * The path is a pure function of content and mode, shared by every app and
 * process, and once published it never disappears.
 */
export const publishPrivateCopy = async (
  root: string,
  wanted: { readonly contents: Uint8Array; readonly mode: number },
  fs: PrivateCopyFs = nodePrivateCopyFs,
) => {
  const digest = sha256Hex(wanted.contents);
  const directory = join(root, "file-mode-mounts");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  const key = `${digest}-${wanted.mode.toString(8)}`;
  const published = join(directory, key);
  const source = join(published, key);
  const paths = { directory, published, source, key };
  const first = await inspectCopy(fs, paths, digest);
  if (first.kind === "missing" && (await publishDirectory(fs, paths, wanted))) return { source, digest };
  const found = first.kind === "missing" ? await inspectCopy(fs, paths, digest) : first;
  if (found.kind === "missing")
    throw new ContainerPlanError("A private file copy vanished during publication.", { path: published });
  if (!found.digestMatches || found.bits !== permissionBits(wanted.mode))
    await repairCopy(fs, paths, found, wanted);
  return { source, digest };
};
