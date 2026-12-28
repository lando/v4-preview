import { type Stats, closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { isLandoExecutableName } from "@lando/paths/executable";
import { Effect, Result, Schema } from "effect";
import { type InstallBuild, type InstallRecord, readInstallRecord } from "./record";
import { isReparsePoint } from "./windows-file";

export class InstallOwnershipError extends Schema.TaggedError<InstallOwnershipError>()(
  "InstallOwnershipError",
  {
    reason: Schema.Literals([
      "no-record",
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

export const installOwnershipError = (
  recordFile: string,
  reason: InstallOwnershipError["reason"],
  message: string,
  destination?: string,
) =>
  new InstallOwnershipError({
    reason,
    recordFile,
    ...(destination === undefined ? {} : { destination }),
    message,
    remediation:
      reason === "path-mismatch"
        ? "Uninstall the existing Lando 4 installation first, then install into the new directory."
        : "Lando never adopts an executable it did not install. Use the installer that manages this copy, or install Lando 4 in a different directory.",
  });

export const sameExecutablePath = (left: string, right: string, platform: string): boolean =>
  platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right);

export const isRegularExecutableFile = (path: string, stat: Stats): boolean =>
  stat.isFile() && (process.platform !== "win32" || !isReparsePoint(path));

export const sameExecutableFile = (left: Stats, right: Stats): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs;

export const hashExecutable = (path: string, expected: Stats): string | undefined => {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
  );
  try {
    if (!sameExecutableFile(expected, fstatSync(descriptor))) return undefined;
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const hash = new Bun.CryptoHasher("sha256");
    while (true) {
      const count = readSync(descriptor, buffer);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (
      current === undefined ||
      !isRegularExecutableFile(path, current) ||
      !sameExecutableFile(expected, current)
    ) {
      return undefined;
    }
    return hash.digest("hex");
  } finally {
    closeSync(descriptor);
  }
};

export interface OwnedExecutable {
  readonly path: string;
  readonly build: InstallBuild;
  readonly stat: Stats;
}

interface ExecutableLocation {
  readonly recordFile: string;
  readonly platform: string;
  readonly destination: string;
}

/** Missing is not foreign; only publication with a no-clobber primitive may fill it. */
export const inspectInstallDestination = (
  { recordFile, platform, destination }: ExecutableLocation,
  record: InstallRecord | undefined,
): Result.Result<OwnedExecutable | undefined, InstallOwnershipError> => {
  const fail = (reason: InstallOwnershipError["reason"], detail: string) =>
    Result.fail(installOwnershipError(recordFile, reason, detail, destination));
  if (!isLandoExecutableName(destination, platform)) {
    return fail("foreign-basename", `${destination} does not carry Lando 4's executable name.`);
  }
  try {
    const stat = lstatSync(destination, { throwIfNoEntry: false });
    if (stat === undefined) return Result.succeed(undefined);
    if (record === undefined)
      return fail("no-record", `${destination} already exists without an install record.`);
    if (!sameExecutablePath(record.data.executable.path, destination, platform)) {
      return fail(
        "path-mismatch",
        `${destination} is not the executable recorded at ${record.data.executable.path}.`,
      );
    }
    if (!isRegularExecutableFile(destination, stat)) {
      return fail("not-regular-file", `${destination} is not a regular file.`);
    }
    const builds = record.data.executable.builds.filter(({ size }) => size === stat.size);
    if (builds.length === 0) return fail("size-mismatch", `${destination} does not match the recorded size.`);
    const digest = hashExecutable(destination, stat);
    const build = builds.find(({ sha256 }) => digest === sha256);
    if (build === undefined)
      return fail("digest-mismatch", `${destination} does not match a recorded build.`);
    return Result.succeed({ path: destination, build, stat });
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    return fail("destination-unreadable", `Cannot inspect ${destination}: ${cause.message}`);
  }
};

export const inspectOwnedExecutable = ({
  recordFile,
  platform,
  destination: intended,
}: Omit<ExecutableLocation, "destination"> & { readonly destination?: string }) => {
  const decoded = Effect.runSync(Effect.result(readInstallRecord(recordFile)));
  if (Result.isFailure(decoded)) {
    return Result.fail(installOwnershipError(recordFile, "record-invalid", decoded.failure.detail));
  }
  const record = decoded.success;
  if (record === undefined)
    return Result.fail(installOwnershipError(recordFile, "no-record", "Lando 4 has no install record."));
  const destination = record.data.executable.path;
  if (intended !== undefined && !sameExecutablePath(intended, destination, platform)) {
    return Result.fail(
      installOwnershipError(
        recordFile,
        "path-mismatch",
        `${intended} is not the executable recorded at ${destination}.`,
        intended,
      ),
    );
  }
  const verdict = inspectInstallDestination({ recordFile, platform, destination }, record);
  if (Result.isFailure(verdict)) return verdict;
  if (verdict.success === undefined) {
    return Result.fail(
      installOwnershipError(
        recordFile,
        "destination-unreadable",
        `${destination} no longer exists.`,
        destination,
      ),
    );
  }
  return Result.succeed(verdict.success);
};
