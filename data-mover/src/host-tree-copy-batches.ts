import { opendirSync } from "node:fs";
import { opendir, readdir } from "node:fs/promises";
import {
  type CopyPaths,
  copyPathError,
  locateCopyError,
  readSource,
  verifySourceDirectory,
} from "./host-tree-copy-paths.ts";
import type { ProjectionBudget } from "./host-tree-projection.ts";

const COPY_BATCH = 32;

type ProjectionBatch = { readonly budget: ProjectionBudget; readonly prefix: string };

type EntryObservation = { readonly names: readonly string[]; readonly signature: string };

export const observeSourceEntries = (
  paths: CopyPaths,
  options: { readonly signal: AbortSignal; readonly projection: ProjectionBatch | undefined },
) => {
  // Windows directory timestamps can stay unchanged when its children change.
  if (process.platform !== "win32") return undefined;
  const scan = (expected?: EntryObservation): EntryObservation =>
    readSource(paths, () => {
      const dir = opendirSync(paths.source, { bufferSize: COPY_BATCH });
      const names: string[] = [];
      const members: string[] = [];
      try {
        for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
          options.signal.throwIfAborted();
          if (expected !== undefined && names.length === expected.names.length) throw changed();
          if (options.projection !== undefined && expected === undefined) {
            const { prefix, budget } = options.projection;
            budget.entry(`${prefix}/${entry.name}`);
          }
          names.push(entry.name);
          members.push(
            JSON.stringify([entry.name, entry.isFile(), entry.isDirectory(), entry.isSymbolicLink()]),
          );
        }
      } finally {
        dir.closeSync();
      }
      return { names, signature: Bun.SHA256.hash(members.sort().join("\n"), "hex") };
    });
  const changed = () => copyPathError(paths, "The source directory changed during the copy.");
  const observation = scan();
  let firstWrite = true;
  const checkEntries = () => {
    if (scan(observation).signature !== observation.signature) throw changed();
  };
  return {
    names: observation.names,
    checkEntries,
    beforeWrite() {
      if (!firstWrite) return;
      checkEntries();
      firstWrite = false;
    },
  };
};

export const observeChildDirectory = (
  paths: CopyPaths,
  info: Parameters<typeof verifySourceDirectory>[1],
  options: Parameters<typeof observeSourceEntries>[1],
) => {
  if (process.platform !== "win32") return undefined;
  verifySourceDirectory(paths, info);
  return observeSourceEntries(paths, options);
};

export const listedBatches = async function* (paths: CopyPaths, observed?: readonly string[]) {
  const names =
    observed ??
    (await readdir(paths.source).catch((cause: unknown) => {
      throw locateCopyError(paths, cause, "read");
    }));
  for (let offset = 0; offset < names.length; offset += COPY_BATCH) {
    if (offset !== 0) {
      // A batch containing only excluded entries or directories has no asynchronous I/O.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    yield names.slice(offset, offset + COPY_BATCH);
  }
};

export const projectedBatches = async function* (
  paths: CopyPaths,
  options: ProjectionBatch,
  check: () => void,
) {
  try {
    const dir = await opendir(paths.source, { bufferSize: COPY_BATCH });
    let names: string[] = [];
    for await (const entry of dir) {
      check();
      options.budget.entry(`${options.prefix}/${entry.name}`);
      names.push(entry.name);
      if (names.length === COPY_BATCH) {
        yield names;
        names = [];
      }
    }
    if (names.length > 0) yield names;
  } catch (cause) {
    throw locateCopyError(paths, cause, "read");
  }
};
