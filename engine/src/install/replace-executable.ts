import { constants, lstatSync } from "node:fs";
import { access, chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PathEnvironmentError, canRepresentOnPath, landoExecutableName } from "@lando/paths/executable";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { syncDirectory } from "@lando/state-store/atomic";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result } from "effect";
import { checkCoreReplacement, guardCoreReplacement } from "../update/compatibility";
import { UpdateDowngradeError, UpdatePermissionError } from "../update/errors";
import { compareVersions } from "../update/manifest";
import { probeExecutable } from "./launch-probe";
import { inspectInstallDestination, installOwnershipError, sameExecutablePath } from "./owned-executable";
import { installWorkspace, previousBuild, pruneInstallWorkspace, workspaceEntries } from "./previous-builds";
import { type InstallBuild, InstallRecordError, readInstallRecord, withInstallRecordLock } from "./record";
import { commitExecutable, replacementError } from "./swap-file";

type ReplacementIntent =
  | {
      readonly kind: "install";
      readonly directory?: string;
      readonly defaultDirectory: string;
      readonly version: string;
      readonly source: string;
      readonly allowDowngrade: boolean;
    }
  | { readonly kind: "update"; readonly version: string; readonly bytes: Uint8Array }
  | { readonly kind: "rollback"; readonly dryRun: boolean };

export interface ReplacementLocation {
  readonly recordFile: string;
  readonly pluginsRoot: string;
  readonly platform: string;
  readonly arch: string;
}

interface ReplacementOutcome {
  readonly status: "installed" | "updated" | "unchanged" | "available";
  readonly path: string;
  readonly version: string;
  readonly fromVersion?: string;
}

const replaceUnderLock = Effect.fn("Install.replaceUnderLock")(function* (
  location: ReplacementLocation,
  intent: ReplacementIntent,
) {
  const { recordFile, platform, pluginsRoot, arch } = location;
  const executableName = landoExecutableName(platform);
  const record = yield* readInstallRecord(
    recordFile,
    intent.kind === "install"
      ? join(intent.directory ?? intent.defaultDirectory, executableName)
      : process.execPath,
  );
  const recorded = record?.data.executable;
  const fail = (path: string, message: string) => (cause: unknown) => replacementError(path, message, cause);
  const path =
    intent.kind === "install"
      ? join(
          intent.directory ?? (recorded === undefined ? intent.defaultDirectory : dirname(recorded.path)),
          executableName,
        )
      : recorded?.path;
  if (path === undefined) {
    return yield* installOwnershipError(recordFile, "no-record", "Lando 4 has no install record.");
  }
  if (intent.kind === "install" && !canRepresentOnPath(dirname(path), platform)) {
    return yield* Effect.fail(new PathEnvironmentError(dirname(path)));
  }
  if (recorded !== undefined && !sameExecutablePath(recorded.path, path, platform)) {
    const occupied = yield* Effect.try({
      try: () => lstatSync(recorded.path, { throwIfNoEntry: false }) !== undefined,
      catch: fail(recorded.path, "Cannot inspect the previous install location."),
    });
    if (occupied) {
      return yield* installOwnershipError(
        recordFile,
        "path-mismatch",
        `Lando is recorded at ${recorded.path}; cannot also install at ${path}.`,
        path,
      );
    }
  }
  const verdict = inspectInstallDestination({ ...location, destination: path }, record);
  if (Result.isFailure(verdict)) return yield* verdict.failure;
  const live = verdict.success;
  const from = live === undefined ? {} : { fromVersion: live.build.version };
  const directory = installWorkspace(path);
  const existing =
    recorded !== undefined && sameExecutablePath(recorded.path, path, platform) ? recorded.builds : [];
  const privateAccess = yield* PrivateFileAccessService;
  const prune = async () => {
    await privateAccess.verify(directory, "directory");
    await pruneInstallWorkspace(directory, new Set(existing.map(({ sha256 }) => sha256)));
  };
  const clean = Effect.tryPromise({
    try: async () => {
      if (workspaceEntries(directory)?.length) await prune();
    },
    catch: fail(path, "Cannot reconcile the private Lando install directory."),
  });
  if (
    intent.kind === "update" &&
    live !== undefined &&
    compareVersions(live.build.version, intent.version) >= 0
  ) {
    yield* clean;
    return { status: "unchanged", path, version: live.build.version, ...from } satisfies ReplacementOutcome;
  }
  if (
    intent.kind === "install" &&
    live !== undefined &&
    !intent.allowDowngrade &&
    compareVersions(live.build.version, intent.version) > 0
  ) {
    return yield* new UpdateDowngradeError({
      currentVersion: live.build.version,
      manifestVersion: intent.version,
      message: `Refusing to install Lando ${intent.version} over ${live.build.version}.`,
      remediation:
        "Use a newer installer, or pass --allow-downgrade if you intend to replace the newer build.",
    });
  }
  const previous = yield* Effect.try({
    try: () =>
      previousBuild(
        directory,
        existing.filter(({ sha256 }) => sha256 !== live?.build.sha256),
      ),
    catch: fail(path, "Cannot inspect previous Lando builds."),
  });
  const rollback = intent.kind === "rollback" ? previous : undefined;
  if (intent.kind === "rollback" && previous === undefined) {
    return yield* new UpdatePermissionError({
      path,
      message: "There is no intact previous Lando build to roll back to.",
      remediation: "Install a known-good Lando release instead.",
    });
  }
  const version = intent.kind === "rollback" ? rollback?.build.version : intent.version;
  if (version === undefined) return yield* replacementError(path, "No previous Lando version was found.");
  yield* checkCoreReplacement({
    pluginsRoot,
    targetCoreVersion: version,
  });
  const platformId = `${platform}-${arch}`;
  if (intent.kind === "rollback" && intent.dryRun && rollback !== undefined) {
    yield* Effect.tryPromise({
      try: async () => {
        await privateAccess.verify(directory, "directory");
        for (const parent of [dirname(path), directory, dirname(recordFile)]) {
          await access(parent, constants.W_OK);
        }
      },
      catch: fail(path, "The Lando executable, workspace, or install record is not writable."),
    });
    yield* probeExecutable(rollback.path, version, platformId);
    return { status: "available", path, version, ...from } satisfies ReplacementOutcome;
  }

  const source = intent.kind === "install" ? intent.source : rollback?.path;
  const bytes =
    intent.kind === "update"
      ? intent.bytes
      : yield* Effect.tryPromise({
          try: () =>
            source === undefined
              ? Promise.reject(new Error("No candidate executable."))
              : Bun.file(source).bytes(),
          catch: fail(path, "Cannot read the candidate Lando binary."),
        });
  const candidate: InstallBuild = { version, size: bytes.byteLength, sha256: sha256Hex(bytes) };
  if (intent.kind === "rollback" && candidate.sha256 !== previous?.build.sha256) {
    return yield* replacementError(path, "The previous Lando binary changed while it was being read.");
  }
  if (live?.build.sha256 === candidate.sha256) {
    yield* clean;
    return { status: "unchanged", path, version: live.build.version, ...from } satisfies ReplacementOutcome;
  }

  yield* Effect.tryPromise({
    try: async () => {
      let entries = workspaceEntries(directory);
      if (entries === undefined) {
        await mkdir(dirname(path), { recursive: true, mode: 0o755 });
        try {
          await mkdir(directory, { mode: 0o700 });
          entries = [];
        } catch (cause) {
          if (!isErrnoCode(cause, "EEXIST")) throw cause;
          entries = workspaceEntries(directory);
          if (entries === undefined) throw cause;
        }
      }
      if (entries.length > 0) {
        await prune();
        return;
      }
      if (platform !== "win32") await chmod(directory, 0o700);
      await privateAccess.enforce(directory, "directory");
      await syncDirectory(dirname(path));
    },
    catch: fail(path, "Cannot prepare the private Lando install directory."),
  });
  yield* commitExecutable(
    { ...location, path, directory, live, record, retained: previous?.build },
    candidate,
    bytes,
  );

  return {
    status: live === undefined ? "installed" : "updated",
    path,
    version,
    ...from,
  } satisfies ReplacementOutcome;
});

export const replaceExecutable = (location: ReplacementLocation, intent: ReplacementIntent) => {
  const body = replaceUnderLock(location, intent);
  return (
    intent.kind === "rollback" && intent.dryRun
      ? body
      : guardCoreReplacement(
          location.pluginsRoot,
          withInstallRecordLock(location.recordFile, intent.kind, body),
        )
  ).pipe(
    Effect.provide(PrivateFileAccessService.layer),
    mapFailures((cause) =>
      cause instanceof InstallRecordError
        ? new UpdatePermissionError({
            path: cause.file,
            message: cause.detail,
            remediation: cause.remediation,
            cause,
          })
        : cause instanceof StateStoreError
          ? replacementError(cause.path ?? location.recordFile, cause.message, cause)
          : cause,
    ),
  );
};
