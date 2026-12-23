import type { Stats } from "node:fs";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { errnoCode } from "@lando/sdk/errno";
import { ContainerPlanError } from "./container-plan-error.ts";

/** The filesystem operations publication and pruning use; tests inject interleavings and host quirks. */
export interface PrivateCopyFs {
  readonly stat: (path: string) => Promise<Pick<Stats, "mode" | "isFile">>;
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly readdir: (path: string) => Promise<readonly string[]>;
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
  readdir,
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

const absent = (cause: unknown): boolean => errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ENOTDIR";

class PrivateCopyPublicationError extends ContainerPlanError {
  constructor(readonly code: string | undefined) {
    super(`Could not publish a private file copy${code === undefined ? "." : ` (${code}).`}`);
  }
}

// Windows only maps the owner write bit onto the read-only attribute.
const permissionBits = (mode: number): number =>
  process.platform === "win32" ? mode & 0o200 : mode & 0o7777;

type PublishedCopy =
  | { readonly kind: "missing" }
  | { readonly kind: "present"; readonly digestMatches: boolean; readonly bits: number | undefined };

const inspectCopy = async (fs: PrivateCopyFs, source: string, digest: string): Promise<PublishedCopy> => {
  try {
    const info = await fs.stat(source);
    if (!info.isFile()) return { kind: "present", digestMatches: false, bits: undefined };
    return {
      kind: "present",
      digestMatches: sha256Hex(await fs.readFile(source)) === digest,
      bits: permissionBits(info.mode),
    };
  } catch (cause) {
    if (absent(cause)) return { kind: "missing" };
    throw cause;
  }
};

/** Best-effort removal of a Lando-owned staging entry; a leftover hidden entry is pruned on next start. */
const discard = async (fs: Pick<PrivateCopyFs, "rm">, path: string): Promise<void> => {
  await fs.rm(path, { recursive: true, force: true }).catch(() => undefined);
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
    if (process.platform !== "win32" || (errnoCode(cause) !== "EPERM" && errnoCode(cause) !== "EACCES"))
      throw cause;
    await fs.chmod(to, mode | 0o200);
    await fs.rename(from, to);
  }
};

/**
 * 128-bit content prefix plus octal mode: keeps copy filenames to <=37 chars so
 * `<userDataRoot>/private-mounts/<ownerKey>/<providerId>/<service>/<key>` stays
 * within Windows' legacy MAX_PATH limit while full SHA-256 verification guards content.
 */
export const privateCopyKey = (digest: string, mode: number): string =>
  `${digest.slice(0, 32)}-${mode.toString(8)}`;

const randomTag = (): string => crypto.randomUUID().replaceAll("-", "").slice(0, 8);

/**
 * Publish `contents` as `<directory>/<digest32>-<mode>` without a cross-process lock.
 *
 * Each app, provider, and service owns its own directory, and one-off ephemeral runs use
 * a separate scoped directory, so concurrent publishers either write to disjoint directories
 * or converge on identical bytes and mode via atomic rename from a uniquely named temp file.
 * Repair renames a freshly staged file over the target so the bound path never disappears.
 */
export const publishPrivateCopy = async (
  directory: string,
  wanted: { readonly contents: Uint8Array; readonly mode: number },
  fs: PrivateCopyFs = nodePrivateCopyFs,
): Promise<{ readonly source: string; readonly digest: string; readonly key: string }> => {
  const digest = sha256Hex(wanted.contents);
  const key = privateCopyKey(digest, wanted.mode);
  const source = join(directory, key);
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
    const found = await inspectCopy(fs, source, digest);
    if (found.kind === "present" && found.digestMatches && found.bits === permissionBits(wanted.mode))
      return { source, digest, key };
    const staging = join(directory, `.${key}.${randomTag()}`);
    try {
      await stageFile(fs, staging, wanted.contents, wanted.mode);
      if (found.kind === "present" && found.digestMatches) {
        const stagedBits = permissionBits((await fs.stat(staging)).mode);
        if (found.bits === stagedBits) {
          await discard(fs, staging);
          return { source, digest, key };
        }
      }
      await replaceFile(fs, staging, source, wanted.mode);
    } catch (cause) {
      await discard(fs, staging);
      throw cause;
    }
    return { source, digest, key };
  } catch (cause) {
    if (cause instanceof PrivateCopyPublicationError) throw cause;
    throw new PrivateCopyPublicationError(errnoCode(cause));
  }
};

/**
 * Best-effort removal of superseded copies and stale staging entries in one service's directory.
 * Any failure is ignored: leftovers are cleaned up on the next start of that service or at destroy.
 */
export const pruneServicePrivateCopies = async (
  directory: string,
  keepKeys: ReadonlySet<string>,
  fs: Pick<PrivateCopyFs, "readdir" | "chmod" | "rm"> = nodePrivateCopyFs,
): Promise<void> => {
  const entries = await fs.readdir(directory).catch(() => undefined);
  if (entries === undefined) return;
  for (const name of entries) {
    if (keepKeys.has(name)) continue;
    const target = join(directory, name);
    await fs.rm(target, { recursive: true, force: true }).catch(async (cause) => {
      if (process.platform !== "win32" || (errnoCode(cause) !== "EPERM" && errnoCode(cause) !== "EACCES"))
        return;
      await fs.chmod(target, 0o600).catch(() => undefined);
      await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
    });
  }
};
