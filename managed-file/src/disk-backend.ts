import { readFile, stat, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { ManagedFileError, isErrnoCode } from "@lando/sdk/errors";
import { PortablePath } from "@lando/sdk/schema";
import { AtomicCommitAborted, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { realpathOrDeepestExisting } from "@lando/state-store/paths";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import type { ManagedFileOperation } from "./codecs.ts";
import { type ManagedFileBackend, failManaged, remediationForReason } from "./decisions.ts";
import { readUtf8Strict, resolveContainedLeaf } from "./fs-safety.ts";
import { ensureVerifiedBackup } from "./publish.ts";

export interface DiskBackendOptions {
  readonly defaultBase: () => string;
  readonly privateFileAccess: PrivateFileAccess;
  readonly atomicWrite?: typeof writeFileAtomicScoped;
  readonly beforeCommitCheck?: () => Promise<void> | void;
}

const mapIoError = (operation: ManagedFileOperation, path: string, cause: unknown): ManagedFileError =>
  cause instanceof ManagedFileError
    ? cause
    : new ManagedFileError({
        reason: "io",
        operation,
        path,
        cause,
        remediation: remediationForReason("io"),
      });

const readRawUtf8 = async (
  abs: string,
): Promise<
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "text"; readonly text: string }
> => {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(abs);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return { kind: "missing" };
    throw cause;
  }
  const text = readUtf8Strict(bytes);
  return text === null ? { kind: "invalid" } : { kind: "text", text };
};

/**
 * Ledger-free disk `ManagedFileBackend` built over shared `fs-safety` and
 * `@lando/state-store/atomic` primitives, caching canonical bases per instance.
 */
export const makeDiskBackend = Effect.fnUntraced(function* (
  options: DiskBackendOptions,
): Effect.fn.Return<ManagedFileBackend> {
  const baseCache = new Map<string, string>();
  const resolveCanonicalBase = async (raw: string): Promise<string> => {
    const abs = resolve(raw);
    const cached = baseCache.get(abs);
    if (cached !== undefined) return cached;
    const canonical = await realpathOrDeepestExisting(abs);
    baseCache.set(abs, canonical);
    return canonical;
  };

  return {
    resolveBase: (override, operation) =>
      Effect.tryPromise({
        try: () => resolveCanonicalBase(override ?? options.defaultBase()),
        catch: (cause) => mapIoError(operation, override ?? options.defaultBase(), cause),
      }),

    resolveTarget: (base, relPath, operation) =>
      Effect.tryPromise({
        try: () => resolveContainedLeaf(base, relPath),
        catch: (cause) => mapIoError(operation, relPath, cause),
      }).pipe(
        Effect.flatMap((resolved) =>
          resolved === null ? failManaged("path", operation, { path: relPath }) : Effect.succeed(resolved),
        ),
      ),

    readMaybe: (abs, operation) =>
      Effect.tryPromise({
        try: () =>
          readFile(abs, "utf8").catch((cause: unknown) => {
            if (isErrnoCode(cause, "ENOENT")) return null;
            throw cause;
          }),
        catch: (cause) => mapIoError(operation, abs, cause),
      }),

    readRawMaybe: (abs, operation) =>
      Effect.tryPromise({
        try: () => readRawUtf8(abs),
        catch: (cause) => mapIoError(operation, abs, cause),
      }).pipe(
        Effect.flatMap((result) => {
          switch (result.kind) {
            case "missing":
              return Effect.succeed(null);
            case "text":
              return Effect.succeed(result.text);
            case "invalid":
              return failManaged("decode", operation, {
                path: abs,
                remediation: `${abs} is not valid UTF-8 text; Lando only edits UTF-8 text files.`,
              });
            default: {
              const unreachable: never = result;
              return unreachable;
            }
          }
        }),
      ),

    modeOf: (abs, operation) =>
      Effect.tryPromise({
        try: async () => {
          try {
            return (await stat(abs)).mode & 0o777;
          } catch (cause) {
            if (isErrnoCode(cause, "ENOENT")) return undefined;
            throw cause;
          }
        },
        catch: (cause) => mapIoError(operation, abs, cause),
      }),

    writeAtomic: ({ abs, content, operation, mode, guard }) =>
      (options.atomicWrite ?? writeFileAtomicScoped)(abs, content, {
        ...(mode === undefined ? {} : { mode }),
        privateFileAccess: options.privateFileAccess.enforce,
        ...(guard === undefined
          ? {}
          : {
              createOnly: guard.createOnly === true,
              beforeCommit: async () => {
                await options.beforeCommitCheck?.();
                if (guard.createOnly) {
                  const parentRel = dirname(guard.relPath);
                  if (parentRel !== ".") {
                    const parent = await resolveContainedLeaf(guard.base, parentRel);
                    if (parent !== dirname(abs)) {
                      throw new ManagedFileError({
                        reason: "path",
                        operation,
                        path: guard.relPath,
                        remediation: remediationForReason("path"),
                      });
                    }
                  }
                  return;
                }
                const resolved = await resolveContainedLeaf(guard.base, guard.relPath);
                if (resolved !== abs) {
                  throw new ManagedFileError({
                    reason: "path",
                    operation,
                    path: guard.relPath,
                    remediation: remediationForReason("path"),
                  });
                }
                const read = await readRawUtf8(abs);
                if (read.kind === "invalid") {
                  throw new ManagedFileError({
                    reason: "decode",
                    operation,
                    path: abs,
                    remediation: `${abs} is not valid UTF-8 text; Lando only edits UTF-8 text files.`,
                  });
                }
                if ((read.kind === "text" ? read.text : null) !== guard.observed) {
                  throw new AtomicCommitAborted();
                }
              },
            }),
      }).pipe(
        Effect.as("committed" as const),
        Effect.catchIf(
          (cause) => cause instanceof AtomicCommitAborted,
          () => Effect.succeed("stale" as const),
        ),
        mapFailures((cause) => mapIoError(operation, abs, cause)),
      ),

    writeBackup: ({ base, relPath, content, operation }) =>
      Effect.tryPromise({
        try: async () => {
          const bytes = new TextEncoder().encode(content);
          const backupRel = await ensureVerifiedBackup({
            root: base,
            relativePath: relPath,
            beforeBytes: bytes,
            beforeDigest: sha256Hex(bytes),
            privateFileAccess: options.privateFileAccess,
          });
          return PortablePath.make(backupRel);
        },
        catch: (cause) => mapIoError(operation, relPath, cause),
      }),

    removeFile: ({ abs, operation, guard }) =>
      Effect.tryPromise({
        try: async () => {
          if (guard !== undefined) {
            await options.beforeCommitCheck?.();
            const resolved = await resolveContainedLeaf(guard.base, guard.relPath);
            if (resolved !== abs) {
              throw new ManagedFileError({
                reason: "path",
                operation,
                path: guard.relPath,
                remediation: remediationForReason("path"),
              });
            }
            const read = await readRawUtf8(abs);
            if (read.kind === "invalid") {
              throw new ManagedFileError({
                reason: "decode",
                operation,
                path: abs,
                remediation: `${abs} is not valid UTF-8 text; Lando only edits UTF-8 text files.`,
              });
            }
            if (read.kind === "missing" || read.text !== guard.observed) return "stale" as const;
          }
          await unlink(abs).catch((cause: unknown) => {
            if (!isErrnoCode(cause, "ENOENT")) throw cause;
          });
          return "removed" as const;
        },
        catch: (cause) => mapIoError(operation, abs, cause),
      }),
  } satisfies ManagedFileBackend;
});
