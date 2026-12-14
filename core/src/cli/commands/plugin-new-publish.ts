import { lstat, mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { NotImplementedError, causeMessage } from "@lando/sdk/errors";

import {
  type CreatedWitness,
  publishExclusive,
  witnessOf,
  witnessUnchanged,
} from "../../plugins/authoring-kit/exclusive";

const commandError = (message: string, remediation: string): NotImplementedError =>
  new NotImplementedError({ message, commandId: "meta:plugin:new", remediation });

export interface PublishedEntry {
  readonly kind: "dir" | "file";
  readonly witness: CreatedWitness;
}

const sortable = (names: readonly string[]): readonly string[] => [...names].sort();

const sameEntry = (left: CreatedWitness, right: CreatedWitness): boolean =>
  left.dev === right.dev && left.ino === right.ino;

const ownedDirectory = async (
  path: string,
  directories: ReadonlyMap<string, CreatedWitness>,
): Promise<boolean> => {
  const expected = directories.get(path);
  if (expected === undefined) return false;
  const parent = dirname(path);
  if (parent !== path && directories.has(parent) && !(await ownedDirectory(parent, directories)))
    return false;
  const current = await witnessOf(path, "dir");
  return current !== undefined && sameEntry(expected, current);
};

/** Publication refuses anything it cannot create exclusively: links, devices, sockets, FIFOs. */
const preflight = async (path: string): Promise<void> => {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const entry of sortable(await readdir(path))) await preflight(join(path, entry));
    return;
  }
  if (!info.isFile())
    throw commandError(
      `${path} is not a regular file or directory, so Lando cannot publish it.`,
      "Recreate the plugin project; a staged scaffold may only contain files and directories.",
    );
};

const createDirectory = async (target: string): Promise<PublishedEntry> => {
  try {
    await mkdir(target);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "EEXIST")
      throw commandError(
        `Plugin scaffold destination already holds ${target}.`,
        "Rerun the command into an empty directory; Lando never replaces an existing entry.",
      );
    throw cause;
  }
  const witness = await witnessOf(target, "dir");
  if (witness === undefined)
    throw commandError(`Unable to inspect the published directory ${target}.`, "Rerun the command.");
  return { kind: "dir", witness };
};

/**
 * Copy the prepared stage into the destination, creating every directory and file
 * exclusively. `created` records exactly what Lando made so a later failure can take it
 * back without touching anything else.
 */
const publishInto = async (
  stage: string,
  destination: string,
  created: PublishedEntry[],
  directories: Map<string, CreatedWitness>,
): Promise<void> => {
  for (const entry of sortable(await readdir(stage))) {
    if (!(await ownedDirectory(destination, directories)))
      throw commandError(
        `Plugin scaffold destination changed while it was being created: ${destination}.`,
        "Rerun the command into an empty directory; Lando never replaces an existing entry.",
      );
    const source = join(stage, entry);
    const target = join(destination, entry);
    const info = await lstat(source);
    if (info.isDirectory()) {
      const published = await createDirectory(target);
      created.push(published);
      directories.set(target, published.witness);
      await publishInto(source, target, created, directories);
      continue;
    }
    if (!info.isFile())
      throw commandError(
        `${source} is not a regular file or directory, so Lando cannot publish it.`,
        "Recreate the plugin project; a staged scaffold may only contain files and directories.",
      );
    await publishExclusive(source, target, (published) => {
      created.push({ kind: "file", witness: published.witness });
    });
  }
};

/**
 * Undo publication in reverse order. An entry is removed only while it is still the one
 * Lando created, and only while its parent is still the directory Lando created or the
 * destination itself: an edited file, a replaced parent, or a directory that gained an
 * entry is preserved and reported, never deleted recursively.
 */
export const rollbackPublication = async (
  created: readonly PublishedEntry[],
  directories: ReadonlyMap<string, CreatedWitness>,
): Promise<readonly string[]> => {
  const preserved: string[] = [];
  for (const entry of [...created].reverse()) {
    const path = entry.witness.path;
    try {
      if (!(await ownedDirectory(dirname(path), directories))) {
        preserved.push(path);
        continue;
      }
      const current = await witnessOf(path, entry.kind);
      if (current === undefined) continue;
      if (!witnessUnchanged(entry.witness, current)) {
        preserved.push(path);
        continue;
      }
      await (entry.kind === "dir" ? rmdir(path) : unlink(path));
    } catch {
      preserved.push(path);
    }
  }
  return preserved;
};

/**
 * Publish a prepared stage into the empty destination. Publication is defensive: every
 * entry is created exclusively, so a competing write is refused rather than replaced, and
 * a failure part-way takes back only the entries Lando created. This is not an atomic
 * whole-tree swap; it needs the destination to stay empty while it runs.
 */
export const publishPreparedStage = async (stage: string, destination: string): Promise<void> => {
  const root = await lstat(stage).catch(() => undefined);
  if (root?.isDirectory() !== true || root.isSymbolicLink())
    throw commandError(
      `The staged plugin project ${stage} is not a directory.`,
      "Rerun the command; Lando never publishes an unexpected staging path.",
    );
  await preflight(stage);
  const destinationRoot = await witnessOf(destination, "dir");
  if (destinationRoot === undefined)
    throw commandError(
      `The plugin scaffold destination ${destination} is not a directory.`,
      "Rerun the command into an empty directory.",
    );
  const directories = new Map<string, CreatedWitness>([[destination, destinationRoot]]);
  const expected = sortable(await readdir(stage));
  const created: PublishedEntry[] = [];
  try {
    await publishInto(stage, destination, created, directories);
    // The destination must hold exactly what the stage held: an entry beside them appeared
    // while the scaffold was being prepared, so the run is taken back rather than kept.
    const unexpected = (await readdir(destination)).filter(
      (entry) => entry !== basename(stage) && !expected.includes(entry),
    );
    if (unexpected.length > 0)
      throw commandError(
        `Plugin scaffold destination changed while it was being created: ${unexpected.join(", ")}.`,
        "Rerun the command into an empty directory; Lando never replaces or removes an entry it did not create.",
      );
  } catch (cause) {
    const preserved = await rollbackPublication(created, directories);
    const failure = cause instanceof NotImplementedError ? cause.message : causeMessage(cause);
    throw commandError(
      `Unable to publish the plugin scaffold: ${failure}`,
      preserved.length === 0
        ? "Rerun the command; nothing was published."
        : `Lando left ${preserved.join(", ")} in place because it changed during the attempt. Review those paths, then rerun into an empty destination.`,
    );
  }
};
