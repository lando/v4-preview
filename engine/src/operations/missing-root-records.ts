import { basename, dirname, isAbsolute, join } from "node:path";
import { appRootFingerprint, isPathWithin } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errno";
import { AbsolutePath, AppId, ProviderId, appIdentityKey, normalizeAppSlug } from "@lando/sdk/schema";
import { FileSystem, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Result } from "effect";
import { readAppCommandIndexSource } from "../cache/command-index.ts";
import {
  type ConfigUpgradeStates,
  configUpgradeStateRemediation,
  openConfigUpgradeStates,
} from "../config-upgrade/state.ts";
import { appDataIdentityBucketSpecForKey } from "../planner/data-identity.ts";
import { readWorkerSessionRetention } from "../subsystems/detached-worker/retention.ts";
import { isOwnerOnlyRecordFile, readDetachedWorkerRecord } from "../subsystems/detached-worker/state-file.ts";
import { readWorkerRecordStateAt } from "../subsystems/host-proxy/worker-state-file.ts";
import { TerminableAgentRelayWorkerRecord } from "../subsystems/ssh-agent/worker-protocol.ts";
import type { UnreadableRootRecord } from "./missing-app-root-schema.ts";
import { provisionBucketSpecForKey } from "./worktree-provision.ts";

/**
 * Durable records keyed by an app root that no applied plan, observed resource, or
 * start journal necessarily names: host worker state, data identities, unfinished worktree seeds, and
 * config upgrade states.
 * Enumeration only reads; a record that cannot be read or cannot be attributed to a
 * root is reported, never treated as absence and never deleted by the sweep.
 */
export interface WorkerRootRecord {
  readonly root: AbsolutePath;
  readonly appId: AppId;
  readonly providerId: ProviderId | undefined;
  readonly kind: "host-proxy" | "ssh-agent" | "gpg-agent";
  readonly retained?: "held" | "unreadable";
}

export interface DataIdentityRootRecord {
  readonly root: AbsolutePath;
  readonly appId: AppId;
}

interface CommandCacheRootRecord {
  readonly root: AbsolutePath;
  readonly appId: AppId;
}

export interface ConfigUpgradeRootRecord {
  readonly root: AbsolutePath;
  /** The record names no app, so this is the folder's own name. */
  readonly appId: AppId;
  readonly states: ConfigUpgradeStates;
}

export interface RootRecordInventory {
  readonly workers: ReadonlyArray<WorkerRootRecord>;
  readonly dataIdentities: ReadonlyArray<DataIdentityRootRecord>;
  readonly configUpgrades: ReadonlyArray<ConfigUpgradeRootRecord>;
  readonly unreadable: ReadonlyArray<UnreadableRootRecord>;
  /** Records without a root cannot authorize cleanup. */
  readonly unattributable: number;
}

const unreadable = (
  path: string,
  kind: UnreadableRootRecord["kind"],
  message: string,
  advice?: string,
): UnreadableRootRecord => ({
  path,
  kind,
  message,
  remediation:
    advice ??
    (kind === "worker-state"
      ? "Start or stop the owning app so Lando rewrites its worker state, or remove the directory by hand once no worker is running. The sweep deletes nothing it cannot attribute."
      : "Restore the record from a backup or repair it with the Lando version that wrote it. The sweep deletes nothing it cannot read."),
});

const readEntries = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem;
  return yield* fs.readDir(directory).pipe(
    Effect.map((entries) => ({ entries: [...entries].sort(), failure: undefined })),
    Effect.catch((error) =>
      Effect.succeed({
        entries: [] as string[],
        failure:
          error._tag === "FileNotFoundError" || isErrnoCode(error.cause, "ENOTDIR")
            ? undefined
            : error.message,
      }),
    ),
  );
});

/** Scratch and global roots have their own lifecycles; a user-root sweep never claims them. */
const claimableRoot = Effect.fnUntraced(function* (root: string) {
  const paths = yield* PathsService;
  return root !== paths.globalAppRoot && !isPathWithin(paths.scratchDir, root);
});

const workerKindOf = (entry: string): WorkerRootRecord["kind"] =>
  entry.endsWith("-ssh-agent") ? "ssh-agent" : entry.endsWith("-gpg-agent") ? "gpg-agent" : "host-proxy";

type WorkerRecordRead =
  | { readonly kind: "absent" | "unreadable" | "unattributable" }
  | {
      readonly kind: "attributed";
      readonly root: string;
      readonly appId: string;
      readonly providerId?: string;
      readonly session: { readonly pid: number; readonly sessionId?: string };
    };

// Owners publish records atomically, so reporting reads without waiting on a live worker's lock.
// Retirement takes the lock through the owner's cleanup operation.
const readWorker = Effect.fnUntraced(function* (path: string, worker: WorkerRootRecord["kind"]) {
  if (worker === "host-proxy") {
    const state = yield* readWorkerRecordStateAt(path);
    switch (state._tag) {
      case "absent":
        return { kind: "absent" } satisfies WorkerRecordRead;
      case "malformed":
        return { kind: "unreadable" } satisfies WorkerRecordRead;
      case "legacy":
        if (state.appRoot === undefined) return { kind: "unattributable" } satisfies WorkerRecordRead;
        if (state.appRoot === null) return { kind: "unreadable" } satisfies WorkerRecordRead;
        return {
          kind: "attributed",
          root: state.appRoot,
          appId: state.record.appId,
          session: state.record,
        } satisfies WorkerRecordRead;
      case "current":
        return {
          kind: "attributed",
          root: state.record.appRoot,
          appId: state.record.appId,
          providerId: state.record.providerId,
          session: state.record,
        } satisfies WorkerRecordRead;
    }
  }
  const result = yield* readDetachedWorkerRecord(path, TerminableAgentRelayWorkerRecord).pipe(Effect.result);
  if (Result.isFailure(result)) return { kind: "unreadable" } satisfies WorkerRecordRead;
  const record = result.success;
  if (record === undefined) return { kind: "absent" } satisfies WorkerRecordRead;
  if (`${record.kind}-agent` !== worker) return { kind: "unreadable" } satisfies WorkerRecordRead;
  return {
    kind: "attributed",
    root: record.appRoot,
    appId: record.appId,
    session: record,
    ...(record.providerId === undefined ? {} : { providerId: record.providerId }),
  } satisfies WorkerRecordRead;
});

const enumerateWorkers = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem;
  const paths = yield* PathsService;
  const access = yield* PrivateFileAccessService;
  const workers: WorkerRootRecord[] = [];
  const failures: UnreadableRootRecord[] = [];
  let unattributable = 0;
  const { entries, failure } = yield* readEntries(paths.hostProxyRunRoot);
  if (failure !== undefined)
    failures.push(
      unreadable(paths.hostProxyRunRoot, "worker-state", `Worker state could not be listed: ${failure}`),
    );
  for (const entry of entries) {
    if (entry === basename(paths.tunnelRunDir)) continue;
    const directory = join(paths.hostProxyRunRoot, entry);
    const info = yield* fs.lstat(directory).pipe(Effect.result);
    if (Result.isFailure(info)) {
      if (info.failure._tag !== "FileNotFoundError" && !isErrnoCode(info.failure.cause, "ENOTDIR"))
        failures.push(unreadable(directory, "worker-state", info.failure.message, info.failure.remediation));
      continue;
    }
    if (!info.success.isDirectory || info.success.isSymbolicLink === true) continue;
    const recordPath = join(directory, "worker.json");
    const metadata = yield* fs.lstat(recordPath).pipe(Effect.result);
    if (Result.isFailure(metadata)) {
      // Stopped apps can retain container-facing run directories without a worker record.
      if (metadata.failure._tag !== "FileNotFoundError" && !isErrnoCode(metadata.failure.cause, "ENOTDIR"))
        failures.push(
          unreadable(recordPath, "worker-state", metadata.failure.message, metadata.failure.remediation),
        );
      continue;
    }
    const trusted =
      metadata.success.isFile &&
      metadata.success.isSymbolicLink !== true &&
      (yield* isOwnerOnlyRecordFile(recordPath, access));
    if (!trusted) {
      failures.push(
        unreadable(recordPath, "worker-state", "The worker record is not an owner-only regular file."),
      );
      continue;
    }
    const kind = workerKindOf(entry);
    const record: WorkerRecordRead = yield* readWorker(recordPath, kind);
    switch (record.kind) {
      case "absent":
        continue;
      case "unreadable":
        failures.push(
          unreadable(recordPath, "worker-state", "The worker record is not in a supported format."),
        );
        continue;
      case "unattributable":
        unattributable += 1;
        continue;
      case "attributed":
        break;
    }
    const { appId, root: appRoot, providerId } = record;
    if (appId.length === 0 || !isAbsolute(appRoot) || providerId === "") {
      failures.push(
        unreadable(recordPath, "worker-state", "The worker record names an invalid app identity."),
      );
      continue;
    }
    const expected =
      kind === "host-proxy"
        ? paths.hostProxyRunDir(appId, appRoot)
        : paths.agentRelayRunDir(kind === "ssh-agent" ? "ssh" : "gpg", appId, appRoot);
    if (basename(expected) !== entry) {
      failures.push(
        unreadable(
          recordPath,
          "worker-state",
          "The worker record does not belong to the directory that holds it.",
        ),
      );
      continue;
    }
    if (!(yield* claimableRoot(appRoot))) continue;
    const retention = yield* readWorkerSessionRetention(recordPath, Effect.succeed(record.session)).pipe(
      Effect.result,
    );
    if (Result.isFailure(retention))
      failures.push(unreadable(recordPath, "worker-state", "Worker retention could not be verified."));
    workers.push({
      root: AbsolutePath.make(appRoot),
      appId: AppId.make(appId),
      providerId: providerId === undefined ? undefined : ProviderId.make(providerId),
      kind,
      ...(Result.isFailure(retention)
        ? { retained: "unreadable" }
        : retention.success
          ? { retained: "held" }
          : {}),
    });
  }
  return { workers, failures, unattributable };
});

const enumerateOwnerRecords = Effect.fnUntraced(function* (kind: "data-identity" | "worktree-provision") {
  const store = yield* Effect.serviceOption(StateStore);
  const identities: DataIdentityRootRecord[] = [];
  const failures: UnreadableRootRecord[] = [];
  let unattributable = 0;
  if (Option.isNone(store)) return { identities, failures, unattributable };
  const open = (key: string) =>
    kind === "data-identity"
      ? store.value.open(appDataIdentityBucketSpecForKey(key))
      : store.value.open(provisionBucketSpecForKey(key));
  const probe = yield* open("inventory.json");
  const directory = dirname(probe.path);
  const { entries, failure } = yield* readEntries(directory);
  if (failure !== undefined)
    failures.push(unreadable(directory, "data-identity", `Cannot list ${kind} records: ${failure}`));
  for (const key of entries.filter((entry) => /^[a-f0-9]{64}\.json$/u.test(entry))) {
    const bucket = yield* open(key);
    const record = yield* bucket.get.pipe(Effect.result);
    if (Result.isFailure(record)) {
      failures.push(
        unreadable(bucket.path, "data-identity", record.failure.message, record.failure.remediation),
      );
      continue;
    }
    if (record.success === null) continue;
    const { name, appRoot } = record.success;
    if (appRoot === undefined) {
      unattributable += 1;
      continue;
    }
    if (appIdentityKey("owner", appRoot) !== key.slice(0, -".json".length)) {
      failures.push(
        unreadable(bucket.path, "data-identity", `The ${kind} record names a root it is not keyed for.`),
      );
      continue;
    }
    if (!(yield* claimableRoot(appRoot))) continue;
    identities.push({ root: appRoot, appId: AppId.make(normalizeAppSlug(name, appRoot)) });
  }
  return { identities, failures, unattributable };
});

export const enumerateDataIdentities = () => enumerateOwnerRecords("data-identity");

const enumerateConfigUpgrades = Effect.fnUntraced(function* () {
  const store = yield* Effect.serviceOption(StateStore);
  const records: ConfigUpgradeRootRecord[] = [];
  const failures: UnreadableRootRecord[] = [];
  if (Option.isNone(store)) return { records, failures };
  const bucket = yield* openConfigUpgradeStates.pipe(Effect.provideService(StateStore, store.value));
  const stored = yield* bucket.get.pipe(Effect.result);
  if (Result.isFailure(stored)) {
    const { message } = stored.failure;
    failures.push(
      unreadable(bucket.path, "config-upgrades", message, configUpgradeStateRemediation(stored.failure)),
    );
    return { records, failures };
  }
  for (const [appRoot, states] of Object.entries(stored.success ?? {})) {
    if (!isAbsolute(appRoot) || !(yield* claimableRoot(appRoot))) continue;
    const root = AbsolutePath.make(appRoot);
    records.push({
      root,
      appId: AppId.make(normalizeAppSlug(basename(root), root)),
      states,
    });
  }
  return { records, failures };
});

export const enumerateRootRecords = Effect.fn("MissingRootRecords.enumerate")(function* () {
  const workers = yield* enumerateWorkers();
  const identities = yield* enumerateDataIdentities();
  // A staged worktree has no data claim or provider record yet.
  const provisions = yield* enumerateOwnerRecords("worktree-provision");
  const configUpgrades = yield* enumerateConfigUpgrades();
  const roots = new Set(identities.identities.map(({ root }) => root));
  return {
    workers: workers.workers,
    dataIdentities: [
      ...identities.identities,
      ...provisions.identities.filter(({ root }) => !roots.has(root)),
    ],
    configUpgrades: configUpgrades.records,
    unreadable: [
      ...workers.failures,
      ...identities.failures,
      ...provisions.failures,
      ...configUpgrades.failures,
    ],
    unattributable: workers.unattributable + identities.unattributable + provisions.unattributable,
  } satisfies RootRecordInventory;
});

/**
 * App roots named by a command cache, which any command run in an app folder writes and a destroy
 * keeps with that folder. A damaged cache is skipped, not reported. `only` reads one root's caches.
 */
export const enumerateCommandCaches = Effect.fnUntraced(function* (only?: AbsolutePath) {
  const paths = yield* PathsService;
  const directory = dirname(paths.appCacheDir("app", paths.globalAppRoot));
  const listed = yield* readEntries(directory);
  const entries =
    only === undefined
      ? listed.entries
      : listed.entries.filter((entry) => entry.endsWith(`-${appRootFingerprint(only)}`));
  const payloads = yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.tryPromise(() => Bun.file(join(directory, entry, "commands.bin")).bytes()).pipe(
        Effect.map((bytes) => ({ entry, payload: readAppCommandIndexSource(bytes) })),
        Effect.catch(() => Effect.succeed({ entry, payload: null })),
      ),
    { concurrency: 32 },
  );
  const caches: CommandCacheRootRecord[] = [];
  for (const { entry, payload } of payloads) {
    if (payload === null) continue;
    const root = AbsolutePath.make(dirname(payload.sourceFile));
    if (!isAbsolute(root) || !entry.endsWith(`-${appRootFingerprint(root)}`)) continue;
    if (!(yield* claimableRoot(root))) continue;
    caches.push({
      root,
      appId: AppId.make(normalizeAppSlug(payload.appName, root)),
    });
  }
  return caches;
});

export const workerRecordsForRoot = Effect.fnUntraced(function* (root: AbsolutePath) {
  const { workers } = yield* enumerateWorkers();
  return workers.filter((worker) => worker.root === root);
});
