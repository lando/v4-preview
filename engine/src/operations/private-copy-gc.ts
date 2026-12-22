import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { join, win32 } from "node:path";
import { unlistedAppliedPlanProvider } from "@lando/container-runtime/applied-state";
import {
  isPrivateCopyStagingName,
  parsePrivateCopyKey,
  privateCopyDirectory,
  privateCopyKey,
  withPrivateCopyLock,
} from "@lando/container-runtime/private-copy-store";
import { sha256Hex } from "@lando/sdk/digest";
import {
  FileSystem,
  PathsService,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Clock, Effect, Result, Schema } from "effect";

/**
 * A copy a start just claimed is unreferenced until its plan is applied, so a
 * sweep only offers copies nothing has published or repaired for this long.
 * Publication stamps the copy directory; see the private copy store.
 */
const PRIVATE_COPY_GRACE_MS = 60 * 60 * 1000;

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
  remediation: Schema.optionalKey(Schema.String),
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

type ReferenceFailure = {
  readonly message: string;
  readonly errorTag?: string;
  readonly remediation?: string;
};

const failedScan = (failure: ReferenceFailure): PrivateCopyInventory => ({
  scan: {
    status: "failed",
    copies: [],
    staging: [],
    referenced: 0,
    recent: 0,
    unknown: 0,
    ...failure,
  },
  copies: [],
  staging: [],
});

/** Stream a bind source's digest; a non-regular source fails instead of hanging the sweep. */
const hashBindSource = (source: string) =>
  Effect.tryPromise({
    try: async () => {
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
 * file, whose current bytes can differ from the copy a container still binds.
 */
const referencedKeys = Effect.fnUntraced(function* (snapshots: ReadonlyArray<ProviderRuntimeSnapshot>) {
  const registry = yield* RuntimeProviderRegistry;
  const paths = yield* PathsService;
  const keys = new Set<string>();
  const providerIds = yield* registry.list.pipe(Effect.result);
  if (Result.isFailure(providerIds))
    return yield* Effect.fail({
      message: `Private file copies were not offered because providers could not be listed: ${providerIds.failure.message}`,
      errorTag: providerIds.failure._tag,
    });
  const unlisted = yield* unlistedAppliedPlanProvider(providerIds.success, paths);
  if (unlisted !== undefined)
    return yield* Effect.fail({
      message: `Private file copies were not offered because ${unlisted} is not enabled and its applied state is present or could not be read.`,
      remediation: `Enable @lando/provider-${unlisted} again, then destroy any apps it still records that you no longer want.`,
    });
  for (const providerId of providerIds.success) {
    const observation = snapshots.find((snapshot) => snapshot.providerId === providerId)?.runtimeObservation;
    const inventory = yield* registry.appliedStateInventory(providerId).pipe(Effect.result);
    if (Result.isFailure(inventory))
      return yield* Effect.fail({
        message: `Private file copies were not offered because ${providerId}'s applied state could not be read: ${inventory.failure.message}`,
        errorTag: inventory.failure._tag,
      });
    if (inventory.success.unreadable.length > 0)
      return yield* Effect.fail({
        message: `Private file copies were not offered because ${providerId} has ${inventory.success.unreadable.length} unreadable applied-state record(s) that may reference them.`,
      });
    const recordedEngines = new Set(
      inventory.success.plans.flatMap((plan) =>
        plan.engineIdentity !== undefined &&
        Object.values(plan.services).some((service) =>
          service.mounts.some((mount) => mount.type === "bind" && mount.fileMode !== undefined),
        )
          ? [plan.engineIdentity.fingerprint]
          : [],
      ),
    );
    if (recordedEngines.size > 0 && (observation?.state === "running" || observation?.state === "idle")) {
      const selected = yield* registry.select(providerId).pipe(Effect.result);
      const fingerprint = Result.isSuccess(selected)
        ? selected.success.engineIdentity?.fingerprint
        : undefined;
      if (fingerprint === undefined || recordedEngines.size !== 1 || !recordedEngines.has(fingerprint))
        return yield* Effect.fail({
          message: `Private file copies were not offered because ${providerId}'s observed engine does not account for every applied file-mode bind.`,
          remediation: `Reconnect the engine that holds the recorded ${providerId} apps and retry.`,
        });
    }
    for (const plan of inventory.success.plans) {
      for (const service of Object.values(plan.services)) {
        for (const mount of service.mounts) {
          if (mount.type === "inline") {
            keys.add(privateCopyKey(sha256Hex(mount.content), mount.mode));
          } else if (mount.type === "bind" && mount.fileMode !== undefined) {
            if (observation?.state !== "running" && observation?.state !== "idle")
              return yield* Effect.fail({
                message: `Private file copies were not offered because ${providerId} was not observed and the container copy for ${mount.source} cannot be identified.`,
                remediation: `Start or reconnect ${providerId}, then run apps:gc again.`,
              });
            const digest = yield* hashBindSource(mount.source).pipe(Effect.result);
            if (Result.isSuccess(digest)) keys.add(privateCopyKey(digest.success, mount.fileMode));
            else if (observation.state !== "running")
              return yield* Effect.fail({
                message: `Private file copies were not offered because the file-mode bind source ${mount.source} for ${plan.id}/${service.name} could not be read, so its copy cannot be identified.`,
              });
          }
        }
      }
    }
  }
  for (const snapshot of snapshots) {
    for (const service of snapshot.services) {
      if (
        service.mounts?.status === "unknown" ||
        (service.containerId !== undefined && service.mounts === undefined)
      )
        return yield* Effect.fail({
          message: `Private file copies were not offered because mount evidence for ${service.app}/${service.service} on ${snapshot.providerId} is unavailable, so a container referencing a copy cannot be ruled out.`,
        });
      if (service.mounts?.status !== "present") continue;
      for (const mount of service.mounts.mounts) {
        if (mount.type !== "bind") continue;
        if (mount.source === undefined || mount.source.length === 0)
          return yield* Effect.fail({
            message: `Private file copies were not offered because ${service.app}/${service.service} on ${snapshot.providerId} has a bind with no observed source.`,
          });
        // A VM or remote daemon can report the source under a different host prefix.
        const file = win32.basename(mount.source);
        const key = win32.basename(win32.dirname(mount.source));
        if (file === key && parsePrivateCopyKey(key) !== undefined) keys.add(key);
      }
    }
  }
  return keys;
});

const scanInventory = Effect.fnUntraced(function* (snapshots: ReadonlyArray<ProviderRuntimeSnapshot>) {
  const fs = yield* FileSystem;
  const paths = yield* PathsService;
  const directory = privateCopyDirectory(paths.roots.userDataRoot);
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
    return failedScan({
      message: `Private file copies were not offered because ${directory} could not be listed: ${entries.failure.message}`,
      errorTag: entries.failure._tag,
    });
  const references = yield* (
    entries.names.length === 0 ? Effect.succeed(new Set<string>()) : referencedKeys(snapshots)
  ).pipe(Effect.result);
  if (Result.isFailure(references)) return failedScan(references.failure);
  const now = yield* Clock.currentTimeMillis;
  const copies: ScannedEntry[] = [];
  const staging: ScannedEntry[] = [];
  let referenced = 0;
  let recent = 0;
  let unknown = 0;
  const inspectStaging = Effect.fnUntraced(function* (entry: string, parent: string, name: string) {
    const path = join(parent, name);
    const info = yield* fs.lstat(path).pipe(Effect.result);
    if (
      Result.isFailure(info) ||
      info.success.isSymbolicLink === true ||
      (!info.success.isFile && (parent !== directory || !info.success.isDirectory))
    ) {
      unknown += 1;
      return { kind: "unknown" } as const;
    }
    if (now - info.success.mtimeMs < PRIVATE_COPY_GRACE_MS) {
      recent += 1;
      return { kind: "recent" } as const;
    }
    return {
      kind: "stale",
      entry: { entry, mtimeMs: info.success.mtimeMs, bytes: info.success.size },
    } as const;
  });
  for (const name of entries.names) {
    const path = join(directory, name);
    if (isPrivateCopyStagingName(name)) {
      const stage = yield* inspectStaging(name, directory, name);
      if (stage.kind === "stale") staging.push(stage.entry);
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
    const innerStaging: ScannedEntry[] = [];
    for (const innerName of inner.success) {
      if (innerName === name) {
        const file = yield* fs.lstat(join(path, innerName)).pipe(Effect.result);
        if (Result.isFailure(file) || !file.success.isFile) known = false;
        else bytes += file.success.size;
      } else if (isPrivateCopyStagingName(innerName)) {
        const staged = yield* inspectStaging(`${name}/${innerName}`, path, innerName);
        switch (staged.kind) {
          case "stale":
            innerStaging.push(staged.entry);
            break;
          case "recent":
            innerRecent = true;
            break;
          case "unknown":
            known = false;
            break;
          default:
            return staged satisfies never;
        }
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
      copies.push({
        entry: name,
        mtimeMs: info.success.mtimeMs,
        bytes: innerStaging.reduce((sum, stage) => sum + stage.bytes, bytes),
      });
      continue;
    }
    staging.push(...innerStaging);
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

/**
 * Remove exactly the confirmed entries that a fresh scan still finds eligible,
 * under the same lock used by publishers.
 */
export const prunePrivateCopies = Effect.fn("PrivateCopyGc.prune")(function* (
  confirmed: PrivateCopyScan,
  snapshots: ReadonlyArray<ProviderRuntimeSnapshot>,
) {
  const confirmedEntries = new Set([...confirmed.copies, ...confirmed.staging]);
  if (confirmedEntries.size === 0)
    return { scan: yield* scanPrivateCopies(snapshots), outcomes: [] as PrivateCopyOutcome[] };
  const paths = yield* PathsService;
  const directory = privateCopyDirectory(paths.roots.userDataRoot);
  const locked = yield* withPrivateCopyLock(
    paths.roots.userDataRoot,
    Effect.gen(function* () {
      const fs = yield* FileSystem;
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
        const path = join(directory, scanned.entry);
        const info = yield* fs.lstat(path).pipe(Effect.result);
        if (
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
        }).pipe(Effect.uninterruptible, Effect.result);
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
      const copies = fresh.copies.filter(({ entry }) => !removedEntries.has(entry));
      const staging = fresh.staging.filter(({ entry }) => !removedEntries.has(entry));
      const { totalBytes: _previousSize, ...scan } = fresh.scan;
      return {
        scan: {
          ...scan,
          copies: copies.map(({ entry }) => entry),
          staging: staging.map(({ entry }) => entry),
          ...(copies.length + staging.length === 0
            ? {}
            : { totalBytes: [...copies, ...staging].reduce((total, entry) => total + entry.bytes, 0) }),
        },
        outcomes,
      };
    }),
  ).pipe(Effect.result);
  if (Result.isSuccess(locked)) return locked.success;
  return {
    scan: failedScan({
      message: `Private file copies were not removed because the sweep lock could not be taken: ${locked.failure.message}`,
      errorTag: locked.failure._tag,
      remediation: locked.failure.remediation,
    }).scan,
    outcomes: [...confirmedEntries].sort().map(
      (entry): PrivateCopyOutcome => ({
        entry,
        outcome: "kept",
        reason: "The sweep lock could not be taken; run apps:gc again.",
      }),
    ),
  };
});
