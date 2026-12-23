import { type BigIntStats, constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "@lando/landofile/load-expression-file";
import { isPathWithin } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { type TemplateConflictError, type TemplatePolicyError, isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import { conflict, policy } from "./files";

const MAX_EXISTING_FILE_BYTES = DEFAULT_LANDOFILE_LOAD_POLICY.maxFileBytes;

export interface ExistingProjectFile {
  readonly content: Uint8Array;
  readonly digest: string;
  readonly mode: number;
}

export type ExistingFileReader = (
  relativePath: string,
  options?: { readonly secret: boolean },
) => Effect.Effect<ExistingProjectFile | undefined, TemplatePolicyError | TemplateConflictError>;

export interface ObservedReadCondition {
  readonly path: string;
  readonly expectedBefore: { readonly present: true; readonly digest: string } | { readonly present: false };
}

export interface TrackedExistingFiles {
  readonly read: ExistingFileReader;
  readonly readConditions: (writtenPaths: ReadonlySet<string>) => readonly ObservedReadCondition[];
}

export const emptyExistingFileReader: ExistingFileReader = () => Effect.succeed(undefined);

export const createTrackedExistingFiles = (root: string): TrackedExistingFiles => {
  const base = createExistingFileReader(root);
  const observed = new Map<string, ObservedReadCondition["expectedBefore"]>();
  const read: ExistingFileReader = (relativePath, options) =>
    base(relativePath).pipe(
      Effect.tap((file) =>
        Effect.sync(() => {
          // Read conditions reach the recovery journal, which never holds a secret file's digest.
          if (options?.secret) {
            observed.delete(relativePath);
            return;
          }
          if (observed.has(relativePath)) return;
          if (file !== undefined) {
            observed.set(relativePath, { present: true, digest: file.digest });
          } else if (!relativePath.includes("/")) {
            observed.set(relativePath, { present: false });
          }
        }),
      ),
    );
  const readConditions = (writtenPaths: ReadonlySet<string>): readonly ObservedReadCondition[] =>
    [...observed.entries()]
      .filter(([path]) => !writtenPaths.has(path))
      .map(([path, expectedBefore]) => ({ path, expectedBefore }));
  return { read, readConditions };
};

const lstatOrMissing = async (path: string): Promise<BigIntStats | undefined> => {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
};

const safeRelativeSegments = (root: string, relativePath: string): readonly string[] | undefined => {
  if (relativePath === "" || relativePath.startsWith("/") || /[\\:\p{Cc}]/u.test(relativePath)) {
    return undefined;
  }
  const parts = relativePath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  const resolved = resolve(root, relativePath);
  if (!isPathWithin(root, resolved) || resolved === root) return undefined;
  return parts;
};

/**
 * Read an existing regular file under `root` by project-relative path.
 * Refuses path escapes, symlinks at any segment, non-regular files, and files above the byte limit.
 */
const createExistingFileReader = (root: string): ExistingFileReader =>
  Effect.fnUntraced(function* (relativePath: string) {
    const parts = safeRelativeSegments(root, relativePath);
    if (parts === undefined) return yield* Effect.fail(policy(relativePath));

    let current = root;
    let targetStat: BigIntStats | undefined;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const info = yield* Effect.tryPromise({
        try: () => lstatOrMissing(current),
        catch: () => policy(relativePath),
      });
      if (info === undefined) return undefined;
      if (info.isSymbolicLink()) return yield* Effect.fail(policy(relativePath));
      if (index < parts.length - 1) {
        if (!info.isDirectory()) return undefined;
      } else {
        targetStat = info;
      }
    }

    if (targetStat === undefined) return undefined;
    if (targetStat.isDirectory()) return yield* Effect.fail(conflict(relativePath));
    if (!targetStat.isFile()) return yield* Effect.fail(policy(relativePath));
    if (targetStat.size > BigInt(MAX_EXISTING_FILE_BYTES)) {
      return yield* Effect.fail(policy(relativePath));
    }

    const expected = targetStat;
    const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    const bytes = yield* Effect.tryPromise({
      try: async () => {
        const handle = await open(current, openFlags);
        try {
          const opened = await handle.stat({ bigint: true });
          if (
            !opened.isFile() ||
            opened.dev !== expected.dev ||
            opened.ino !== expected.ino ||
            opened.size > BigInt(MAX_EXISTING_FILE_BYTES)
          ) {
            throw new Error("File changed or is not a bounded regular file.");
          }
          const buffer = new Uint8Array(Number(opened.size));
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          const after = await handle.stat({ bigint: true });
          if (
            offset !== buffer.length ||
            after.dev !== opened.dev ||
            after.ino !== opened.ino ||
            after.size !== opened.size
          ) {
            throw new Error("File changed during read.");
          }
          return buffer;
        } finally {
          await handle.close();
        }
      },
      catch: () => policy(relativePath),
    });

    return {
      content: bytes,
      digest: sha256Hex(bytes),
      mode: Number(expected.mode & 0o777n),
    };
  });
