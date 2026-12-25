import { resolve } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import type { StateStoreError } from "@lando/sdk/errors";
import { FileSystem } from "@lando/sdk/services";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Schema, Stream } from "effect";
import { writeFileAtomicViaRename } from "../cache/atomic";

const Sha256 = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/)));
const ByteSize = Schema.Number.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isGreaterThanOrEqualTo(0)),
);

/**
 * The candidate a self-update is about to publish, recorded in the record
 * itself before the binary swap (#2090). Keeping it in the v1 record (rather
 * than a sidecar file) makes recording it, accepting it, and clearing it on
 * refresh one atomic rewrite under the record lock, and every record reader
 * sees it without a second file to keep consistent or clean up. The cost is
 * that a pre-#2090 binary rejects a record carrying `pending` as excess
 * property; that state is transient (only between recording the candidate
 * and the refresh that clears it, or after an interruption in that window),
 * and the only binary that can roll back into it is the one that recorded
 * it, which understands it. A manual downgrade to a pre-#2090 binary while
 * `pending` is present fails closed with the installer remediation instead
 * of adopting an unrecognized executable.
 */
const PendingInstallCandidate = Schema.Struct({
  sha256: Sha256,
  size: ByteSize,
  releaseVersion: Schema.String,
});
export type PendingInstallCandidate = typeof PendingInstallCandidate.Type;

export const InstallRecord = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    executable: Schema.Struct({
      path: Schema.String,
      sha256: Sha256,
      size: ByteSize,
      channel: Schema.String,
      platform: Schema.String,
      releaseVersion: Schema.optionalKey(Schema.String),
      pending: Schema.optionalKey(PendingInstallCandidate),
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
}: Pick<InstallRecordError, "reason" | "file" | "detail" | "cause">): InstallRecordError =>
  new InstallRecordError({
    reason,
    file,
    detail,
    cause,
    remediation:
      "Check the install record and executable permissions; rerun the Lando 4 installer to repair the record. Do not adopt an unrecognized executable.",
  });

export const decodeInstallRecord = Effect.fnUntraced(function* (
  json: string,
  file: string,
): Effect.fn.Return<InstallRecord, InstallRecordError> {
  const value: unknown = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(json).pipe(
    mapFailures(() =>
      recordError({ reason: "invalid-json", file, detail: "Install record is not valid JSON." }),
    ),
  );
  if (typeof value === "object" && value !== null && "version" in value && value.version !== 1) {
    return yield* recordError({
      reason: "unsupported-version",
      file,
      detail: "Only install record version 1 is supported.",
    });
  }
  return yield* Schema.decodeUnknownEffect(InstallRecord)(value, { onExcessProperty: "error" }).pipe(
    mapFailures(() =>
      recordError({ reason: "schema", file, detail: "Install record does not match the version 1 schema." }),
    ),
  );
});

export type InstallDestinationStat = {
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly isDirectory: boolean;
  readonly size: number;
};

export type InstallRecordOwnership =
  | { readonly owned: true }
  | {
      readonly owned: false;
      readonly reason:
        | "path-mismatch"
        | "not-regular-file"
        | "digest-mismatch"
        | "size-mismatch"
        | "no-record";
    };

// Four required arguments prevent callers from omitting the record, path, metadata, or content proof.
// The digest/size pair must match one candidate whole: the installed
// executable, or the pending candidate an interrupted self-update published
// before it could refresh the record (#2090). A digest from one candidate
// paired with the size of the other proves nothing.
export const installRecordOwnsDestination = (
  record: InstallRecord,
  destination: string,
  stat: InstallDestinationStat,
  digest: string,
): InstallRecordOwnership => {
  const executable = record.data.executable;
  if (resolve(executable.path) !== resolve(destination)) return { owned: false, reason: "path-mismatch" };
  if (!stat.isFile || stat.isSymbolicLink || stat.isDirectory)
    return { owned: false, reason: "not-regular-file" };
  const candidates = executable.pending === undefined ? [executable] : [executable, executable.pending];
  if (candidates.some((candidate) => candidate.sha256 === digest && candidate.size === stat.size)) {
    return { owned: true };
  }
  if (candidates.some((candidate) => candidate.sha256 === digest))
    return { owned: false, reason: "size-mismatch" };
  return { owned: false, reason: "digest-mismatch" };
};

export const readInstallRecord = Effect.fnUntraced(function* (
  file: string,
): Effect.fn.Return<Option.Option<InstallRecord>, InstallRecordError, FileSystem> {
  const fs = yield* FileSystem;
  const stat = yield* fs.lstat(file).pipe(
    Effect.map(Option.some),
    Effect.catchTag("FileNotFoundError", () => Effect.succeed(Option.none())),
    mapFailures((cause) =>
      recordError({ reason: "io", file, detail: "Cannot inspect install record.", cause }),
    ),
  );
  if (Option.isNone(stat)) return Option.none();
  if (!stat.value.isFile || stat.value.isSymbolicLink || stat.value.isDirectory) {
    return yield* recordError({
      reason: "not-regular-file",
      file,
      detail: "Install record must be a regular file, not a symlink or directory.",
    });
  }
  const json = yield* fs
    .readText(file)
    .pipe(
      mapFailures((cause) =>
        recordError({ reason: "io", file, detail: "Cannot read install record.", cause }),
      ),
    );
  return Option.some(yield* decodeInstallRecord(json, file));
});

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
      if (Option.isNone(record)) return false;
      const profiles = record.value.data.shellProfiles;
      if (
        profiles.some(({ path, blockSha256 }) => path === profile.path && blockSha256 === profile.blockSha256)
      ) {
        return true;
      }
      const next: InstallRecord = {
        ...record.value,
        data: {
          ...record.value.data,
          shellProfiles: [...profiles.filter(({ path }) => path !== profile.path), profile],
        },
      };
      yield* Effect.tryPromise({
        try: () => writeFileAtomicViaRename(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }),
        catch: (cause) =>
          recordError({ reason: "io", file, detail: "Cannot rewrite install record.", cause }),
      });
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
  const locked = (access: typeof PrivateFileAccessService.Service) =>
    withAdvisoryLockUsing(access, { resource: "Lando install record", wait: "operation" })(
      file,
      operation,
      body,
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

export const verifyInstallRecordOwnership = Effect.fnUntraced(function* (
  file: string,
  destination: string,
): Effect.fn.Return<InstallRecordOwnership, InstallRecordError, FileSystem> {
  const record = yield* readInstallRecord(file);
  if (Option.isNone(record)) return { owned: false, reason: "no-record" };
  if (resolve(record.value.data.executable.path) !== resolve(destination)) {
    return { owned: false, reason: "path-mismatch" };
  }
  const fs = yield* FileSystem;
  const stat = yield* fs.lstat(destination).pipe(
    mapFailures((cause) =>
      recordError({
        reason: "io",
        file: destination,
        detail: "Cannot inspect installed executable.",
        cause,
      }),
    ),
  );
  if (!stat.isFile || stat.isSymbolicLink || stat.isDirectory) {
    return { owned: false, reason: "not-regular-file" };
  }
  const hash = yield* fs.read(destination).pipe(
    Stream.runFold(
      () => new Bun.CryptoHasher("sha256"),
      (hasher, chunk) => hasher.update(chunk),
    ),
    mapFailures((cause) =>
      recordError({ reason: "io", file: destination, detail: "Cannot read installed executable.", cause }),
    ),
  );
  return installRecordOwnsDestination(
    record.value,
    destination,
    { ...stat, isSymbolicLink: stat.isSymbolicLink ?? false },
    hash.digest("hex"),
  );
});
