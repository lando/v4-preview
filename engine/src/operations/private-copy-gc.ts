import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  isPrivateCopyStagingName,
  parsePrivateCopyKey,
  privateCopyDirectory,
  privateCopyKey,
} from "@lando/container-runtime/private-copy-store";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath } from "@lando/sdk/schema";
import {
  FileSystem,
  PathsService,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { resolveStatePath } from "@lando/state-store/paths";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Clock, Effect, Result, Schema } from "effect";

/**
 * A copy a start just claimed is unreferenced until its plan is applied, so a
 * sweep only offers copies nothing has published or repaired for this long.
 * Publication stamps the copy directory; see the private copy store.
 */
export const PRIVATE_COPY_GRACE_MS = 60 * 60 * 1000;

export const PrivateCopyScan = Schema.Struct({
  status: Schema.Literals(["scanned", "failed"]),
  /** Eligible copy keys: unreferenced, past the grace period, and holding only known entries. */
  copies: Schema.Array(Schema.String),
  /** Eligible staging entries, relative to the copy directory. */
  staging: Schema.Array(Schema.String),
  totalBytes: Schema.optionalKey(Schema.Number),
  referenced: Schema.Number,
  recent: Schema.Number,
  unknown: Schema.Number,
  message: Schema.optionalKey(Schema.String),
  errorTag: Schema.optionalKey(Schema.String),
});
export type PrivateCopyScan = typeof PrivateCopyScan.Type;

export const PrivateCopyOutcome = Schema.Struct({
  entry: Schema.String,
  outcome: Schema.Literals(["removed", "kept", "failed"]),
  reason: Schema.optionalKey(Schema.String),
});
export type PrivateCopyOutcome = typeof PrivateCopyOutcome.Type;

interface ScannedEntry {
  readonly entry: string;
  readonly mtimeMs: number;
  readonly bytes: number;
}

interface PrivateCopyInventory {
  readonly scan: PrivateCopyScan;
  readonly copies: ReadonlyArray<ScannedEntry>;
  readonly staging: ReadonlyArray<ScannedEntry>;
}

const failedScan = (message: string, errorTag?: string): PrivateCopyInventory => ({
  scan: {
    status: "failed",
    copies: [],
    staging: [],
    referenced: 0,
    recent: 0,
    unknown: 0,
    message,
    ...(errorTag === undefined ? {} : { errorTag }),
  },
  copies: [],
  staging: [],
});

const isStagingName = isPrivateCopyStagingName;

/** Stream a bind source's digest; a non-regular source fails instead of hanging the sweep. */
const hashBindSource = (source: string) =>
  Effect.tryPromise({
    try: async () => {
      const { createHash } = await import("node:crypto");
      const { createReadStream } = await import("node:fs");
      const { stat } = await import("node:fs/promises");
      if (!(await stat(source)).isFile()) throw new Error(`not a regular file: ${source}`);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(source)) hash.update(chunk as Uint8Array);
      return hash.digest("hex");
    },
    catch: (cause) => cause,
  });

/**
 * Every copy key an applied plan or an observed container still needs. Inline
 * mounts name their content in the plan; a file-mode bind names its source
 * file, whose current bytes are the copy a start would bind. Any inventory
 * that cannot be read fails the whole reference set closed.
 */
const referencedKeys = Effect.fnUntraced(function* (snapshots: ReadonlyArray<ProviderRuntimeSnapshot>) {
  const registry = yield* RuntimeProviderRegistry;
  const paths = yield* PathsService;
  const directory = privateCopyDirectory(paths.roots.userDataRoot);
  const keys = new Set<string>();
  const providerIds = yield* registry.list.pipe(Effect.result);
  if (Result.isFailure(providerIds))
    return yield* Effect.fail({
      message: `Private file copies were not offered because providers could not be listed: ${providerIds.failure.message}`,
      errorTag: providerIds.failure._tag,
    });
  for (const providerId of providerIds.success) {
    const inventory = yield* registry.appliedStateInventory(providerId).pipe(Effect.result);
    if (Result.isFailure(inventory))
      return yield* Effect.fail({
        message: `Private file copies were not offered because ${providerId}'s applied state could not be read: ${inventory.failure.message}`,
        errorTag: inventory.failure._tag,
      });
    if (inventory.success.unreadable.length > 0)
      return yield* Effect.fail({
        message: `Private file copies were not offered because ${providerId} has ${inventory.success.unreadable.length} unreadable applied-state record(s) that may reference them.`,
        errorTag: undefined,
      });
    for (const plan of inventory.success.plans) {
      for (const service of Object.values(plan.services)) {
        for (const mount of service.mounts) {
          if (mount.type === "inline") {
            keys.add(privateCopyKey(sha256Hex(mount.content), mount.mode));
          } else if (mount.type === "bind" && mount.fileMode !== undefined) {
            const recorded = parsePrivateCopyKey(basename(dirname(mount.source)));
            if (dirname(dirname(mount.source)) === directory && recorded !== undefined) {
              keys.add(basename(dirname(mount.source)));
              continue;
            }
            const digest = yield* hashBindSource(mount.source).pipe(Effect.result);
            if (Result.isFailure(digest))
              return yield* Effect.fail({
                message: `Private file copies were not offered because the file-mode bind source ${mount.source} for ${plan.id}/${service.name} could not be read, so its copy cannot be identified.`,
                errorTag: undefined,
              });
            keys.add(privateCopyKey(digest.success, mount.fileMode));
          }
        }
      }
    }
  }
  for (const snapshot of snapshots) {
    for (const service of snapshot.services) {
      if (service.mounts?.status === "unknown")
        return yield* Effect.fail({
          message: `Private file copies were not offered because mount evidence for ${service.app}/${service.service} on ${snapshot.providerId} is unavailable, so a container referencing a copy cannot be ruled out.`,
          errorTag: undefined,
        });
      if (service.mounts?.status !== "present") continue;
      for (const mount of service.mounts.mounts) {
        if (mount.source === undefined) continue;
        const key = basename(dirname(mount.source));
        if (dirname(dirname(mount.source)) === directory && parsePrivateCopyKey(key) !== undefined)
          keys.add(key);
      }
    }
  }
  return keys;
});

const scanInventory = Effect.fnUntraced(function* (snapshots: ReadonlyArray<ProviderRuntimeSnapshot>) {
  const fs = yield* FileSystem;
  const paths = yield* PathsService;
  const directory = privateCopyDirectory(paths.roots.userDataRoot);
  const references = yield* referencedKeys(snapshots).pipe(Effect.result);
  if (Result.isFailure(references))
    return failedScan(references.failure.message, references.failure.errorTag);
  const entries = yield* fs.readDir(directory).pipe(
    Effect.map((names) => ({ names: [...names].sort(), failure: undefined })),
    Effect.catch((error) =>
      Effect.succeed({
        names: [] as string[],
        failure:
          error._tag === "FileNotFoundError" ||
          (typeof error.cause === "object" &&
            error.cause !== null &&
            "code" in error.cause &&
            error.cause.code === "ENOTDIR")
            ? undefined
            : error,
      }),
    ),
  );
  if (entries.failure !== undefined)
    return failedScan(
      `Private file copies were not offered because ${directory} could not be listed: ${entries.failure.message}`,
      entries.failure._tag,
    );
  const now = yield* Clock.currentTimeMillis;
  const copies: ScannedEntry[] = [];
  const staging: ScannedEntry[] = [];
  let referenced = 0;
  let recent = 0;
  let unknown = 0;
  const considerStaging = Effect.fnUntraced(function* (entry: string, path: string) {
    const info = yield* fs.lstat(path).pipe(Effect.result);
    if (Result.isFailure(info) || info.success.isSymbolicLink === true) {
      unknown += 1;
      return;
    }
    if (now - info.success.mtimeMs < PRIVATE_COPY_GRACE_MS) {
      recent += 1;
      return;
    }
    staging.push({ entry, mtimeMs: info.success.mtimeMs, bytes: info.success.size });
  });
  for (const name of entries.names) {
    const path = join(directory, name);
    if (isStagingName(name)) {
      yield* considerStaging(name, path);
      continue;
    }
    if (parsePrivateCopyKey(name) === undefined) {
      unknown += 1;
      continue;
    }
    const info = yield* fs.lstat(path).pipe(Effect.result);
    if (Result.isFailure(info) || !info.success.isDirectory || info.success.isSymbolicLink === true) {
      unknown += 1;
      continue;
    }
    const inner = yield* fs.readDir(path).pipe(Effect.result);
    if (Result.isFailure(inner)) {
      unknown += 1;
      continue;
    }
    let bytes = 0;
    let known = true;
    let innerRecent = false;
    for (const innerName of inner.success) {
      if (innerName === name) {
        const file = yield* fs.lstat(join(path, innerName)).pipe(Effect.result);
        if (Result.isFailure(file) || !file.success.isFile) known = false;
        else bytes = file.success.size;
      } else if (isStagingName(innerName)) {
        const staged = yield* fs.lstat(join(path, innerName)).pipe(Effect.result);
        if (Result.isSuccess(staged) && now - staged.success.mtimeMs < PRIVATE_COPY_GRACE_MS)
          innerRecent = true;
        yield* considerStaging(`${name}/${innerName}`, join(path, innerName));
      } else {
        known = false;
      }
    }
    if (references.success.has(name)) {
      referenced += 1;
    } else if (!known) {
      unknown += 1;
    } else if (innerRecent || now - info.success.mtimeMs < PRIVATE_COPY_GRACE_MS) {
      recent += 1;
    } else {
      copies.push({ entry: name, mtimeMs: info.success.mtimeMs, bytes });
    }
  }
  const eligible = [...copies, ...staging];
  return {
    scan: {
      status: "scanned" as const,
      copies: copies.map((copy) => copy.entry),
      staging: staging.map((entry) => entry.entry),
      ...(eligible.length === 0
        ? {}
        : { totalBytes: eligible.reduce((total, entry) => total + entry.bytes, 0) }),
      referenced,
      recent,
      unknown,
    },
    copies,
    staging,
  } satisfies PrivateCopyInventory;
});

export const scanPrivateCopies = Effect.fn("PrivateCopyGc.scan")(function* (
  snapshots: ReadonlyArray<ProviderRuntimeSnapshot>,
) {
  return (yield* scanInventory(snapshots)).scan;
});

const withPrivateCopyLock = Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
  const paths = yield* PathsService;
  const resolved = yield* resolveStatePath(
    { path: AbsolutePath.make(paths.roots.userDataRoot) },
    undefined,
    "file-mode-mounts",
    "private-copies",
  );
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      yield* acquireAdvisoryLockAt(`${resolved.file}${ADVISORY_LOCK_SUFFIX}`, "private-copies", {
        wait: "operation",
        resource: "private file copies",
        privateFileAccess: access,
      });
      return yield* body;
    }),
  ).pipe(Effect.provide(PrivateFileAccessService.layer));
});

/**
 * Remove exactly the confirmed entries that a fresh scan still finds eligible,
 * under the sweep lock. An entry whose mtime moved since the fresh scan was
 * claimed by a start in between and is kept.
 */
export const prunePrivateCopies = Effect.fn("PrivateCopyGc.prune")(function* (
  confirmed: PrivateCopyScan,
  snapshots: ReadonlyArray<ProviderRuntimeSnapshot>,
) {
  const confirmedEntries = new Set([...confirmed.copies, ...confirmed.staging]);
  if (confirmedEntries.size === 0)
    return { scan: yield* scanPrivateCopies(snapshots), outcomes: [] as PrivateCopyOutcome[] };
  const locked = yield* withPrivateCopyLock(
    Effect.gen(function* () {
      const fs = yield* FileSystem;
      const paths = yield* PathsService;
      const directory = privateCopyDirectory(paths.roots.userDataRoot);
      const fresh = yield* scanInventory(snapshots);
      const outcomes: PrivateCopyOutcome[] = [];
      if (fresh.scan.status === "failed") {
        for (const entry of confirmedEntries)
          outcomes.push({
            entry,
            outcome: "kept",
            ...(fresh.scan.message === undefined ? {} : { reason: fresh.scan.message }),
          });
        return { scan: fresh.scan, outcomes };
      }
      const eligible = new Map([...fresh.copies, ...fresh.staging].map((entry) => [entry.entry, entry]));
      for (const entry of [...confirmedEntries].sort()) {
        const scanned = eligible.get(entry);
        if (scanned === undefined) {
          outcomes.push({
            entry,
            outcome: "kept",
            reason: "Evidence changed after confirmation; run apps:gc again.",
          });
          continue;
        }
        const segments = entry.split("/");
        const valid =
          segments.length === 1
            ? parsePrivateCopyKey(entry) !== undefined || isStagingName(entry)
            : segments.length === 2 &&
              parsePrivateCopyKey(segments[0] ?? "") !== undefined &&
              isStagingName(segments[1] ?? "");
        const path = join(directory, ...segments);
        const info = valid ? yield* fs.lstat(path).pipe(Effect.result) : undefined;
        if (
          !valid ||
          info === undefined ||
          Result.isFailure(info) ||
          info.success.isSymbolicLink === true ||
          info.success.mtimeMs !== scanned.mtimeMs
        ) {
          outcomes.push({
            entry,
            outcome: "kept",
            reason: "The entry changed after it was scanned; run apps:gc again.",
          });
          continue;
        }
        const removed = yield* Effect.tryPromise({
          try: () => rm(path, { recursive: true, force: true }),
          catch: (cause) => cause,
        }).pipe(Effect.result);
        outcomes.push(
          Result.isSuccess(removed)
            ? { entry, outcome: "removed" }
            : {
                entry,
                outcome: "failed",
                reason: removed.failure instanceof Error ? removed.failure.message : String(removed.failure),
              },
        );
      }
      const removedEntries = new Set(
        outcomes.filter((outcome) => outcome.outcome === "removed").map((outcome) => outcome.entry),
      );
      return {
        scan: {
          ...fresh.scan,
          copies: fresh.scan.copies.filter((entry) => !removedEntries.has(entry)),
          staging: fresh.scan.staging.filter((entry) => !removedEntries.has(entry)),
        },
        outcomes,
      };
    }),
  ).pipe(Effect.result);
  if (Result.isSuccess(locked)) return locked.success;
  return {
    scan: failedScan(
      `Private file copies were not removed because the sweep lock could not be taken: ${locked.failure.message}`,
      locked.failure._tag,
    ).scan,
    outcomes: [...confirmedEntries].sort().map(
      (entry): PrivateCopyOutcome => ({
        entry,
        outcome: "kept",
        reason: "The sweep lock could not be taken; run apps:gc again.",
      }),
    ),
  };
});
