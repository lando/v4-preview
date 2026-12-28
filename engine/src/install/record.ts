import { lstatSync, readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { FileSystem } from "@lando/sdk/services";
import { syncDirectory } from "@lando/state-store/atomic";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Schema } from "effect";
import { writeFileAtomicViaRename } from "../cache/atomic";

const Sha256 = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/)));
const Build = Schema.Struct({
  sha256: Sha256,
  size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  version: Schema.NonEmptyString,
});
export type InstallBuild = typeof Build.Type;

export const InstallRecord = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    executable: Schema.Struct({
      path: Schema.String.check(Schema.makeFilter((path) => isAbsolute(path) && !path.includes("\0"))),
      builds: Schema.NonEmptyArray(Build).check(
        Schema.isMaxLength(3),
        Schema.makeFilter((builds) => new Set(builds.map(({ sha256 }) => sha256)).size === builds.length),
      ),
    }),
    shellProfiles: Schema.Array(Schema.Struct({ path: Schema.String, blockSha256: Sha256 })),
  }),
});
export type InstallRecord = typeof InstallRecord.Type;

export class InstallRecordError extends Schema.TaggedError<InstallRecordError>()("InstallRecordError", {
  reason: Schema.Literals(["invalid-json", "schema", "unsupported-version", "not-regular-file", "io"]),
  file: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Unknown),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

const recordError = ({
  reason,
  file,
  detail,
  cause,
  executable,
}: Pick<InstallRecordError, "reason" | "file" | "detail" | "cause"> & {
  readonly executable?: string | undefined;
}): InstallRecordError => {
  const binary =
    executable === undefined ? "the existing Lando executable" : `the Lando executable at ${executable}`;
  const remediation = (() => {
    switch (reason) {
      case "io":
        return `Check permissions for the install record at ${file} and its parent directory, then retry.`;
      case "unsupported-version":
        return `Use a Lando release that supports the install record at ${file} before changing ${binary}.`;
      case "invalid-json":
      case "schema":
      case "not-regular-file":
        return `Close other Lando commands. Restore a trusted backup of the install record at ${file} that matches ${binary}, or move the unreadable record aside and run a verified release binary with \`meta:install --dir <empty-directory>\`. Leave any existing executable untouched.`;
    }
  })();
  return new InstallRecordError({ reason, file, detail, cause, remediation });
};

export const decodeInstallRecord = Effect.fnUntraced(function* (
  json: string,
  file: string,
  executable?: string,
): Effect.fn.Return<InstallRecord, InstallRecordError> {
  const value: unknown = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(json).pipe(
    mapFailures(() =>
      recordError({ reason: "invalid-json", file, executable, detail: "Install record is not valid JSON." }),
    ),
  );
  if (typeof value === "object" && value !== null && "version" in value && value.version !== 1) {
    return yield* recordError({
      reason: "unsupported-version",
      file,
      executable,
      detail: "Only install record version 1 is supported.",
    });
  }
  return yield* Schema.decodeUnknownEffect(InstallRecord)(value, { onExcessProperty: "error" }).pipe(
    mapFailures(() =>
      recordError({
        reason: "schema",
        file,
        executable,
        detail: "Install record does not match the version 1 schema.",
      }),
    ),
  );
});

export const readInstallRecord = (file: string, executable?: string) =>
  Effect.try({
    try: () => {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat === undefined) return undefined;
      if (!stat.isFile()) {
        throw recordError({
          reason: "not-regular-file",
          file,
          executable,
          detail: "Install record must be a regular file.",
        });
      }
      return readFileSync(file, "utf8");
    },
    catch: (cause) =>
      cause instanceof InstallRecordError
        ? cause
        : recordError({ reason: "io", file, detail: "Cannot read install record.", cause }),
  }).pipe(
    Effect.catch((cause) =>
      isErrnoCode(cause.cause, "ENOENT") ? Effect.succeed(undefined) : Effect.fail(cause),
    ),
    Effect.flatMap((json) =>
      json === undefined ? Effect.succeed(undefined) : decodeInstallRecord(json, file, executable),
    ),
  );

export const writeInstallRecord = (file: string, record: InstallRecord) =>
  Effect.tryPromise({
    try: () => writeFileAtomicViaRename(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 }),
    catch: (cause) => recordError({ reason: "io", file, detail: "Cannot rewrite install record.", cause }),
  }).pipe(Effect.uninterruptible);

export const restoreInstallRecord = (file: string, record: InstallRecord | undefined) =>
  record === undefined
    ? Effect.tryPromise({
        try: async () => {
          try {
            await unlink(file);
          } catch (cause) {
            if (isErrnoCode(cause, "ENOENT")) return;
            throw cause;
          }
          await syncDirectory(dirname(file));
        },
        catch: (cause) => recordError({ reason: "io", file, detail: "Cannot remove install record.", cause }),
      })
    : writeInstallRecord(file, record);

/**
 * Lists `profile` in the record's `shellProfiles`, replacing an older entry for the same path, so
 * uninstall still finds the block after the user's shell or `LANDO_SHELL_PROFILE` changes. A
 * missing record stays missing: it proves which executable Lando installed, so only the
 * installer creates one. Returns whether a record lists the profile.
 */
export const recordInstallShellProfile = (
  file: string,
  profile: InstallRecord["data"]["shellProfiles"][number],
): Effect.Effect<boolean, InstallRecordError, FileSystem> =>
  FileSystem.pipe(
    Effect.flatMap((fs) => fs.exists(file)),
    mapFailures((cause) =>
      recordError({ reason: "io", file, detail: "Cannot inspect install record.", cause }),
    ),
    Effect.flatMap((exists) => (exists ? lockedRecordShellProfile(file, profile) : Effect.succeed(false))),
  );

// Checked before locking too: taking the lock would create the install directory for no record.
const lockedRecordShellProfile = (file: string, profile: InstallRecord["data"]["shellProfiles"][number]) =>
  withInstallRecordLock(
    file,
    "record-shell-profile",
    Effect.gen(function* () {
      const record = yield* readInstallRecord(file);
      if (record === undefined) return false;
      const profiles = record.data.shellProfiles;
      if (
        profiles.some(({ path, blockSha256 }) => path === profile.path && blockSha256 === profile.blockSha256)
      ) {
        return true;
      }
      const next: InstallRecord = {
        ...record,
        data: {
          ...record.data,
          shellProfiles: [...profiles.filter(({ path }) => path !== profile.path), profile],
        },
      };
      yield* writeInstallRecord(file, next);
      return true;
    }),
  ).pipe(
    mapFailures((cause: InstallRecordError | StateStoreError) =>
      cause instanceof InstallRecordError
        ? cause
        : recordError({ reason: "io", file, detail: "Cannot lock install record.", cause }),
    ),
  );

/**
 * Runs `body`, which reads the install record and rewrites it, under the record's advisory lock,
 * so a concurrent setup or update cannot overwrite the change with the record it read earlier.
 */
export const withInstallRecordLock = <A, E, R>(
  file: string,
  operation: string,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | StateStoreError, R> => {
  const dataRoot = dirname(dirname(file));
  const syncNewRecordDirectory = Effect.tryPromise({
    try: async () => {
      // Lock acquisition can create the directory. Sync its parent before any first record
      // write, including when an interrupted attempt left the directory behind.
      if (process.platform !== "win32" && lstatSync(file, { throwIfNoEntry: false }) === undefined) {
        await syncDirectory(dataRoot);
      }
    },
    catch: (cause) =>
      new StateStoreError({
        reason: "io",
        operation,
        path: dataRoot,
        message: `Cannot make the install record directory durable at ${dirname(file)}.`,
        remediation: `Check access to ${dataRoot} and retry on a local filesystem.`,
        cause,
      }),
  });
  const locked = (access: typeof PrivateFileAccessService.Service) =>
    withAdvisoryLockUsing(access, { resource: "Lando install record", wait: "operation" })(
      file,
      operation,
      syncNewRecordDirectory.pipe(Effect.andThen(body)),
    );
  return Effect.serviceOption(PrivateFileAccessService).pipe(
    Effect.flatMap((access) =>
      Option.isSome(access)
        ? locked(access.value)
        : Effect.scoped(PrivateFileAccessService.pipe(Effect.flatMap(locked))).pipe(
            Effect.provide(PrivateFileAccessService.layer),
          ),
    ),
  );
};
