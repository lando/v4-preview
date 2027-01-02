import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isErrnoCode } from "@lando/sdk/errors";
import { containedPath } from "./tree.ts";

export const BLOB = "file";

const unchanged = (before: BigIntStats, after: BigIntStats) =>
  before.ino !== 0n &&
  before.dev === after.dev &&
  before.ino === after.ino &&
  before.nlink === after.nlink &&
  before.mode === after.mode &&
  before.size === after.size &&
  before.mtimeNs === after.mtimeNs &&
  before.ctimeNs === after.ctimeNs &&
  !after.isSymbolicLink();

// A file entry has exactly one regular leaf. Never walk a suspect tree to decide whether to repair it.
const inspectFileTree = async (root: string, expected: string) => {
  const directory = await lstat(root, { bigint: true });
  if (directory.ino === 0n) throw new TypeError("Cannot identify the pinned file directory.");
  if (!directory.isDirectory() || directory.isSymbolicLink() || (await realpath(root)) !== root)
    return undefined;
  const entries = await opendir(root);
  try {
    if ((await entries.read())?.name !== BLOB || (await entries.read()) !== null) return undefined;
  } finally {
    await entries.close();
  }

  const path = containedPath(root, BLOB);
  const before = await lstat(path, { bigint: true });
  if (before.ino === 0n) throw new TypeError("Cannot identify the pinned file.");
  const size = Number(before.size);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1n ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    return undefined;
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!unchanged(before, await file.stat({ bigint: true }))) return undefined;
    const blob = createHash("sha256");
    // Stream the same single-entry framing as createSourceTreeDigest without buffering the file.
    const tree = createHash("sha256")
      .update(JSON.stringify([BLOB, "file", (before.mode & 0o111n) !== 0n, size]))
      .update("\0");
    const buffer = new Uint8Array(64 * 1024);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) return undefined;
      const chunk = buffer.subarray(0, bytesRead);
      blob.update(chunk);
      tree.update(chunk);
      offset += bytesRead;
    }
    if (
      (await file.read(buffer, 0, 1, size)).bytesRead !== 0 ||
      !unchanged(before, await file.stat({ bigint: true })) ||
      !unchanged(before, await lstat(path, { bigint: true })) ||
      !unchanged(directory, await lstat(root, { bigint: true })) ||
      (await realpath(root)) !== root ||
      blob.digest("hex") !== expected
    )
      return undefined;
    return tree.digest("hex");
  } finally {
    await file.close();
  }
};

export const verifiedFileTreeDigest = async (root: string, expected: string) => {
  try {
    return await inspectFileTree(root, expected);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};
