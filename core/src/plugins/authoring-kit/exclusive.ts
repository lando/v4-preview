import type { BigIntStats } from "node:fs";
import { link, lstat, open, readFile, unlink } from "node:fs/promises";

/** A name Lando must create but may never replace. */
class ExclusivePublishError extends Error {
  override readonly name = "ExclusivePublishError";

  constructor(path: string) {
    super(`Refusing to replace ${path}: it appeared while Lando was writing it.`);
  }
}

/** File witnesses include metadata to detect an in-place edit; directory witnesses allow new children. */
interface EntryWitness {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size?: bigint;
  readonly mtimeNs?: bigint;
}

const fileWitness = (info: BigIntStats): EntryWitness => ({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  mtimeNs: info.mtimeNs,
});

/** Only a missing path is "unknown"; every other error is a failure to know the entry. */
export const witnessOf = async (
  path: string,
  kind: "dir" | "file" = "file",
): Promise<EntryWitness | undefined> => {
  const info = await lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (info === undefined) return undefined;
  return kind === "dir"
    ? info.isDirectory()
      ? { dev: info.dev, ino: info.ino }
      : undefined
    : fileWitness(info);
};

/** A witness still describes the same entry and, for files, unchanged observed metadata. */
export const witnessUnchanged = (expected: EntryWitness, actual: EntryWitness | undefined): boolean =>
  actual !== undefined &&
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
 * A failed copy removes only its own entry.
 */
export const publishExclusive = async (staged: string, target: string): Promise<void> => {
  const source = await witnessOf(staged);
  if (source === undefined) throw new Error(`Missing staged file ${staged}.`);
  try {
    await link(staged, target);
  } catch (cause) {
    const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
    if (code === "EEXIST") throw new ExclusivePublishError(target);
    if (!LINK_UNSUPPORTED.has(String(code))) throw cause;
    await copyExclusive(staged, target);
    return;
  }
  if (!witnessUnchanged(source, await witnessOf(target)))
    throw new Error(`The published file ${target} changed during publication.`);
};

const copyExclusive = async (staged: string, target: string): Promise<void> => {
  const source = await lstat(staged, { bigint: true });
  const handle = await open(target, "wx").catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "EEXIST")
      throw new ExclusivePublishError(target);
    throw cause;
  });
  let completed: EntryWitness;
  try {
    if (process.platform !== "win32") await handle.chmod(modeOf(source.mode));
    await handle.writeFile(await readFile(staged));
    // Record the completed contents, not the zero-length file at exclusive creation.
    // On failure the same open handle lets us identify the partially written file.
    completed = fileWitness(await handle.stat({ bigint: true }));
  } catch (cause) {
    const partial = await handle.stat({ bigint: true }).then(
      (info) => fileWitness(info),
      () => undefined,
    );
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
  await handle.close();
  if (!witnessUnchanged(completed, await witnessOf(target)))
    throw new Error(`The published file ${target} changed during publication.`);
};
