import { type BigIntStats, constants } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import { isErrnoCode } from "@lando/sdk/errno";
import { gitFs, optionalStat } from "./inert-git.ts";
import { childPath } from "./staging.ts";

const unlessRefused = <A>(work: Promise<A>) =>
  work.catch((cause: unknown) => {
    if (isErrnoCode(cause, "EACCES")) return undefined;
    throw cause;
  });

/** The commands that take these mounts out. Windows has none, so this can quote for a Unix shell. */
export const unmount = (folders: readonly string[]) =>
  folders.map((folder) => `umount '${folder.replaceAll("'", `'\\''`)}'`).join("\n");

/** Everything in a folder that can be a folder, without looking at each file. */
const possibleFolders = async (folder: string | Buffer) => {
  const entries = await readdir(folder, { withFileTypes: true });
  // A name that is not valid UTF-8 is lost in its text, so it has to be read again as bytes.
  if (entries.some(({ name }) => name.includes("\uFFFD")))
    return (await readdir(folder, { encoding: "buffer" })).map((name) => childPath(folder, name));
  return entries.flatMap((entry) =>
    entry.isDirectory() ? [childPath(folder, Buffer.from(entry.name))] : [],
  );
};

/**
 * The folders in a workspace that this user can never empty: a container can create folders that belong to
 * another user. Folders below a listed one are left out. It reads folders, not files, so a preview can run it.
 */
export const undeletableFolders = (root: string) =>
  gitFs(
    async (signal) => {
      const uid = process.getuid?.();
      if (uid === undefined || uid === 0) return [];
      const isOwn = (info: BigIntStats) => info.uid === BigInt(uid);
      const found: string[] = [];
      const canEmpty = async (folder: string | Buffer, info: BigIntStats) => {
        const names = await unlessRefused(readdir(folder, { encoding: "buffer" }));
        if (names === undefined) return false;
        if (names.length === 0) return true;
        const writable = access(folder, constants.W_OK | constants.X_OK).then(() => true);
        if ((await unlessRefused(writable)) !== true) return false;
        // In a sticky folder, only the owner of an entry can delete it.
        if ((info.mode & 0o1000n) === 0n) return true;
        const entries = await Promise.all(names.map((name) => optionalStat(childPath(folder, name))));
        return entries.every((entry) => entry === undefined || isOwn(entry));
      };
      const walk = async (folder: string | Buffer): Promise<void> => {
        signal.throwIfAborted();
        // Only a folder of this user's own refuses here, and its mode can be changed.
        const info = await unlessRefused(optionalStat(folder));
        if (info?.isDirectory() !== true) return;
        if (!isOwn(info) && !(await canEmpty(folder, info))) {
          found.push(folder.toString());
          return;
        }
        for (const child of (await unlessRefused(possibleFolders(folder))) ?? []) await walk(child);
      };
      await walk(root);
      return found.sort();
    },
    `Could not check who owns the folders in ${JSON.stringify(root)}.`,
  );

const isAt = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** The mount points at or below a folder, from the lines of Linux's `mountinfo`. */
const listedMounts = (table: string, root: string) =>
  table.split("\n").flatMap((line) => {
    const escaped = line.split(" ")[4] ?? "";
    // The kernel writes a blank, a tab, a line break and a backslash as an octal number.
    const path = escaped.replace(/\\([0-7]{3})/gu, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 8)),
    );
    return isAt(path, root) ? [path] : [];
  });

/** Folders on another device than the one that holds them. A bind mount of the same device stays unseen. */
const otherDevices = async (root: string, signal: AbortSignal) => {
  const found: string[] = [];
  const device = (await optionalStat(root))?.dev;
  const walk = async (folder: string | Buffer): Promise<void> => {
    signal.throwIfAborted();
    const info = await unlessRefused(optionalStat(folder));
    if (info?.isDirectory() !== true) return;
    if (info.dev !== device) {
      found.push(folder.toString());
      return;
    }
    for (const child of (await unlessRefused(possibleFolders(folder))) ?? []) await walk(child);
  };
  await walk(root);
  return found;
};

/**
 * Other file systems that someone mounted in a folder, the deepest first. Deleting the folder would delete the
 * files there. On Linux the kernel's own list decides; it also has the mounts that a walk cannot reach.
 */
export const mountedFolders = (root: string) =>
  gitFs(
    async (signal) => {
      if (process.platform === "win32") return [];
      const table = await readFile("/proc/self/mountinfo", "utf8").catch((cause: unknown) => {
        if (isErrnoCode(cause, "ENOENT")) return undefined;
        throw cause;
      });
      const found = table === undefined ? await otherDevices(root, signal) : listedMounts(table, root);
      const depth = (path: string) => path.split("/").length;
      return [...new Set(found)].sort((a, b) => depth(b) - depth(a) || a.localeCompare(b));
    },
    `Could not check for other file systems in ${JSON.stringify(root)}.`,
  );
