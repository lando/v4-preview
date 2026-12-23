import { chmod, lstat, readdir, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  appRootFingerprint,
  makeLandoPaths,
  privateMountsOwnerDir,
  privateMountsProviderDir,
} from "@lando/paths";
import { orDieWithRole } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { errnoCode, isErrnoCode } from "@lando/sdk/errno";
import { commandWarningEvent } from "@lando/sdk/events";
import { type OwnedResourcesCleanupResult, type ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { EventService, FileSystem, type LandoPaths, PathsService, StateStore } from "@lando/sdk/services";
import { sourceRecords } from "@lando/source-acquisition/gc";
import { DateTime, Effect, Option } from "effect";
import { forgetCredentialConvergenceFailures } from "./credential-convergence-failures.ts";
import { serviceCertificatesOwnerDir } from "./service-certificate-paths.ts";

export type AppRecordRetirementScope =
  | {
      readonly kind: "app";
      /** Every spelling of the app folder; records kept for a folder go once it is observed gone. */
      readonly roots: ReadonlyArray<string>;
      /** The only provider the teardown visited; another provider's private copies stay. */
      readonly copiesOf?: ProviderId;
    }
  /** Lando owns this folder and deletes it right after its records. */
  | { readonly kind: "scratch"; readonly managedRoot: string }
  | { readonly kind: "provider"; readonly providerId: ProviderId };

const resolvePaths = Effect.fnUntraced(function* () {
  const paths = yield* Effect.serviceOption(PathsService);
  return Option.isSome(paths) ? paths.value : makeLandoPaths();
});

const clearReadOnlyTree = async (dir: string): Promise<void> => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await chmod(full, 0o700).catch(() => undefined);
      await clearReadOnlyTree(full);
    } else {
      await chmod(full, 0o600).catch(() => undefined);
    }
  }
};

const removeTree = async (path: string): Promise<void> => {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (cause) {
    if (process.platform !== "win32" || (errnoCode(cause) !== "EPERM" && errnoCode(cause) !== "EACCES"))
      throw cause;
    await clearReadOnlyTree(path);
    await rm(path, { recursive: true, force: true });
  }
};

const warnNotRemoved = Effect.fnUntraced(function* (path: string) {
  const events = yield* EventService;
  yield* events
    .publish(
      commandWarningEvent(
        {
          code: "LANDO_APP_RECORD_NOT_REMOVED",
          message: `Unable to remove app records at ${path}.`,
          remediation: "Remove that path manually.",
          context: { path },
        },
        DateTime.nowUnsafe(),
      ),
    )
    .pipe(orDieWithRole("cleanup"));
});

const removeRecord = Effect.fnUntraced(function* (path: string) {
  const removed = yield* Effect.tryPromise(() => removeTree(path)).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (!removed) yield* warnNotRemoved(path);
  return removed;
});

/**
 * Records a destroyed app keeps while its folder exists. Their names end in a digest of the folder's
 * path, so one match covers every name the app had, and never an app in another folder.
 */
const folderRecordLocations = (
  paths: LandoPaths,
  root: string,
): ReadonlyArray<{ readonly parent: string; readonly suffixes: ReadonlyArray<string> }> => {
  const suffix = `-${appRootFingerprint(root)}`;
  return [
    { parent: dirname(paths.appCacheDir("app", root)), suffixes: [suffix] },
    { parent: paths.logsDir, suffixes: [`${suffix}.log`] },
    { parent: dirname(dirname(paths.shellHistoryFile("app", root))), suffixes: [suffix] },
    {
      parent: dirname(dirname(paths.managedFileLedger("app"))),
      suffixes: [`-${sha256Hex(root)}`],
    },
    {
      parent: paths.hostProxyRunRoot,
      suffixes: [
        paths.hostProxyRunDir("app", root),
        paths.agentRelayRunDir("ssh", "app", root),
        paths.agentRelayRunDir("gpg", "app", root),
      ].map((directory) => basename(directory).slice("app".length)),
    },
  ];
};

/** A directory that still names a worker belongs to a process Lando could not stop. */
const holdsWorkerRecord = (path: string): Promise<boolean> =>
  lstat(join(path, "worker.json")).then(
    () => true,
    (cause: unknown) => !isErrnoCode(cause, "ENOENT") && !isErrnoCode(cause, "ENOTDIR"),
  );

const retireFolderRecords = Effect.fnUntraced(function* (paths: LandoPaths, root: string) {
  let removed = false;
  for (const { parent, suffixes } of folderRecordLocations(paths, root)) {
    const entries = yield* Effect.tryPromise(() => readdir(parent)).pipe(
      Effect.catch(({ cause }) =>
        isErrnoCode(cause, "ENOENT")
          ? Effect.succeed([])
          : warnNotRemoved(parent).pipe(Effect.as<ReadonlyArray<string>>([])),
      ),
    );
    for (const entry of entries) {
      if (!suffixes.some((suffix) => entry.endsWith(suffix))) continue;
      const path = join(parent, entry);
      if (yield* Effect.promise(() => holdsWorkerRecord(path))) continue;
      if (yield* removeRecord(path)) removed = true;
    }
  }
  const includes = yield* sourceRecords(yield* StateStore)
    .root(join(root, ".lando.lock.yml"))
    .pipe(Effect.option);
  if (Option.isSome(includes)) {
    const record = includes.value;
    yield* record.exists.pipe(
      Effect.tap((exists) => (exists ? record.remove : Effect.void)),
      Effect.tap((exists) =>
        Effect.sync(() => {
          removed ||= exists;
        }),
      ),
      Effect.catch(() => warnNotRemoved(record.path)),
    );
  }
  return removed;
});

/** Only a path the filesystem reports missing counts; one it cannot read may still hold the app. */
const folderIsGone = Effect.fnUntraced(function* (root: string) {
  const fileSystem = yield* Effect.serviceOption(FileSystem);
  if (Option.isNone(fileSystem)) return false;
  return !(yield* fileSystem.value.exists(root).pipe(Effect.catch(() => Effect.succeed(true))));
});

const removePrivateCopies = Effect.fnUntraced(function* (
  { roots: { userDataRoot } }: LandoPaths,
  ownerKey: string,
  providerId?: ProviderId,
) {
  const ownerDir = privateMountsOwnerDir(userDataRoot, ownerKey);
  if (providerId === undefined) return yield* removeRecord(ownerDir);
  yield* removeRecord(privateMountsProviderDir(userDataRoot, ownerKey, providerId));
  // Fails while another provider still has copies there.
  yield* Effect.tryPromise(() => rmdir(ownerDir)).pipe(Effect.ignore);
});

const retireOwnerRecords = Effect.fnUntraced(function* (
  paths: LandoPaths,
  ownerKey: string,
  copiesOf?: ProviderId,
) {
  yield* removeRecord(serviceCertificatesOwnerDir(paths.certsDir, ownerKey));
  yield* forgetCredentialConvergenceFailures(ownerKey);
  yield* removePrivateCopies(paths, ownerKey, copiesOf);
});

/** A container left in place still binds the app's certificates and private copies. */
export const leavesContainers = (skipped: OwnedResourcesCleanupResult["skipped"]): boolean =>
  skipped?.some(({ kind }) => kind === "container") === true;

/**
 * Retire every host-side record of an app after its teardown succeeded. Shell history, app caches,
 * worker logs, managed-file journals, and the include root record outlive a destroy while the app
 * folder exists; `true` means some of those went with a folder that is gone. A provider-scoped
 * teardown removes only that provider's private mount copies, because another provider's realization
 * may still use the rest.
 */
export const retireAppRecords = Effect.fn("AppRecords.retire")(function* (
  ownerKey: string,
  scope: AppRecordRetirementScope,
) {
  const paths = yield* resolvePaths();
  switch (scope.kind) {
    case "app": {
      yield* retireOwnerRecords(paths, ownerKey, scope.copiesOf);
      let removed = false;
      for (const root of new Set(scope.roots)) {
        if (!(yield* folderIsGone(root))) continue;
        const rootKey = appIdentityKey("owner", root);
        if (rootKey !== ownerKey) yield* retireOwnerRecords(paths, rootKey, scope.copiesOf);
        if (yield* retireFolderRecords(paths, root)) removed = true;
      }
      return removed;
    }
    case "scratch":
      yield* retireOwnerRecords(paths, ownerKey);
      return yield* retireFolderRecords(paths, scope.managedRoot);
    case "provider":
      yield* removePrivateCopies(paths, ownerKey, scope.providerId);
      return false;
    default:
      return scope satisfies never;
  }
});
