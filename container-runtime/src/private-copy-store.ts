import type { Stats } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath } from "@lando/sdk/schema";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { resolveStatePath } from "@lando/state-store/paths";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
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
  readonly utimes: (path: string, time: Date) => Promise<void>;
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
  utimes: (path, time) => utimes(path, time, time),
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

/** Directory under a user-data root holding every published private copy. */
const PRIVATE_COPY_DIRECTORY = "file-mode-mounts";
export const privateCopyDirectory = (root: string): string => join(root, PRIVATE_COPY_DIRECTORY);

export const withPrivateCopyLock = Effect.fnUntraced(function* <A, E, R>(
  root: string,
  body: Effect.Effect<A, E, R>,
) {
  const { file } = yield* resolveStatePath(
    { path: AbsolutePath.make(root) },
    undefined,
    PRIVATE_COPY_DIRECTORY,
    "private-copies",
  );
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      yield* acquireAdvisoryLockAt(`${file}${ADVISORY_LOCK_SUFFIX}`, "private-copies", {
        wait: "operation",
        resource: "private file copies",
        privateFileAccess: access,
      });
      return yield* body;
    }),
  ).pipe(Effect.provide(PrivateFileAccessService.layer));
});

/** The content-addressed key naming one copy: `<sha256>-<octal mode>`. */
export const privateCopyKey = (digest: string, mode: number): string => `${digest}-${mode.toString(8)}`;

/** Whether a name is a staging entry this store creates beside or inside a copy. */
export const isPrivateCopyStagingName = (name: string): boolean =>
  /^\.[a-f0-9]{64}-[0-7]+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(name);

/** Parse a copy key, or undefined when the name is not one this store published. */
export const parsePrivateCopyKey = (
  name: string,
): { readonly digest: string; readonly mode: number } | undefined => {
  const match = /^([a-f0-9]{64})-([0-7]+)$/u.exec(name);
  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { digest: match[1], mode: Number.parseInt(match[2], 8) };
};

/**
 * Publish `contents` as `<root>/file-mode-mounts/<digest>-<mode>/<digest>-<mode>`.
 * The path is a pure function of content and mode, shared by every app and
 * process. The caller holds the store lock; the stamp protects the copy
 * until the provider records the applied plan.
 */
export const publishPrivateCopy = async (
  root: string,
  wanted: { readonly contents: Uint8Array; readonly mode: number },
  fs: PrivateCopyFs = nodePrivateCopyFs,
) => {
  const digest = sha256Hex(wanted.contents);
  const directory = privateCopyDirectory(root);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  const key = privateCopyKey(digest, wanted.mode);
  const published = join(directory, key);
  const source = join(published, key);
  const paths = { directory, published, source, key };
  const first = await inspectCopy(fs, paths, digest);
  if (first.kind !== "missing" || !(await publishDirectory(fs, paths, wanted))) {
    const found = first.kind === "missing" ? await inspectCopy(fs, paths, digest) : first;
    if (found.kind === "missing")
      throw new ContainerPlanError("A private file copy vanished during publication.", { path: published });
    if (!found.digestMatches || found.bits !== permissionBits(wanted.mode))
      await repairCopy(fs, paths, found, wanted);
  }
  await fs.utimes(published, new Date());
  return { source, digest };
};
