import { chmod, lstat, readdir, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { managedStateDirForRoot } from "@lando/managed-file/publish";
import {
  appRootFingerprint,
  isPathWithin,
  makeLandoPaths,
  privateMountsOwnerDir,
  privateMountsProviderDir,
} from "@lando/paths";
import { orDieWithRole } from "@lando/sdk/command-result";
import { errnoCode, isErrnoCode } from "@lando/sdk/errno";
import { commandWarningEvent } from "@lando/sdk/events";
import {
  AbsolutePath,
  type OwnedResourcesCleanupResult,
  type ProviderId,
  appIdentityKey,
} from "@lando/sdk/schema";
import { EventService, FileSystem, type LandoPaths, PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { readJsonFrame } from "@lando/state-store/read-json";
import { DateTime, Effect, Option, Predicate } from "effect";
import { appToolingCompilationCachePath } from "../cache/paths.ts";
import { forgetConfigUpgradeApp } from "../config-upgrade/state.ts";
import { PLUGIN_COMMAND_INPUTS_NAMESPACE } from "../plugins/plugin-package-root.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { makeBuildTranscriptAppDir } from "../services/build-transcript.ts";
import { removeUnclaimedRunDirectory } from "../subsystems/detached-worker/claim.ts";
import { removeHostProxyRunDirectory } from "../subsystems/host-proxy/run-directory.ts";
import { forgetCredentialConvergenceFailures } from "./credential-convergence-failures.ts";
import { serviceCertificatesOwnerDir } from "./service-certificate-paths.ts";

export type AppRecordRetirementScope =
  | {
      readonly kind: "app";
      /** Every spelling of the app folder; records kept for a folder go once it is observed gone. */
      readonly roots: ReadonlyArray<string>;
      /** The only provider the teardown visited; another provider's private copies stay. */
      readonly copiesOf?: ProviderId;
      /** Run directories whose worker the teardown already warned it could not stop. */
      readonly reportedRunDirectories?: ReadonlyArray<string>;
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

const warnNotRemoved = Effect.fnUntraced(function* (
  path: string,
  remediation = "Remove that path manually.",
) {
  const events = yield* EventService;
  yield* events
    .publish(
      commandWarningEvent(
        {
          code: "LANDO_APP_RECORD_NOT_REMOVED",
          message: `Unable to remove app records at ${path}.`,
          remediation,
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

/** Names under `parent` that match, or `undefined` after a warning when it cannot be read. */
const matchingEntries = (parent: string, matches: (entry: string) => boolean) =>
  Effect.tryPromise(() => readdir(parent)).pipe(
    Effect.map((entries): ReadonlyArray<string> | undefined => entries.filter(matches)),
    Effect.catch(({ cause }) =>
      isErrnoCode(cause, "ENOENT") ? Effect.succeed([]) : warnNotRemoved(parent).pipe(Effect.as(undefined)),
    ),
  );

/** Whether each matching record went; empty when there was none. */
const removeMatching = Effect.fnUntraced(function* (parent: string, matches: (entry: string) => boolean) {
  const entries = yield* matchingEntries(parent, matches);
  if (entries === undefined) return [false];
  return yield* Effect.forEach(entries, (entry) => removeRecord(join(parent, entry)));
});

/** What the commands of plugins inside the folder accept. Each file names its plugin's folder only in its content. */
const retirePluginCommandInputs = Effect.fnUntraced(function* (paths: LandoPaths, root: string) {
  const directory = join(paths.roots.userCacheRoot, PLUGIN_COMMAND_INPUTS_NAMESPACE);
  const entries = yield* matchingEntries(directory, (entry) => entry.endsWith(".json"));
  if (entries === undefined) return [false];
  const stored = yield* Effect.forEach(entries, (entry) => {
    const path = join(directory, entry);
    return Effect.tryPromise(() => Bun.file(path).bytes()).pipe(
      Effect.flatMap((bytes) => Effect.try(() => readJsonFrame(bytes).data)),
      // A file no Lando can read names no plugin, and the next write of its key replaces it.
      Effect.orElseSucceed(() => undefined),
      Effect.map((data) =>
        Predicate.hasProperty(data, "root") && typeof data.root === "string" && isPathWithin(root, data.root)
          ? [path]
          : [],
      ),
    );
  });
  return yield* Effect.forEach(stored.flat(), removeRecord);
});

/** The owning package holds its lock and refuses a journal this build cannot read. */
const retireManagedFiles = Effect.fnUntraced(function* (paths: LandoPaths, root: string) {
  const { userDataRoot } = paths.roots;
  const batches = makeManagedFileBatches({
    journalRoot: () => userDataRoot,
    privateFileAccess: yield* PrivateFileAccessService,
  });
  return yield* batches.retire(root).pipe(
    Effect.map((removed) => (removed ? [true] : [])),
    Effect.catch((error) =>
      warnNotRemoved(
        error.path === "" ? managedStateDirForRoot(root, userDataRoot) : error.path,
        error.reason === "lock" || typeof error.cause !== "string" ? error.remediation : undefined,
      ).pipe(Effect.as([false])),
    ),
  );
});

const RUN_DIRECTORY_KINDS = [
  { suffix: "", label: "host-proxy-worker" },
  { suffix: "-ssh-agent", label: "agent-relay-worker" },
  { suffix: "-gpg-agent", label: "agent-relay-worker" },
] as const;

/** Teardown stops an app's workers first, so a record still here names one Lando could not stop. */
const retireRunDirectories = Effect.fnUntraced(function* (
  paths: LandoPaths,
  root: string,
  { suffix, label }: (typeof RUN_DIRECTORY_KINDS)[number],
  reported: ReadonlyArray<string>,
) {
  const privateFileAccess = yield* PrivateFileAccessService;
  const entries = yield* matchingEntries(paths.hostProxyRunRoot, (entry) =>
    entry.endsWith(`-${appRootFingerprint(root)}${suffix}`),
  );
  if (entries === undefined) return [false];
  return yield* Effect.forEach(entries, (entry) => {
    const directory = join(paths.hostProxyRunRoot, entry);
    const record = join(directory, "worker.json");
    return removeUnclaimedRunDirectory(
      { path: record, label, paths: { ...paths.roots, platform: paths.platform }, privateFileAccess },
      removeHostProxyRunDirectory,
    ).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        reported.includes(directory)
          ? Effect.succeed(false)
          : warnNotRemoved(
              directory,
              error._tag === "WorkerClaimError"
                ? `Run the same command again. If the warning repeats, end the process named in ${record}, then remove that directory.`
                : error._tag === "StateStoreError"
                  ? error.remediation
                  : undefined,
            ).pipe(Effect.as(false)),
      ),
    );
  });
});

/** Their names end in a digest of the folder's path or their content names it, so renames match and another folder's app never does. */
const retireFolderRecords = Effect.fnUntraced(function* (
  paths: LandoPaths,
  root: string,
  ownerRecordsGone: boolean,
  reportedRunDirectories: ReadonlyArray<string> = [],
) {
  const suffix = `-${appRootFingerprint(root)}`;
  const results = [
    ...(yield* removeMatching(paths.logsDir, (entry) => entry.endsWith(`${suffix}.log`))),
    ...(yield* removeMatching(dirname(dirname(paths.shellHistoryFile("app", root))), (entry) =>
      entry.endsWith(suffix),
    )),
    ...(yield* retirePluginCommandInputs(paths, root)),
    ...(yield* retireManagedFiles(paths, root)),
  ];
  yield* forgetConfigUpgradeApp(root);
  for (const kind of RUN_DIRECTORY_KINDS)
    results.push(...(yield* retireRunDirectories(paths, root, kind, reportedRunDirectories)));
  // Last, and only once nothing else is left: its command cache is how `apps:gc` finds a deleted app.
  if (ownerRecordsGone && !results.includes(false)) {
    const caches = dirname(paths.appCacheDir("app", root));
    const tooling = basename(dirname(appToolingCompilationCachePath(paths.roots.userCacheRoot, root)));
    results.push(...(yield* removeMatching(caches, (entry) => entry === tooling)));
    if (!results.includes(false))
      results.push(...(yield* removeMatching(caches, (entry) => entry.endsWith(suffix))));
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
 * Retire every host-side record of an app after its teardown succeeded and its build output is gone.
 * Shell history, app caches, plugin inputs, worker logs, and managed-file journals outlive a destroy while the app
 * folder exists; `true` means some of those went with a folder that is gone. A provider-scoped
 * teardown removes only that provider's private mount copies, because another provider's realization
 * may still use the rest. `meta:sources:gc` alone removes a gone folder's include root record.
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
        if (
          yield* retireFolderRecords(
            paths,
            root,
            ownerGone && rootGone && outputGone,
            scope.reportedRunDirectories,
          )
        )
          removed = true;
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
