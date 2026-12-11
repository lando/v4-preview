import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isPathWithin } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { AtomicCommitAborted, writeFileAtomic, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { findRealpathAncestor } from "@lando/state-store/paths";
import { Effect, Exit, Schema } from "effect";

export type ExpectedBefore =
  | { readonly present: false }
  | { readonly present: true; readonly digest: string };

export class AtomicFileWriteError extends Schema.TaggedError<AtomicFileWriteError>()("AtomicFileWriteError", {
  phase: Schema.Literals(["prepare", "commit"]),
  reason: Schema.Literals(["path", "conflict", "io"]),
  path: Schema.String,
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

const failWrite = (
  phase: "prepare" | "commit",
  reason: "path" | "conflict" | "io",
  path: string,
  message: string,
  remediation: string,
  cause?: unknown,
) =>
  new AtomicFileWriteError({
    phase,
    reason,
    path,
    message,
    remediation,
    ...(cause === undefined ? {} : { cause }),
  });

const realpathIfExists = async (path: string): Promise<string | null> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return null;
    throw cause;
  }
};

const lstatIfExists = async (path: string) => {
  try {
    return await lstat(path);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return null;
    throw cause;
  }
};

const normalizeRelPath = (root: string, target: string): string =>
  relative(root, target).replaceAll("\\", "/");

const containTargetPath = async (
  canonicalRoot: string,
  relPath: string,
  phase: "prepare" | "commit",
): Promise<{ readonly abs: string; readonly rel: string }> => {
  if (relPath === "" || relPath === "." || isAbsolute(relPath)) {
    throw failWrite(
      phase,
      "path",
      relPath,
      `Target path ${relPath} must be relative to the app root.`,
      "Use a relative path inside the app root.",
    );
  }
  const abs = resolve(canonicalRoot, relPath);
  if (!isPathWithin(canonicalRoot, abs) || abs === canonicalRoot) {
    throw failWrite(
      phase,
      "path",
      relPath,
      `Target path ${relPath} escapes the app root.`,
      "Keep all written files inside the app root.",
    );
  }
  // Check every existing path component from canonicalRoot downward for symlinks.
  const segments = normalizeRelPath(canonicalRoot, abs).split("/");
  let current = canonicalRoot;
  for (const segment of segments) {
    current = resolve(current, segment);
    const stats = await lstatIfExists(current);
    if (stats === null) break;
    if (stats.isSymbolicLink()) {
      throw failWrite(
        phase,
        "path",
        relPath,
        `Target path ${relPath} traverses or names a symbolic link.`,
        "Replace symbolic links along the target path with regular directories or files.",
      );
    }
  }
  const found = await findRealpathAncestor(abs, realpathIfExists);
  const resolved = found === null ? abs : resolve(found.realAncestor, relative(found.ancestor, abs));
  if (!isPathWithin(canonicalRoot, resolved) || relative(abs, resolved) !== "") {
    throw failWrite(
      phase,
      "path",
      relPath,
      `Target path ${relPath} resolves outside the app root.`,
      "Keep all written files inside the app root.",
    );
  }
  return { abs, rel: normalizeRelPath(canonicalRoot, abs) };
};

const toBytes = (content: string | Uint8Array): Uint8Array =>
  typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);

const readSnapshot = async (
  abs: string,
  rel: string,
  phase: "prepare" | "commit",
): Promise<
  | { readonly present: false }
  | { readonly present: true; readonly bytes: Uint8Array; readonly digest: string; readonly mode: number }
> => {
  const stats = await lstatIfExists(abs);
  if (stats === null) return { present: false };
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw failWrite(
      phase,
      "path",
      rel,
      `Target ${rel} is not a regular file.`,
      "Remove the non-regular entry at this path before retrying.",
    );
  }
  const bytes = new Uint8Array(await readFile(abs));
  return {
    present: true,
    bytes,
    digest: sha256Hex(bytes),
    mode: stats.mode & 0o777,
  };
};

const assertExpectedBefore = (
  rel: string,
  actual: Awaited<ReturnType<typeof readSnapshot>>,
  expected: ExpectedBefore,
  phase: "prepare" | "commit",
): void => {
  if (expected.present !== actual.present) {
    throw failWrite(
      phase,
      "conflict",
      rel,
      `File ${rel} changed on disk before writing.`,
      "Re-run the command so it reads the current file contents.",
    );
  }
  if (expected.present && actual.present && expected.digest !== actual.digest) {
    throw failWrite(
      phase,
      "conflict",
      rel,
      `File ${rel} was modified before writing.`,
      "Re-run the command so it reads the current file contents.",
    );
  }
};

export interface ExclusiveCreateFile {
  readonly path: string;
  readonly content: string | Uint8Array;
  readonly mode?: number;
}

export interface ExclusiveCreateReceipt {
  readonly id: string;
  readonly written: readonly string[];
  readonly removed: readonly string[];
  readonly backups: readonly string[];
  readonly created: readonly { readonly path: string; readonly digest: string; readonly mode: number }[];
}

/**
 * Exclusively create a set of new files under `appRoot` using atomic
 * create-only writes. Rejects path escapes, symlinked parents, and existing
 * targets without clobbering another writer's bytes.
 */
export const createContainedFiles = Effect.fn("AtomicFileWrites.createContainedFiles")(function* (request: {
  readonly appRoot: string;
  readonly files: readonly ExclusiveCreateFile[];
  readonly absentPaths?: readonly string[];
}): Effect.fn.Return<ExclusiveCreateReceipt, AtomicFileWriteError> {
  const canonicalRoot = yield* Effect.tryPromise({
    try: () => realpath(request.appRoot),
    catch: (cause) =>
      failWrite(
        "prepare",
        "path",
        request.appRoot,
        `Cannot resolve app root ${request.appRoot}.`,
        "Ensure the destination directory exists and is accessible.",
        cause,
      ),
  });

  const planned = yield* Effect.tryPromise({
    try: async () => {
      const absentTargets: { readonly rel: string; readonly abs: string }[] = [];
      for (const absent of request.absentPaths ?? []) {
        const target = await containTargetPath(canonicalRoot, absent, "prepare");
        const existing = await lstatIfExists(target.abs);
        if (existing !== null) {
          throw failWrite(
            "prepare",
            "conflict",
            absent,
            `File ${absent} already exists.`,
            "Remove the conflicting file or choose another destination.",
          );
        }
        absentTargets.push(target);
      }
      const seen = new Set<string>();
      const items: {
        readonly rel: string;
        readonly abs: string;
        readonly bytes: Uint8Array;
        readonly digest: string;
        readonly mode: number;
      }[] = [];
      for (const file of request.files) {
        const target = await containTargetPath(canonicalRoot, file.path, "prepare");
        if (seen.has(target.abs)) {
          throw failWrite(
            "prepare",
            "path",
            file.path,
            `Duplicate target path ${file.path}.`,
            "Each generated output must map to a unique destination path.",
          );
        }
        seen.add(target.abs);
        const existing = await lstatIfExists(target.abs);
        if (existing !== null) {
          throw failWrite(
            "prepare",
            "conflict",
            target.rel,
            `Target ${target.rel} already exists.`,
            "Remove the existing file or choose another destination.",
          );
        }
        const bytes = toBytes(file.content);
        items.push({
          rel: target.rel,
          abs: target.abs,
          bytes,
          digest: sha256Hex(bytes),
          mode: file.mode ?? 0o644,
        });
      }
      const all = [...seen];
      if (all.some((path) => all.some((other) => other !== path && other.startsWith(`${path}${sep}`)))) {
        throw failWrite(
          "prepare",
          "path",
          "",
          "Output paths overlap as file and parent directory.",
          "Ensure no output path is a parent directory of another output.",
        );
      }
      return { items, absentTargets };
    },
    catch: (cause) =>
      cause instanceof AtomicFileWriteError
        ? cause
        : failWrite(
            "prepare",
            "io",
            request.appRoot,
            "Failed to validate initialization outputs.",
            "Check destination permissions and retry.",
            cause,
          ),
  });

  const attemptedCreated: (typeof planned.items)[number][] = [];
  const rollbackCreated = async () => {
    for (const item of [...attemptedCreated].reverse()) {
      try {
        const current = await readSnapshot(item.abs, item.rel, "commit");
        if (current.present && current.digest === item.digest) {
          await unlink(item.abs);
        }
      } catch {
        // Best-effort rollback; original commit failure stays primary.
      }
    }
  };

  yield* Effect.gen(function* () {
    for (const item of planned.items) {
      yield* Effect.tryPromise({
        try: async () => {
          await containTargetPath(canonicalRoot, item.rel, "commit");
          await mkdir(dirname(item.abs), { recursive: true });
          await containTargetPath(canonicalRoot, item.rel, "commit");
        },
        catch: (cause) =>
          cause instanceof AtomicFileWriteError
            ? cause
            : failWrite(
                "commit",
                "io",
                item.rel,
                `Failed to prepare parent directory for ${item.rel}.`,
                "Check destination permissions and retry.",
                cause,
              ),
      });
      attemptedCreated.push(item);
      yield* writeFileAtomicScoped(item.abs, item.bytes, {
        mode: item.mode,
        createOnly: true,
        beforeCommit: async () => {
          await containTargetPath(canonicalRoot, item.rel, "commit");
          for (const absent of planned.absentTargets) {
            await containTargetPath(canonicalRoot, absent.rel, "commit");
            if ((await lstatIfExists(absent.abs)) !== null) {
              throw failWrite(
                "commit",
                "conflict",
                absent.rel,
                `File ${absent.rel} appeared before publication completed.`,
                "Remove the conflicting file or choose another destination.",
              );
            }
          }
        },
      }).pipe(
        Effect.catch((cause) => {
          if (cause instanceof AtomicFileWriteError) {
            attemptedCreated.pop();
            return Effect.fail(cause);
          }
          if (cause instanceof AtomicCommitAborted) {
            attemptedCreated.pop();
            return Effect.fail(
              failWrite(
                "commit",
                "conflict",
                item.rel,
                `Target ${item.rel} appeared before publication completed.`,
                "Inspect the existing file and retry in a clean directory.",
                cause,
              ),
            );
          }
          return Effect.fail(
            failWrite(
              "commit",
              "io",
              item.rel,
              `Failed to write ${item.rel}.`,
              "Check destination permissions and free disk space, then retry.",
              cause,
            ),
          );
        }),
      );
    }
  }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Effect.promise(rollbackCreated) : Effect.void)));

  const created = [...planned.items]
    .map(({ rel, digest, mode }) => ({ path: rel, digest, mode }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  return {
    id: randomUUID(),
    written: created.map(({ path }) => path),
    removed: [],
    backups: [],
    created,
  };
});

export interface CheckedFileWrite {
  readonly path: string;
  readonly content: string | Uint8Array;
  readonly mode?: number;
  readonly expectedBefore?: ExpectedBefore;
}

export interface CheckedFileRemoval {
  readonly path: string;
  readonly expectedBefore?: ExpectedBefore;
}

export interface CheckedFileWritesResult {
  readonly written: readonly string[];
  readonly backups: readonly string[];
  readonly removed: readonly string[];
}

/**
 * Verify `expectedBefore` digests on all conditions and targets, write immutable
 * `<file>.bak.<sha256>` backups before overwriting or removing existing files,
 * then publish each write atomically via `writeFileAtomic`.
 */
export const applyCheckedFileWrites = Effect.fn("AtomicFileWrites.applyCheckedFileWrites")(
  function* (request: {
    readonly appRoot: string;
    readonly readConditions?: readonly { readonly path: string; readonly expectedBefore: ExpectedBefore }[];
    readonly writes?: readonly CheckedFileWrite[];
    readonly removals?: readonly CheckedFileRemoval[];
  }): Effect.fn.Return<CheckedFileWritesResult, AtomicFileWriteError> {
    const canonicalRoot = yield* Effect.tryPromise({
      try: () => realpath(request.appRoot),
      catch: (cause) =>
        failWrite(
          "prepare",
          "path",
          request.appRoot,
          `Cannot resolve app root ${request.appRoot}.`,
          "Ensure the app directory exists and is accessible.",
          cause,
        ),
    });

    const plan = yield* Effect.tryPromise({
      try: async () => {
        const readConditions: {
          readonly rel: string;
          readonly abs: string;
          readonly expectedBefore: ExpectedBefore;
        }[] = [];
        for (const condition of request.readConditions ?? []) {
          const target = await containTargetPath(canonicalRoot, condition.path, "prepare");
          const snapshot = await readSnapshot(target.abs, target.rel, "prepare");
          assertExpectedBefore(target.rel, snapshot, condition.expectedBefore, "prepare");
          readConditions.push({ rel: target.rel, abs: target.abs, expectedBefore: condition.expectedBefore });
        }

        const targets = new Set<string>();
        const plannedWrites: {
          readonly rel: string;
          readonly abs: string;
          readonly bytes: Uint8Array;
          readonly afterDigest: string;
          readonly mode: number;
          readonly before: Awaited<ReturnType<typeof readSnapshot>>;
          readonly backup?: { readonly rel: string; readonly abs: string; readonly bytes: Uint8Array };
        }[] = [];

        for (const op of request.writes ?? []) {
          const target = await containTargetPath(canonicalRoot, op.path, "prepare");
          if (targets.has(target.abs)) {
            throw failWrite(
              "prepare",
              "path",
              op.path,
              `Duplicate target path ${op.path}.`,
              "Each target file may appear at most once.",
            );
          }
          targets.add(target.abs);
          const before = await readSnapshot(target.abs, target.rel, "prepare");
          if (op.expectedBefore !== undefined) {
            assertExpectedBefore(target.rel, before, op.expectedBefore, "prepare");
          }
          const bytes = toBytes(op.content);
          const afterDigest = sha256Hex(bytes);
          if (before.present && before.digest === afterDigest) continue;
          const backup = before.present
            ? {
                rel: `${target.rel}.bak.${before.digest}`,
                abs: resolve(canonicalRoot, `${target.rel}.bak.${before.digest}`),
                bytes: before.bytes,
              }
            : undefined;
          plannedWrites.push({
            rel: target.rel,
            abs: target.abs,
            bytes,
            afterDigest,
            mode: op.mode ?? (before.present ? before.mode : 0o644),
            before,
            ...(backup === undefined ? {} : { backup }),
          });
        }

        const plannedRemovals: {
          readonly rel: string;
          readonly abs: string;
          readonly before: Extract<Awaited<ReturnType<typeof readSnapshot>>, { readonly present: true }>;
          readonly backup: { readonly rel: string; readonly abs: string; readonly bytes: Uint8Array };
        }[] = [];

        for (const op of request.removals ?? []) {
          const target = await containTargetPath(canonicalRoot, op.path, "prepare");
          if (targets.has(target.abs)) {
            throw failWrite(
              "prepare",
              "path",
              op.path,
              `Duplicate target path ${op.path}.`,
              "Each target file may appear at most once.",
            );
          }
          targets.add(target.abs);
          const before = await readSnapshot(target.abs, target.rel, "prepare");
          if (op.expectedBefore !== undefined) {
            assertExpectedBefore(target.rel, before, op.expectedBefore, "prepare");
          }
          if (!before.present) continue;
          plannedRemovals.push({
            rel: target.rel,
            abs: target.abs,
            before,
            backup: {
              rel: `${target.rel}.bak.${before.digest}`,
              abs: resolve(canonicalRoot, `${target.rel}.bak.${before.digest}`),
              bytes: before.bytes,
            },
          });
        }

        return { readConditions, plannedWrites, plannedRemovals };
      },
      catch: (cause) =>
        cause instanceof AtomicFileWriteError
          ? cause
          : failWrite(
              "prepare",
              "io",
              request.appRoot,
              "Failed to inspect target files before writing.",
              "Check file permissions and retry.",
              cause,
            ),
    });

    const backups: string[] = [];
    const written: string[] = [];
    const removed: string[] = [];
    const committedWrites: (typeof plan.plannedWrites)[number][] = [];
    const committedRemovals: (typeof plan.plannedRemovals)[number][] = [];

    const writeBackup = async (backup: {
      readonly rel: string;
      readonly abs: string;
      readonly bytes: Uint8Array;
    }) => {
      await containTargetPath(canonicalRoot, backup.rel, "commit");
      await writeFileAtomic(backup.abs, backup.bytes, { mode: 0o600 });
      backups.push(backup.rel);
    };

    const committedPaths = new Map<string, ExpectedBefore>();

    const verifyCommitState = async (
      targetRel: string,
      targetAbs: string,
      targetBefore: Awaited<ReturnType<typeof readSnapshot>>,
    ) => {
      await containTargetPath(canonicalRoot, targetRel, "commit");
      for (const condition of plan.readConditions) {
        await containTargetPath(canonicalRoot, condition.rel, "commit");
        const snapshot = await readSnapshot(condition.abs, condition.rel, "commit");
        const expected = committedPaths.get(condition.abs) ?? condition.expectedBefore;
        assertExpectedBefore(condition.rel, snapshot, expected, "commit");
      }
      const current = await readSnapshot(targetAbs, targetRel, "commit");
      assertExpectedBefore(
        targetRel,
        current,
        targetBefore.present ? { present: true, digest: targetBefore.digest } : { present: false },
        "commit",
      );
    };

    const rollbackCommitted = async () => {
      for (const op of [...committedRemovals].reverse()) {
        try {
          const current = await readSnapshot(op.abs, op.rel, "commit");
          if (!current.present) {
            await writeFileAtomic(op.abs, op.before.bytes, { mode: op.before.mode });
          }
        } catch {
          // Best-effort rollback; original commit failure stays primary.
        }
      }
      for (const op of [...committedWrites].reverse()) {
        try {
          const current = await readSnapshot(op.abs, op.rel, "commit");
          if (!current.present || current.digest !== op.afterDigest) continue;
          if (op.before.present) {
            await writeFileAtomic(op.abs, op.before.bytes, { mode: op.before.mode });
          } else {
            await unlink(op.abs);
          }
        } catch {
          // Best-effort rollback; original commit failure stays primary.
        }
      }
    };

    // Write every backup before mutating any target so recovery copies always exist on disk.
    for (const op of plan.plannedWrites) {
      const { backup } = op;
      if (backup === undefined) continue;
      yield* Effect.tryPromise({
        try: () => writeBackup(backup),
        catch: (cause) =>
          cause instanceof AtomicFileWriteError
            ? cause
            : failWrite(
                "commit",
                "io",
                backup.rel,
                `Failed to write backup ${backup.rel}.`,
                "Check permissions and free disk space, then retry.",
                cause,
              ),
      });
    }
    for (const op of plan.plannedRemovals) {
      yield* Effect.tryPromise({
        try: () => writeBackup(op.backup),
        catch: (cause) =>
          cause instanceof AtomicFileWriteError
            ? cause
            : failWrite(
                "commit",
                "io",
                op.backup.rel,
                `Failed to write backup ${op.backup.rel}.`,
                "Check permissions and free disk space, then retry.",
                cause,
              ),
      });
    }

    yield* Effect.gen(function* () {
      for (const op of plan.plannedWrites) {
        committedWrites.push(op);
        yield* writeFileAtomicScoped(op.abs, op.bytes, {
          mode: op.mode,
          createOnly: !op.before.present,
          beforeCommit: () => verifyCommitState(op.rel, op.abs, op.before),
        }).pipe(
          Effect.catch((cause) => {
            if (cause instanceof AtomicFileWriteError) {
              committedWrites.pop();
              return Effect.fail(cause);
            }
            if (cause instanceof AtomicCommitAborted) {
              committedWrites.pop();
              return Effect.fail(
                failWrite(
                  "commit",
                  "conflict",
                  op.rel,
                  `Target ${op.rel} appeared before commit completed.`,
                  "Re-run the command against the current file on disk.",
                  cause,
                ),
              );
            }
            return Effect.fail(
              failWrite(
                "commit",
                "io",
                op.rel,
                `Failed to write ${op.rel}.`,
                "Check permissions and free disk space, then retry.",
                cause,
              ),
            );
          }),
        );
        committedPaths.set(op.abs, { present: true, digest: op.afterDigest });
        written.push(op.rel);
      }

      for (const op of plan.plannedRemovals) {
        yield* Effect.uninterruptible(
          Effect.tryPromise({
            try: async () => {
              await verifyCommitState(op.rel, op.abs, op.before);
              committedRemovals.push(op);
              try {
                await unlink(op.abs);
              } catch (cause) {
                if (!isErrnoCode(cause, "ENOENT")) throw cause;
              }
              committedPaths.set(op.abs, { present: false });
              removed.push(op.rel);
            },
            catch: (cause) =>
              cause instanceof AtomicFileWriteError
                ? cause
                : failWrite(
                    "commit",
                    "io",
                    op.rel,
                    `Failed to remove ${op.rel}.`,
                    "Check permissions and retry.",
                    cause,
                  ),
          }),
        );
      }
    }).pipe(
      Effect.onExit((exit) => (Exit.isFailure(exit) ? Effect.promise(rollbackCommitted) : Effect.void)),
    );

    return {
      written: written.sort(),
      backups,
      removed: removed.sort(),
    };
  },
);
