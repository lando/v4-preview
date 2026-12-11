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
  type InstallRecord,
  decodeInstallRecord,
  installRecordOwnsDestination,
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
  const recordStat = lstatSync(recordFile, { throwIfNoEntry: false });
  if (recordStat === undefined)
    return Result.fail(refuse("no-record", recordFile, "Lando 4 has no install record."));
  if (!recordStat.isFile() || recordStat.isSymbolicLink() || recordStat.isDirectory())
    return Result.fail(refuse("record-invalid", recordFile, "Install record must be a regular file."));
  let json: string;
  try {
    json = readFileSync(recordFile, "utf8");
  } catch {
    return Result.fail(refuse("record-unreadable", recordFile, "Cannot read the install record."));
  }
  const decoded = Effect.runSync(Effect.result(decodeInstallRecord(json, recordFile)));
  return Result.isFailure(decoded)
    ? Result.fail(refuse("record-invalid", recordFile, decoded.failure.detail))
    : Result.succeed(decoded.success);
};

const hashFile = (path: string): Result.Result<string, "unreadable"> => {
  try {
    return Result.succeed(sha256Hex(readFileSync(path)));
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
  const digest = stat.isFile() && !stat.isSymbolicLink() ? hashFile(destination) : Result.succeed("");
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
    digest.success,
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
    sha256: digest.success,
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

export interface RefreshInstallRecordOptions {
  readonly recordFile: string;
  readonly record: InstallRecord;
  readonly sha256: string;
  readonly size: number;
  readonly releaseVersion: string;
}

/**
 * Re-point the record at the bytes now on disk. Without this an update leaves
 * the record describing the binary it just replaced, and the next update or
 * uninstall refuses to touch the copy Lando itself installed. The rewrite holds
 * the record's lock and keeps the shell profiles the record lists by then, so a
 * setup that recorded one since `options.record` was read keeps it.
 */
export const refreshInstallRecord = (
  options: RefreshInstallRecordOptions,
): Effect.Effect<void, InstallOwnershipError> => {
  const write = Effect.suspend(() => {
    const current = readRecord(options.recordFile);
    const data = options.record.data;
    const next: InstallRecord = {
      version: 1,
      data: {
        ...data,
        executable: {
          ...data.executable,
          sha256: options.sha256,
          size: options.size,
          releaseVersion: options.releaseVersion,
        },
        shellProfiles: Result.isSuccess(current) ? current.success.data.shellProfiles : data.shellProfiles,
      },
    };
    return Effect.tryPromise({
      try: () =>
        writeFileAtomicViaRename(options.recordFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }),
      catch: () =>
        refuse(
          "record-unreadable",
          options.recordFile,
          "Cannot rewrite the install record for the installed executable.",
          options.record.data.executable.path,
        ),
    });
  });
  return withInstallRecordLock(options.recordFile, "refresh-install-record", write).pipe(
    mapFailures((cause: InstallOwnershipError | StateStoreError) =>
      cause instanceof InstallOwnershipError
        ? cause
        : refuse(
            "record-unreadable",
            options.recordFile,
            "Cannot lock the install record to rewrite it.",
            options.record.data.executable.path,
          ),
    ),
  );
};
