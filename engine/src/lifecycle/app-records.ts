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
import {
  AbsolutePath,
  type OwnedResourcesCleanupResult,
  type ProviderId,
  appIdentityKey,
} from "@lando/sdk/schema";
import { EventService, FileSystem, type LandoPaths, PathsService, StateStore } from "@lando/sdk/services";
import { sourceRecords } from "@lando/source-acquisition/gc";
import { DateTime, Effect, Option } from "effect";
import { appToolingCompilationCachePath } from "../cache/paths.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { makeBuildTranscriptAppDir } from "../services/build-transcript.ts";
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
 * Records besides the app caches that a destroyed app keeps while its folder exists. Their names end in a digest of the folder's
 * path, so one match covers every name the app had, and never an app in another folder.
 */
const folderRecordLocations = (
  paths: LandoPaths,
  root: string,
): ReadonlyArray<{ readonly parent: string; readonly suffixes: ReadonlyArray<string> }> => {
  const suffix = `-${appRootFingerprint(root)}`;
  return [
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

/** Whether each matching record went; empty when there was none. */
const removeMatching = Effect.fnUntraced(function* (
  parent: string,
  matches: (entry: string) => boolean,
): Effect.fn.Return<ReadonlyArray<boolean>, never, EventService> {
  const entries = yield* Effect.tryPromise(() => readdir(parent)).pipe(
    Effect.catch(({ cause }) =>
      isErrnoCode(cause, "ENOENT")
        ? Effect.succeed([])
        : warnNotRemoved(parent).pipe(Effect.as<ReadonlyArray<string> | undefined>(undefined)),
    ),
  );
  if (entries === undefined) return [false];
  return yield* Effect.forEach(entries.filter(matches), (entry) => {
    const path = join(parent, entry);
    return Effect.promise(() => holdsWorkerRecord(path)).pipe(
      Effect.flatMap((held) => (held ? Effect.succeed(false) : removeRecord(path))),
    );
  });
});

const removeIncludeRecord = Effect.fnUntraced(function* (paths: LandoPaths, root: string) {
  const record = yield* sourceRecords(yield* StateStore)
    .root(join(root, ".lando.lock.yml"))
    .pipe(Effect.option);
  if (Option.isNone(record)) {
    yield* warnNotRemoved(join(paths.roots.userCacheRoot, "sources"));
    return [false];
  }
  return yield* record.value.exists.pipe(
    Effect.tap((exists) => (exists ? record.value.remove : Effect.void)),
    Effect.map((exists) => (exists ? [true] : [])),
    Effect.catch(() => warnNotRemoved(record.value.path).pipe(Effect.as([false]))),
  );
});

const retireFolderRecords = Effect.fnUntraced(function* (
  paths: LandoPaths,
  root: string,
  ownerRecordsGone: boolean,
) {
  const results = [...(yield* removeIncludeRecord(paths, root))];
  for (const { parent, suffixes } of folderRecordLocations(paths, root))
    results.push(
      ...(yield* removeMatching(parent, (entry) => suffixes.some((suffix) => entry.endsWith(suffix)))),
    );
  // Last, and only once nothing else is left: its command cache is how `apps:gc` finds a deleted app.
  if (ownerRecordsGone && !results.includes(false)) {
    const caches = dirname(paths.appCacheDir("app", root));
    const tooling = basename(dirname(appToolingCompilationCachePath(paths.roots.userCacheRoot, root)));
    results.push(...(yield* removeMatching(caches, (entry) => entry === tooling)));
    if (!results.includes(false))
      results.push(
        ...(yield* removeMatching(caches, (entry) => entry.endsWith(`-${appRootFingerprint(root)}`))),
      );
  }
  return results.includes(true);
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
  const removed = yield* removeRecord(privateMountsProviderDir(userDataRoot, ownerKey, providerId));
  // Fails while another provider still has copies there.
  yield* Effect.tryPromise(() => rmdir(ownerDir)).pipe(Effect.ignore);
  return removed;
});

/** `true` once none of them is left. */
const retireOwnerRecords = Effect.fnUntraced(function* (
  paths: LandoPaths,
  ownerKey: string,
  copiesOf?: ProviderId,
) {
  const certificates = yield* removeRecord(serviceCertificatesOwnerDir(paths.certsDir, ownerKey));
  const failures = yield* forgetCredentialConvergenceFailures(ownerKey);
  const copies = yield* removePrivateCopies(paths, ownerKey, copiesOf);
  return certificates && failures && copies;
});

/** Build output is removed before this runs, so a transcript directory still there could not be. */
const buildOutputGone = (paths: LandoPaths, root: string) =>
  Effect.promise(() =>
    lstat(
      makeBuildTranscriptAppDir({
        userDataRoot: paths.roots.userDataRoot,
        owner: BuildOwner.root(AbsolutePath.make(root)),
      }),
    ).then(
      () => false,
      (cause: unknown) => isErrnoCode(cause, "ENOENT"),
    ),
  );

/** A container left in place still binds the app's certificates and private copies. */
export const leavesContainers = (skipped: OwnedResourcesCleanupResult["skipped"]): boolean =>
  skipped?.some(({ kind }) => kind === "container") === true;

/**
 * Retire every host-side record of an app after its teardown succeeded and its build output is gone. Shell history, app caches,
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
      const ownerGone = yield* retireOwnerRecords(paths, ownerKey, scope.copiesOf);
      let removed = false;
      for (const root of new Set(scope.roots)) {
        if (!(yield* folderIsGone(root))) continue;
        const rootKey = appIdentityKey("owner", root);
        const rootGone = rootKey === ownerKey || (yield* retireOwnerRecords(paths, rootKey, scope.copiesOf));
        const outputGone = yield* buildOutputGone(paths, root);
        if (yield* retireFolderRecords(paths, root, ownerGone && rootGone && outputGone)) removed = true;
      }
      return removed;
    }
    case "scratch":
      return yield* retireFolderRecords(paths, scope.managedRoot, yield* retireOwnerRecords(paths, ownerKey));
    case "provider":
      yield* removePrivateCopies(paths, ownerKey, scope.providerId);
      return false;
    default:
      return scope satisfies never;
  }
});
