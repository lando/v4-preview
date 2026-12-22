import { basename, dirname, join } from "node:path";
import { isPathWithin } from "@lando/paths";
import { AbsolutePath, AppId, ProviderId, appIdentityKey, normalizeAppSlug } from "@lando/sdk/schema";
import { FileSystem, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Result } from "effect";
import { appDataIdentityBucketSpecForKey } from "../planner/data-identity.ts";
import { isOwnerOnlyRecordFile } from "../subsystems/detached-worker/state-file.ts";
import type { UnreadableRootRecord } from "./missing-app-root-schema.ts";

/**
 * Durable records keyed by an app root that no applied plan, observed resource, or
 * start journal necessarily names: host worker state and the data-identity record.
 * Enumeration only reads; a record that cannot be read or cannot be attributed to a
 * root is reported, never treated as absence and never deleted by the sweep.
 */
export interface WorkerRootRecord {
  readonly root: AbsolutePath;
  readonly appId: AppId;
  readonly providerId: ProviderId | undefined;
  readonly kind: "host-proxy" | "ssh-agent" | "gpg-agent";
}

export interface DataIdentityRootRecord {
  readonly root: AbsolutePath;
  readonly appId: AppId;
}

export interface RootRecordInventory {
  readonly workers: ReadonlyArray<WorkerRootRecord>;
  readonly dataIdentities: ReadonlyArray<DataIdentityRootRecord>;
  readonly unreadable: ReadonlyArray<UnreadableRootRecord>;
  /** Records with no recorded root (written before roots were recorded); they prove nothing. */
  readonly unattributable: number;
}

const unreadable = (
  path: string,
  kind: UnreadableRootRecord["kind"],
  message: string,
): UnreadableRootRecord => ({
  path,
  kind,
  message,
  remediation:
    kind === "worker-state"
      ? "Start or stop the owning app so Lando rewrites its worker state, or remove the directory by hand once no worker is running. The sweep deletes nothing it cannot attribute."
      : "Restore the record from a backup or repair it with the Lando version that wrote it. The sweep deletes nothing it cannot read.",
});

const missingDirectory = (error: { readonly _tag: string; readonly cause?: unknown }): boolean =>
  error._tag === "FileNotFoundError" ||
  (typeof error.cause === "object" &&
    error.cause !== null &&
    "code" in error.cause &&
    error.cause.code === "ENOTDIR");

const readEntries = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem;
  return yield* fs.readDir(directory).pipe(
    Effect.map((entries) => ({ entries: [...entries].sort(), failure: undefined })),
    Effect.catch((error) =>
      Effect.succeed({
        entries: [] as string[],
        failure: missingDirectory(error) ? undefined : error.message,
      }),
    ),
  );
});

/** Scratch and global roots have their own lifecycles; a user-root sweep never claims them. */
const claimableRoot = Effect.fnUntraced(function* (root: string) {
  const paths = yield* PathsService;
  return root !== paths.globalAppRoot && !isPathWithin(paths.scratchDir, root);
});

const stringField = (value: unknown, field: string): string | undefined => {
  if (typeof value !== "object" || value === null || !(field in value)) return undefined;
  const fieldValue = (value as Record<string, unknown>)[field];
  return typeof fieldValue === "string" && fieldValue.length > 0 ? fieldValue : undefined;
};

const workerKindOf = (entry: string): WorkerRootRecord["kind"] =>
  entry.endsWith("-ssh-agent") ? "ssh-agent" : entry.endsWith("-gpg-agent") ? "gpg-agent" : "host-proxy";

const enumerateWorkers = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem;
  const paths = yield* PathsService;
  const access = yield* Effect.serviceOption(PrivateFileAccessService);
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
    if (Result.isFailure(info) || !info.success.isDirectory || info.success.isSymbolicLink === true) continue;
    const recordPath = join(directory, "worker.json");
    const present = yield* fs.exists(recordPath).pipe(Effect.result);
    if (Result.isFailure(present)) {
      failures.push(unreadable(recordPath, "worker-state", present.failure.message));
      continue;
    }
    // A run directory without a record (a stopped app keeps its container-facing
    // directory) names no root, so it is left exactly as it is.
    if (!present.success) continue;
    const trusted = Option.isSome(access)
      ? yield* isOwnerOnlyRecordFile(recordPath, access.value)
      : yield* fs.lstat(recordPath).pipe(
          Effect.map(
            (stat) =>
              stat.isFile &&
              stat.isSymbolicLink !== true &&
              (paths.platform === "win32" || ((stat.mode ?? 0o777) & 0o077) === 0),
          ),
          Effect.catch(() => Effect.succeed(false)),
        );
    if (!trusted) {
      failures.push(
        unreadable(recordPath, "worker-state", "The worker record is not an owner-only regular file."),
      );
      continue;
    }
    const text = yield* fs.readFile(recordPath).pipe(Effect.result);
    if (Result.isFailure(text)) {
      failures.push(unreadable(recordPath, "worker-state", text.failure.message));
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.success);
    } catch {
      failures.push(unreadable(recordPath, "worker-state", "The worker record is not readable JSON."));
      continue;
    }
    const appId = stringField(parsed, "appId");
    const appRoot = stringField(parsed, "appRoot");
    if (appId === undefined) {
      failures.push(unreadable(recordPath, "worker-state", "The worker record names no app."));
      continue;
    }
    if (appRoot === undefined) {
      unattributable += 1;
      continue;
    }
    const kind = workerKindOf(entry);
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
    const providerId = kind === "host-proxy" ? stringField(parsed, "providerId") : undefined;
    workers.push({
      root: AbsolutePath.make(appRoot),
      appId: AppId.make(appId),
      providerId: providerId === undefined ? undefined : ProviderId.make(providerId),
      kind,
    });
  }
  return { workers, failures, unattributable };
});

const enumerateDataIdentities = Effect.fnUntraced(function* () {
  const store = yield* Effect.serviceOption(StateStore);
  const identities: DataIdentityRootRecord[] = [];
  const failures: UnreadableRootRecord[] = [];
  let unattributable = 0;
  if (Option.isNone(store)) return { identities, failures, unattributable };
  const probe = yield* store.value.open(appDataIdentityBucketSpecForKey("inventory.json"));
  const directory = dirname(probe.path);
  const { entries, failure } = yield* readEntries(directory);
  if (failure !== undefined)
    failures.push(
      unreadable(directory, "data-identity", `Data-identity records could not be listed: ${failure}`),
    );
  for (const key of entries.filter((entry) => /^[a-f0-9]{64}\.json$/u.test(entry))) {
    const bucket = yield* store.value.open(appDataIdentityBucketSpecForKey(key));
    const record = yield* bucket.get.pipe(Effect.result);
    if (Result.isFailure(record)) {
      failures.push(unreadable(bucket.path, "data-identity", record.failure.message));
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
        unreadable(
          bucket.path,
          "data-identity",
          "The data-identity record names a root it is not keyed for.",
        ),
      );
      continue;
    }
    if (!(yield* claimableRoot(appRoot))) continue;
    identities.push({ root: appRoot, appId: AppId.make(normalizeAppSlug(name, appRoot)) });
  }
  return { identities, failures, unattributable };
});

export const enumerateRootRecords = Effect.fn("MissingRootRecords.enumerate")(function* () {
  const workers = yield* enumerateWorkers();
  const identities = yield* enumerateDataIdentities();
  return {
    workers: workers.workers,
    dataIdentities: identities.identities,
    unreadable: [...workers.failures, ...identities.failures],
    unattributable: workers.unattributable + identities.unattributable,
  } satisfies RootRecordInventory;
});

/** Worker records naming one root, for teardown that must clean state no plan describes. */
export const workerRecordsForRoot = Effect.fnUntraced(function* (root: AbsolutePath) {
  const { workers } = yield* enumerateWorkers();
  return workers.filter((worker) => worker.root === root);
});
