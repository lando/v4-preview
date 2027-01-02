import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  retainProviderPrivateCopies,
  retireOwnerPrivateCopies,
} from "@lando/container-runtime/private-copy-retirement";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { managedStateDirForRoot } from "@lando/managed-file/publish";
import { appRootFingerprint, isPathWithin, makeLandoPaths, privateMountsOwnerDir } from "@lando/paths";
import { orDieWithRole } from "@lando/sdk/command-result";
import { errnoCode, isErrnoCode } from "@lando/sdk/errno";
import { ProviderUnavailableError } from "@lando/sdk/errors";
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
import { configUpgradeStateRemediation, forgetConfigUpgradeStates } from "../config-upgrade/state.ts";
import { PLUGIN_COMMAND_INPUTS_NAMESPACE } from "../plugins/plugin-package-root.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { makeBuildTranscriptAppDir } from "../services/build-transcript.ts";
import { WorkerClaimError, removeUnclaimedRunDirectory } from "../subsystems/detached-worker/claim.ts";
import { readWorkerSessionRetention } from "../subsystems/detached-worker/retention.ts";
import { isOwnerOnlyRecordFile, readDetachedWorkerRecord } from "../subsystems/detached-worker/state-file.ts";
import { removeHostProxyRunDirectory } from "../subsystems/host-proxy/run-directory.ts";
import { readWorkerRecordStateAt } from "../subsystems/host-proxy/worker-state-file.ts";
import { TerminableAgentRelayWorkerRecord } from "../subsystems/ssh-agent/worker-protocol.ts";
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

/** Preserve existing private bind sources before forgetting the storage evidence that protected them. */
export const retainPrivateMounts = Effect.fn("AppRecords.retainPrivateMounts")(function* (
  root: AbsolutePath,
  providerId: ProviderId,
) {
  const {
    roots: { userDataRoot },
  } = yield* resolvePaths();
  yield* Effect.tryPromise({
    try: () =>
      retainProviderPrivateCopies({ userDataRoot, ownerKey: appIdentityKey("owner", root) }, providerId),
    catch: () =>
      new ProviderUnavailableError({
        providerId,
        operation: "retain-private-mounts",
        message: "Lando could not protect existing private mount copies and kept the storage record.",
        remediation: "Check access to the Lando user data directory, then retry.",
      }),
  });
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

/** Every app shares this file, so a failure never advises removing it. */
const retireConfigUpgradeStates = (paths: LandoPaths, root: string) =>
  forgetConfigUpgradeStates(root).pipe(
    Effect.map((removed) => (removed ? [true] : [])),
    Effect.catchTag("StateStoreError", (error) =>
      warnNotRemoved(
        join(paths.roots.userDataRoot, "config-upgrades.json"),
        configUpgradeStateRemediation(error),
      ).pipe(Effect.as([false])),
    ),
  );

const RUN_DIRECTORY_KINDS = [
  { suffix: "", label: "host-proxy-worker" },
  { suffix: "-ssh-agent", label: "agent-relay-worker" },
  { suffix: "-gpg-agent", label: "agent-relay-worker" },
] as const;

/** Retained workers are not failed cleanup and do not keep the command cache discoverable. */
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
      readWorkerSessionRetention(
        record,
        Effect.gen(function* () {
          const [run, entry] = yield* Effect.tryPromise(() => Promise.all([lstat(directory), lstat(record)]));
          if (
            !run.isDirectory() ||
            !entry.isFile() ||
            !(yield* isOwnerOnlyRecordFile(record, privateFileAccess))
          )
            return undefined;
          if (label === "agent-relay-worker")
            return yield* readDetachedWorkerRecord(record, TerminableAgentRelayWorkerRecord);
          const state = yield* readWorkerRecordStateAt(record);
          switch (state._tag) {
            case "current":
            case "legacy":
              return state.record;
            case "absent":
            case "malformed":
              return undefined;
          }
        }),
      ).pipe(
        Effect.catch(() =>
          Effect.fail(
            new WorkerClaimError({
              message: "Worker retention could not be verified.",
              remediation: "Check the worker record and retention mark, then retry.",
            }),
          ),
        ),
      ),
    ).pipe(
      Effect.map((outcome) => (outcome === "removed" ? true : undefined)),
      Effect.catch((error) =>
        reported.includes(directory)
          ? Effect.succeed(false)
          : warnNotRemoved(
              directory,
              error._tag === "WorkerClaimError" || error._tag === "StateStoreError"
                ? error.remediation
                : undefined,
            ).pipe(Effect.as(false)),
      ),
    );
  }).pipe(Effect.map((results) => results.filter((result) => result !== undefined)));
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
    ...(yield* retireConfigUpgradeStates(paths, root)),
  ];
  for (const kind of RUN_DIRECTORY_KINDS)
    results.push(...(yield* retireRunDirectories(paths, root, kind, reportedRunDirectories)));
  // Last, and only once actionable cleanup is settled: the command cache is how `apps:gc` finds a deleted app.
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

type PrivateCopyRetirement = {
  readonly providerId?: ProviderId | undefined;
  readonly keptProviders?: ReadonlySet<string> | undefined;
};

const removePrivateCopies = Effect.fnUntraced(function* (
  { roots: { userDataRoot } }: LandoPaths,
  ownerKey: string,
  retirement: PrivateCopyRetirement,
) {
  return yield* Effect.tryPromise(() =>
    retireOwnerPrivateCopies({ userDataRoot, ownerKey }, retirement),
  ).pipe(
    Effect.catch(() => warnNotRemoved(privateMountsOwnerDir(userDataRoot, ownerKey)).pipe(Effect.as(false))),
  );
});

/** `true` once actionable owner-record cleanup is settled. */
const retireOwnerRecords = Effect.fnUntraced(function* (
  paths: LandoPaths,
  ownerKey: string,
  privateCopies: PrivateCopyRetirement = {},
) {
  const certificates = yield* removeRecord(serviceCertificatesOwnerDir(paths.certsDir, ownerKey));
  const failures = yield* forgetCredentialConvergenceFailures(ownerKey);
  const copies = yield* removePrivateCopies(paths, ownerKey, privateCopies);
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
 * may still use the rest. Providers that may still have foreign containers keep their copies in either
 * scope. `meta:sources:gc` alone removes a gone folder's include root record.
 */
export const retireAppRecords = Effect.fn("AppRecords.retire")(function* (
  ownerKey: string,
  scope: AppRecordRetirementScope,
  keepPrivateMountsFor?: ReadonlySet<ProviderId>,
) {
  const paths = yield* resolvePaths();
  // Provider directories can be case-insensitive on disk.
  const keptProviders =
    keepPrivateMountsFor === undefined
      ? undefined
      : new Set(Array.from(keepPrivateMountsFor, (id) => id.toLowerCase()));
  switch (scope.kind) {
    case "app": {
      const privateCopies = { providerId: scope.copiesOf, keptProviders };
      const ownerGone = yield* retireOwnerRecords(paths, ownerKey, privateCopies);
      let removed = false;
      for (const root of new Set(scope.roots)) {
        if (!(yield* folderIsGone(root))) continue;
        const rootKey = appIdentityKey("owner", root);
        const rootGone = rootKey === ownerKey || (yield* retireOwnerRecords(paths, rootKey, privateCopies));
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
      yield* removePrivateCopies(paths, ownerKey, { providerId: scope.providerId, keptProviders });
      return false;
    default:
      return scope satisfies never;
  }
});
