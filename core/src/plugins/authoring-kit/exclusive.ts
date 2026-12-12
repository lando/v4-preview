import type { BigIntStats } from "node:fs";
import { link, lstat, open, readFile, unlink } from "node:fs/promises";

/** A name Lando must create but may never replace. */
export class ExclusivePublishError extends Error {
  override readonly name = "ExclusivePublishError";

  constructor(readonly path: string) {
    super(`Refusing to replace ${path}: it appeared while Lando was writing it.`);
  }
}

/**
 * What Lando created, and the witness that tells it apart from something that replaced or
 * edited it. Files carry size and modification time as well, so an in-place edit is visible.
 */
export interface CreatedWitness {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size?: bigint;
  readonly mtimeNs?: bigint;
}

export interface ExclusiveCreation {
  readonly path: string;
  readonly witness: CreatedWitness;
}

const fileWitness = (path: string, info: BigIntStats): CreatedWitness => ({
  path,
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  mtimeNs: info.mtimeNs,
});

/** Only a missing path is "unknown"; every other error is a failure to know the entry. */
export const witnessOf = async (
  path: string,
  kind: "dir" | "file" = "file",
): Promise<CreatedWitness | undefined> => {
  const info = await lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (info === undefined) return undefined;
  return kind === "dir"
    ? info.isDirectory()
      ? { path, dev: info.dev, ino: info.ino }
      : undefined
    : fileWitness(path, info);
};

/** A witness still describes the same entry and, for files, unchanged observed metadata. */
export const witnessUnchanged = (expected: CreatedWitness, actual: CreatedWitness): boolean =>
  expected.dev === actual.dev &&
  expected.ino === actual.ino &&
  expected.size === actual.size &&
  expected.mtimeNs === actual.mtimeNs;

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOSYS", "ENOTSUP", "EXDEV"]);

const modeOf = (mode: bigint): number => Number(mode & 0o777n);

/**
 * Create `target` from a fully staged file without replacing an existing name: a hard link
 * creates it atomically (and keeps the source mode) and fails when it exists; a filesystem
 * without hard links falls back to an exclusively opened copy that carries the source mode.
 * The entry is reported as soon as it exists, and a failed copy removes only that entry.
 */
export const publishExclusive = async (
  staged: string,
  target: string,
  created: (entry: ExclusiveCreation) => void = () => {},
): Promise<void> => {
  const source = await witnessOf(staged);
  if (source === undefined) throw new Error(`Missing staged file ${staged}.`);
  try {
    await link(staged, target);
  } catch (cause) {
    const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
    if (code === "EEXIST") throw new ExclusivePublishError(target);
    if (!LINK_UNSUPPORTED.has(String(code))) throw cause;
    await copyExclusive(staged, target, created);
    return;
  }
  const witness = { ...source, path: target };
  created({ path: target, witness });
  const current = await witnessOf(target);
  if (current === undefined || !witnessUnchanged(witness, current))
    throw new Error(`The published file ${target} changed during publication.`);
};

export const copyExclusive = async (
  staged: string,
  target: string,
  created: (entry: ExclusiveCreation) => void,
): Promise<void> => {
  const source = await lstat(staged, { bigint: true });
  const handle = await open(target, "wx").catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "EEXIST")
      throw new ExclusivePublishError(target);
    throw cause;
  });
  let completed: CreatedWitness;
  try {
    if (process.platform !== "win32") await handle.chmod(modeOf(source.mode));
    await handle.writeFile(await readFile(staged));
    // Record the completed contents, not the zero-length file at exclusive creation.
    // On failure the same open handle lets us identify the partially written file.
    completed = fileWitness(target, await handle.stat({ bigint: true }));
  } catch (cause) {
    const partial = await handle.stat({ bigint: true }).then(
      (info) => fileWitness(target, info),
      () => undefined,
    );
    if (partial !== undefined) created({ path: target, witness: partial });
    await handle.close();
    const current = await witnessOf(target);
    if (current !== undefined) {
      if (partial === undefined || !witnessUnchanged(partial, current))
        throw new AggregateError(
          [cause],
          `Incomplete publication at ${target} was preserved because the file changed.`,
        );
      try {
        await unlink(target);
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], `Unable to remove incomplete publication at ${target}.`);
      }
    }
    throw cause;
  }
  created({ path: target, witness: completed });
  await handle.close();
  const current = await witnessOf(target);
  if (current === undefined || !witnessUnchanged(completed, current))
    throw new Error(`The published file ${target} changed during publication.`);
};
