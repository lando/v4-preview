/**
 * The single authority for "which executable may Lando 4 replace or remove".
 *
 * Ownership itself stays the four-condition predicate in `./record.ts`. This
 * module adds the one extra operation policy destructive commands need — the
 * target must carry a Lando executable name — and it resolves the target
 * from the install record instead of from the running process, so a foreign
 * executable can never be renamed, replaced, or deleted without matching proof.
 */
import { lstatSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import type { StateStoreError } from "@lando/sdk/errors";

import { Effect, Result, Schema } from "effect";

import { writeFileAtomicViaRename } from "../cache/atomic";
import {
  type ExecutableIdentity,
  type InstallRecord,
  type PendingInstallCandidate,
  decodeInstallRecord,
  installRecordOwnsDestination,
  matchesExecutableIdentity,
  matchesInstallCandidate,
  withInstallRecordLock,
} from "./record";

// Earlier persisted install records used lando4. Keep those copies manageable
// while every new install publishes the canonical lando command.
const POSIX_EXECUTABLE_NAMES = new Set(["lando", "lando4"]);
const WINDOWS_EXECUTABLE_NAMES = new Set(["lando.exe", "lando4.exe"]);

// Windows paths must split on both separators even when this runs on a POSIX
// host, so a win32 verdict does not depend on which machine evaluates it.
const executableName = (path: string, platform: string): string =>
  platform === "win32" ? (path.split(/[\\/]/u).pop() ?? path) : basename(path);

/** Windows compares case-insensitively; every other host requires the exact name. */
export const isLandoExecutableName = (path: string, platform: string): boolean =>
  platform === "win32"
    ? WINDOWS_EXECUTABLE_NAMES.has(executableName(path, platform).toLowerCase())
    : POSIX_EXECUTABLE_NAMES.has(executableName(path, platform));

const INSTALL_OWNERSHIP_REMEDIATION =
  "Lando 4 replaces and removes only the executable recorded in its own install record. Rerun the Lando 4 installer to repair the record, or update through the package manager that installed this copy. Lando never adopts an executable it did not install.";

export class InstallOwnershipError extends Schema.TaggedError<InstallOwnershipError>()(
  "InstallOwnershipError",
  {
    reason: Schema.Literals([
      "no-record",
      "record-unreadable",
      "record-invalid",
      "foreign-basename",
      "path-mismatch",
      "not-regular-file",
      "digest-mismatch",
      "size-mismatch",
      "destination-unreadable",
    ]),
    recordFile: Schema.String,
    destination: Schema.optionalKey(Schema.String),
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

const refuse = (
  reason: InstallOwnershipError["reason"],
  recordFile: string,
  detail: string,
  destination?: string,
): InstallOwnershipError =>
  new InstallOwnershipError({
    reason,
    recordFile,
    ...(destination === undefined ? {} : { destination }),
    message: detail,
    remediation: INSTALL_OWNERSHIP_REMEDIATION,
  });

export interface OwnedExecutable {
  readonly path: string;
  readonly record: InstallRecord;
  readonly sha256: string;
  readonly size: number;
}

export interface ResolveOwnedExecutableOptions {
  readonly recordFile: string;
  readonly platform: string;
  /** When supplied, the caller's intended target must be the recorded path. */
  readonly destination?: string;
}

const readRecord = (recordFile: string): Result.Result<InstallRecord, InstallOwnershipError> => {
  let json: string;
  try {
    const stat = lstatSync(recordFile, { throwIfNoEntry: false });
    if (stat === undefined)
      return Result.fail(refuse("no-record", recordFile, "Lando 4 has no install record."));
    if (!stat.isFile())
      return Result.fail(refuse("record-invalid", recordFile, "Install record must be a regular file."));
    json = readFileSync(recordFile, "utf8");
  } catch {
    return Result.fail(refuse("record-unreadable", recordFile, "Cannot read the install record."));
  }
  const decoded = Effect.runSync(Effect.result(decodeInstallRecord(json, recordFile)));
  return Result.isFailure(decoded)
    ? Result.fail(refuse("record-invalid", recordFile, decoded.failure.detail))
    : Result.succeed(decoded.success);
};

const hashFile = (path: string): Result.Result<ExecutableIdentity, "unreadable"> => {
  try {
    const bytes = readFileSync(path);
    return Result.succeed({ sha256: sha256Hex(bytes), size: bytes.byteLength });
  } catch {
    return Result.fail("unreadable");
  }
};

const inspect = (
  options: ResolveOwnedExecutableOptions,
): Result.Result<OwnedExecutable, InstallOwnershipError> => {
  const { recordFile, platform } = options;
  const record = readRecord(recordFile);
  if (Result.isFailure(record)) return Result.fail(record.failure);
  const destination = record.success.data.executable.path;
  if (options.destination !== undefined && resolve(options.destination) !== resolve(destination)) {
    return Result.fail(
      refuse(
        "path-mismatch",
        recordFile,
        `${options.destination} is not the executable recorded by Lando 4.`,
        options.destination,
      ),
    );
  }
  if (!isLandoExecutableName(destination, platform)) {
    return Result.fail(
      refuse(
        "foreign-basename",
        recordFile,
        `${destination} does not carry Lando 4's executable name.`,
        destination,
      ),
    );
  }
  const stat = lstatSync(destination, { throwIfNoEntry: false });
  if (stat === undefined)
    return Result.fail(
      refuse("destination-unreadable", recordFile, `${destination} no longer exists.`, destination),
    );
  const digest = stat.isFile() ? hashFile(destination) : Result.succeed({ sha256: "", size: stat.size });
  if (Result.isFailure(digest))
    return Result.fail(
      refuse("destination-unreadable", recordFile, `Cannot read ${destination}.`, destination),
    );
  const ownership = installRecordOwnsDestination(
    record.success,
    destination,
    {
      isFile: stat.isFile(),
      isSymbolicLink: stat.isSymbolicLink(),
      isDirectory: stat.isDirectory(),
      size: stat.size,
    },
    digest.success.sha256,
  );
  if (!ownership.owned) {
    return Result.fail(
      refuse(
        ownership.reason === "no-record" ? "record-invalid" : ownership.reason,
        recordFile,
        `${destination} does not match Lando 4's install record (${ownership.reason}).`,
        destination,
      ),
    );
  }
  return Result.succeed({
    path: destination,
    record: record.success,
    sha256: digest.success.sha256,
    size: stat.size,
  });
};

/**
 * Synchronous verdict for callers that cannot suspend (the uninstall planner is
 * a plain async function). `resolveOwnedExecutable` is the same rule as an Effect.
 */
export const inspectOwnedExecutable = inspect;

export const resolveOwnedExecutable = (
  options: ResolveOwnedExecutableOptions,
): Effect.Effect<OwnedExecutable, InstallOwnershipError> =>
  Effect.suspend(() => {
    const verdict = inspect(options);
    return Result.isFailure(verdict) ? Effect.fail(verdict.failure) : Effect.succeed(verdict.success);
  });

type InstallReplacement = {
  readonly recordFile: string;
  readonly destination: string;
  readonly candidate: PendingInstallCandidate;
};

const rewriteInstallRecord = (
  { recordFile, destination }: InstallReplacement,
  operation: string,
  next: (current: InstallRecord) => Result.Result<InstallRecord | undefined, InstallOwnershipError>,
): Effect.Effect<void, InstallOwnershipError> => {
  const write = Effect.suspend(() => {
    const current = readRecord(recordFile);
    if (Result.isFailure(current)) return Effect.fail(current.failure);
    if (resolve(current.success.data.executable.path) !== resolve(destination)) {
      return Effect.fail(
        refuse(
          "path-mismatch",
          recordFile,
          `${destination} is not the executable recorded by Lando 4.`,
          destination,
        ),
      );
    }
    const planned = next(current.success);
    if (Result.isFailure(planned)) return Effect.fail(planned.failure);
    const record = planned.success;
    if (record === undefined) return Effect.void;
    return Effect.tryPromise({
      try: () =>
        writeFileAtomicViaRename(recordFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 }),
      catch: () =>
        refuse(
          "record-unreadable",
          recordFile,
          "Cannot rewrite the install record for the installed executable.",
          destination,
        ),
    });
  });
  return withInstallRecordLock(recordFile, operation, write).pipe(
    mapFailures((cause: InstallOwnershipError | StateStoreError) =>
      cause instanceof InstallOwnershipError
        ? cause
        : refuse(
            "record-unreadable",
            recordFile,
            "Cannot lock the install record to rewrite it.",
            destination,
          ),
    ),
  );
};

const withoutPending = (record: InstallRecord, identity?: PendingInstallCandidate): InstallRecord => {
  const { pending: _pending, ...executable } = record.data.executable;
  return { ...record, data: { ...record.data, executable: { ...executable, ...identity } } };
};

export const recordPendingInstallCandidate = (
  recordFile: string,
  owned: OwnedExecutable,
  candidate: PendingInstallCandidate,
): Effect.Effect<InstallReplacement, InstallOwnershipError> => {
  const replacement = { recordFile, destination: owned.path, candidate };
  return rewriteInstallRecord(replacement, "record-pending-install-candidate", (current) => {
    const executable = current.data.executable;
    const pending = executable.pending;
    // If the previous candidate landed, keep its ownership proof before replacing it.
    const promoted = pending !== undefined && matchesExecutableIdentity(pending, owned) ? pending : undefined;
    if (promoted === undefined && !matchesExecutableIdentity(executable, owned)) {
      return Result.fail(
        refuse("digest-mismatch", recordFile, "The install record changed before replacement.", owned.path),
      );
    }
    return Result.succeed({
      ...current,
      data: { ...current.data, executable: { ...executable, ...promoted, pending: candidate } },
    });
  }).pipe(Effect.as(replacement));
};

export const clearPendingInstallCandidate = (
  replacement: InstallReplacement,
): Effect.Effect<void, InstallOwnershipError> =>
  rewriteInstallRecord(replacement, "clear-pending-install-candidate", (current) => {
    const executable = current.data.executable;
    if (!matchesInstallCandidate(executable.pending, replacement.candidate)) return Result.succeed(undefined);
    const onDisk = hashFile(executable.path);
    // Keep pending unless the current entry alone proves ownership after rollback.
    return Result.succeed(
      Result.isSuccess(onDisk) && matchesExecutableIdentity(executable, onDisk.success)
        ? withoutPending(current)
        : undefined,
    );
  });

export const refreshInstallRecord = (
  replacement: InstallReplacement,
  installed: ExecutableIdentity,
): Effect.Effect<void, InstallOwnershipError> =>
  rewriteInstallRecord(replacement, "refresh-install-record", (current) => {
    const { candidate, destination, recordFile } = replacement;
    if (
      !matchesInstallCandidate(current.data.executable.pending, candidate) ||
      !matchesExecutableIdentity(candidate, installed)
    ) {
      return Result.fail(
        refuse(
          "digest-mismatch",
          recordFile,
          `${destination} does not match the recorded update candidate.`,
          destination,
        ),
      );
    }
    return Result.succeed(withoutPending(current, candidate));
  });
