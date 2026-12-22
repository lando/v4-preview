import { closeSync, fchmodSync, fstatSync, fsyncSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";

const openAnonymous = 0o20200000 | 0o2 | 0o2000000; // O_TMPFILE | O_RDWR | O_CLOEXEC, Linux x64
const atEmptyPath = 0x1000;

interface InodeIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

export class AnonymousCreateError extends Error {
  constructor(readonly stage: "unsupported" | "stage" | "admission" | "link" | "visible-unsettled") {
    super(`Private file publication failed (${stage}).`);
  }
}

/**
 * The caller owns the directory descriptor and canonical mutation claim throughout.
 * The callback durably binds the inode to the original intent and rechecks policy.
 */
export async function publishAnonymousFile(
  directory: number,
  leaf: string,
  bytes: Uint8Array,
  recordIntentAndCheckPolicy: (identity: InodeIdentity) => Promise<void>,
  settleLinked?: (identity: InodeIdentity) => Promise<void>,
): Promise<void> {
  if (process.platform !== "linux" || process.arch !== "x64" || process.getuid === undefined)
    throw new AnonymousCreateError("unsupported");
  if (!leaf || leaf === "." || leaf === ".." || /[/\\]/u.test(leaf) || leaf.includes("\0"))
    throw new AnonymousCreateError("stage");

  let stage: AnonymousCreateError["stage"] = "unsupported";
  let failure: AnonymousCreateError | undefined;
  let fd = -1;
  let closeLibrary: (() => void) | undefined;
  try {
    const { dlopen } = await import("bun:ffi");
    const libc = dlopen("libc.so.6", {
      openat: { args: ["i32", "ptr", "i32", "u32"], returns: "i32" },
      linkat: { args: ["i32", "ptr", "i32", "ptr", "i32"], returns: "i32" },
    });
    closeLibrary = () => libc.close();
    fd = libc.symbols.openat(directory, Buffer.from(".\0"), openAnonymous, 0o600);
    if (fd < 0) throw new AnonymousCreateError("unsupported");
    stage = "stage";
    fchmodSync(fd, 0o600);
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 0n ||
      stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o7777n) !== 0o600n
    ) {
      throw new AnonymousCreateError(stage);
    }
    writeFileSync(fd, bytes);
    fsyncSync(fd);

    stage = "admission";
    await recordIntentAndCheckPolicy({ device: stat.dev, inode: stat.ino });
    stage = "link";
    if (libc.symbols.linkat(fd, Buffer.alloc(1), directory, Buffer.from(`${leaf}\0`), atEmptyPath) !== 0)
      throw new AnonymousCreateError("link");
    stage = "visible-unsettled";
    fsyncSync(directory);
    await settleLinked?.({ device: stat.dev, inode: stat.ino });
  } catch {
    failure = new AnonymousCreateError(stage);
  }
  try {
    if (fd >= 0) closeSync(fd);
  } catch {
    failure ??= new AnonymousCreateError(stage);
  }
  try {
    closeLibrary?.();
  } catch {
    failure ??= new AnonymousCreateError(stage);
  }
  if (failure !== undefined) throw failure;
}

/** Check that staging is supported without creating a named entry. */
export async function checkAnonymousStaging(directory: number): Promise<void> {
  let staged = false;
  try {
    await publishAnonymousFile(directory, "capability-check", new Uint8Array(), async () => {
      staged = true;
      throw new AnonymousCreateError("admission");
    });
  } catch (error) {
    if (staged && error instanceof AnonymousCreateError && error.stage === "admission") return;
    throw error;
  }
  throw new AnonymousCreateError("unsupported");
}

/** Release both handles after a failed root publication without replacing its outcome. */
export async function releaseFailedRootPublication(
  failure: unknown,
  directory: Pick<FileHandle, "close"> | undefined,
  closeLibrary: () => void,
): Promise<never> {
  try {
    await directory?.close();
  } catch {
    // The original failure still determines the outcome.
  }
  try {
    closeLibrary();
  } catch {
    // An empty stage stays available for inspection on uncertainty.
  }
  throw failure;
}

/** Publish an empty, owner-only directory through an already verified parent descriptor. */
export async function publishProtectedRoot(
  parent: number,
  leaf: string,
  beforeRename: (stage: string, identity: InodeIdentity) => Promise<void>,
): Promise<InodeIdentity & { readonly directory: FileHandle }> {
  if (process.platform !== "linux" || process.arch !== "x64" || process.getuid === undefined)
    throw new AnonymousCreateError("unsupported");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(leaf)) throw new AnonymousCreateError("admission");
  const { constants } = await import("node:fs");
  const { lstat, mkdtemp, open } = await import("node:fs/promises");
  const { basename, join } = await import("node:path");
  const { dlopen } = await import("bun:ffi");
  const libc = dlopen("libc.so.6", {
    renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
  });
  let retained: FileHandle | undefined;
  let identity: InodeIdentity;
  try {
    const anchor = `/proc/self/fd/${parent}`;
    const actual = await lstat(`${anchor}/.`, { bigint: true });
    const held = fstatSync(parent, { bigint: true });
    if (
      !held.isDirectory() ||
      actual.dev !== held.dev ||
      actual.ino !== held.ino ||
      held.uid !== BigInt(process.getuid()) ||
      (held.mode & 0o022n) !== 0n
    )
      throw new AnonymousCreateError("admission");
    const stage = await mkdtemp(join(anchor, ".lando-empty-root-"));
    const stageName = basename(stage);
    const directory = await open(stage, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    retained = directory;
    const inode = await directory.stat({ bigint: true });
    if (inode.uid !== held.uid || (inode.mode & 0o7777n) !== 0o700n)
      throw new AnonymousCreateError("admission");
    identity = { device: inode.dev, inode: inode.ino };
    await beforeRename(stageName, identity);
    const staged = await lstat(stage, { bigint: true });
    if (!staged.isDirectory() || staged.dev !== inode.dev || staged.ino !== inode.ino)
      throw new AnonymousCreateError("admission");
    if (
      libc.symbols.renameat2(parent, Buffer.from(`${stageName}\0`), parent, Buffer.from(`${leaf}\0`), 1) !== 0
    )
      throw new AnonymousCreateError("link");
    const final = await lstat(join(anchor, leaf), { bigint: true });
    if (!final.isDirectory() || final.dev !== inode.dev || final.ino !== inode.ino)
      throw new AnonymousCreateError("visible-unsettled");
    await directory.sync();
    fsyncSync(parent);
  } catch (error) {
    return releaseFailedRootPublication(error, retained, () => libc.close());
  }
  try {
    libc.close();
  } catch {
    await retained.close().catch(() => {});
    throw new AnonymousCreateError("visible-unsettled");
  }
  return { ...identity, directory: retained };
}
