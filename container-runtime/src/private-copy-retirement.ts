import type { Dirent } from "node:fs";
import { chmod, lstat, mkdir, readdir, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { privateMountsDir, privateMountsOwnerDir, privateMountsProviderDir } from "@lando/paths";
import { errnoCode, isErrnoCode } from "@lando/sdk/errno";
import { ContainerPlanError } from "./container-plan-error.ts";

type Owner = {
  readonly userDataRoot: string;
  readonly ownerKey: string;
};

// Stay in the reserved hidden namespace, and shorter than a staging filename on Windows.
const markerName = (key: string): string => `.${key}.keep`;
const isPublishedCopy = (entry: Dirent): boolean => entry.isFile() && !entry.name.startsWith(".");

const ifMissing = <A>(cause: unknown, fallback: A): A => {
  if (isErrnoCode(cause, "ENOENT")) return fallback;
  throw cause;
};

/** Only traverse actual directories below the configured user data root. */
const isDirectory = async (path: string): Promise<boolean> => {
  const entry = await lstat(path).catch((cause) => ifMissing(cause, undefined));
  if (entry === undefined) return false;
  if (!entry.isDirectory()) throw new ContainerPlanError("Invalid private copy directory.");
  return true;
};

const ownerExists = async ({ userDataRoot, ownerKey }: Owner): Promise<boolean> =>
  (await isDirectory(privateMountsDir(userDataRoot))) &&
  (await isDirectory(privateMountsOwnerDir(userDataRoot, ownerKey)));

const providerDirectory = ({ userDataRoot, ownerKey }: Owner, providerId: string): string => {
  const owner = privateMountsOwnerDir(userDataRoot, ownerKey);
  const directory = privateMountsProviderDir(userDataRoot, ownerKey, providerId);
  if (basename(directory) !== providerId || dirname(directory) !== owner)
    throw new ContainerPlanError("Invalid private copy provider.");
  return directory;
};

const readEntries = (directory: string): Promise<readonly Dirent[]> =>
  readdir(directory, { withFileTypes: true }).catch((cause) => ifMissing(cause, []));

const removeEmptyDirectory = (directory: string): Promise<void> =>
  rmdir(directory).catch((cause) => ifMissing(cause, undefined));

/**
 * Forgetting a storage receipt does not stop its consumers. An empty sibling directory
 * pins each existing copy in place, without recording bytes or authorizing any cleanup.
 */
export const retainProviderPrivateCopies = async (owner: Owner, providerId: string): Promise<void> => {
  if (!(await ownerExists(owner))) return;
  const provider = providerDirectory(owner, providerId);
  if (!(await isDirectory(provider))) return;
  for (const container of await readEntries(provider)) {
    if (!container.isDirectory()) continue;
    const directory = join(provider, container.name);
    if (!(await isDirectory(directory))) continue;
    for (const entry of await readEntries(directory)) {
      if (!isPublishedCopy(entry)) continue;
      const marker = join(directory, markerName(entry.name));
      await mkdir(marker, { mode: 0o700 }).catch(async (cause) => {
        if (!isErrnoCode(cause, "EEXIST") || !(await isDirectory(marker))) throw cause;
      });
    }
  }
};

const removeEntry = async (path: string): Promise<void> => {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (cause) {
    if (process.platform !== "win32" || (errnoCode(cause) !== "EPERM" && errnoCode(cause) !== "EACCES"))
      throw cause;
    const entry = await lstat(path).catch((error) => ifMissing(error, undefined));
    if (entry === undefined) return;
    if (entry.isDirectory()) {
      for (const child of await readEntries(path)) await removeEntry(join(path, child.name));
      await rmdir(path).catch((error) => ifMissing(error, undefined));
    } else {
      if (entry.isFile()) await chmod(path, 0o600);
      await rm(path, { recursive: true, force: true });
    }
  }
};

const pruneCopies = async (directory: string, active: ReadonlySet<string>): Promise<boolean> => {
  if (!(await isDirectory(directory))) return true;
  const entries = await readEntries(directory);
  const markers = new Set(entries.filter((entry) => entry.isDirectory()).map(({ name }) => name));
  const keep = new Set(active);
  for (const entry of entries) {
    if (!isPublishedCopy(entry)) continue;
    const marker = markerName(entry.name);
    if (markers.has(marker)) {
      keep.add(entry.name);
      keep.add(marker);
    }
  }
  for (const { name } of entries) {
    if (!keep.has(name)) await removeEntry(join(directory, name));
  }
  return keep.size === 0;
};

/** Best-effort pruning after activation; a newly applied plan does not unpin old copies. */
export const pruneContainerPrivateCopies = async (
  directory: string,
  active?: ReadonlySet<string>,
): Promise<void> => {
  const provider = dirname(directory);
  const owner = dirname(provider);
  try {
    if (!(await isDirectory(dirname(owner))) || !(await isDirectory(owner)) || !(await isDirectory(provider)))
      return;
    if ((await pruneCopies(directory, active ?? new Set())) && active === undefined)
      await removeEmptyDirectory(directory);
  } catch {
    // A later activation or destroy can retry.
  }
};

type ProviderScope = {
  readonly providerId?: string | undefined;
  readonly keptProviders?: ReadonlySet<string> | undefined;
};

/** Remove unpinned copies after teardown. Pins are settled; deferred providers still block completion. */
export const retireOwnerPrivateCopies = async (
  owner: Owner,
  { providerId, keptProviders }: ProviderScope,
): Promise<boolean> => {
  if (!(await ownerExists(owner))) return true;
  const ownerDir = privateMountsOwnerDir(owner.userDataRoot, owner.ownerKey);
  const providerNames =
    providerId === undefined ? (await readEntries(ownerDir)).map(({ name }) => name) : [providerId];
  let complete = true;
  for (const name of providerNames) {
    if (keptProviders?.has(name.toLowerCase())) {
      complete = false;
      continue;
    }
    const provider = providerDirectory(owner, name);
    const entry = await lstat(provider).catch((cause) => ifMissing(cause, undefined));
    if (entry === undefined) continue;
    if (!entry.isDirectory()) {
      await removeEntry(provider);
      continue;
    }
    let empty = true;
    for (const container of await readEntries(provider)) {
      const directory = join(provider, container.name);
      if (!container.isDirectory()) await removeEntry(directory);
      else if (await pruneCopies(directory, new Set())) await removeEmptyDirectory(directory);
      else empty = false;
    }
    if (empty) await removeEmptyDirectory(provider);
  }
  // Another provider or a pinned container can still have copies there.
  await removeEmptyDirectory(ownerDir).catch((cause) => {
    if (!isErrnoCode(cause, "ENOTEMPTY") && !isErrnoCode(cause, "EEXIST")) throw cause;
  });
  return complete;
};
