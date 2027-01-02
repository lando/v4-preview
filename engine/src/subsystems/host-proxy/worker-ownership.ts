import { readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { RootOverrides } from "@lando/paths";
import { makeLandoPaths, sanitizeAppName } from "@lando/paths";
import { UninstallProtectedPathError, causeMessage, isErrnoCode } from "@lando/sdk/errors";
import type { AppRef } from "@lando/sdk/schema";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Cause, Effect, Schema } from "effect";
import { type WorkerClaim, changeWorkerClaim, withDetachedWorkerLock } from "../detached-worker/claim.ts";
import { isWorkerSessionRetained } from "../detached-worker/retention.ts";
import { isOwnerOnlyRecordFile } from "../detached-worker/state-file.ts";
import { removeHostProxyRunDirectory, resetHostProxyRunDirectory } from "./run-directory.ts";
import { terminateControlRecord } from "./worker-control.ts";
import {
  readLegacyWorkerRecordAt,
  readWorkerRecordAt,
  readWorkerRecordStateAt,
  withWorkerRecordLock,
  workerStatePath,
} from "./worker-state-file.ts";

interface TerminateHostProxyWorkerOptions {
  readonly paths?: RootOverrides;
  readonly terminateProcess?: (pid: number, signal: NodeJS.Signals) => Promise<void>;
  readonly privateFileAccess: PrivateFileAccess;
  readonly preserveRetained?: boolean;
}

type TerminateOwnershipResult = "terminated" | "absent" | "preserved";

/**
 * Retiring the app's host-proxy removes the whole run directory. Stopping the app or replacing its
 * worker resets it instead and keeps the container-facing directory with its generation: stopped
 * containers start again in place and running ones reach the successor's session, both without
 * being recreated.
 */
type RunDirRemoval = "retire" | "reset";

const removeRunDir = (
  app: Pick<AppRef, "id" | "root">,
  options: Pick<TerminateHostProxyWorkerOptions, "paths" | "privateFileAccess">,
  removal: RunDirRemoval,
): Effect.Effect<void> => {
  const runDir = dirname(workerStatePath(app, options.paths));
  const remove = removal === "retire" ? removeHostProxyRunDirectory : resetHostProxyRunDirectory;
  return Effect.promise(() => remove(runDir, options.privateFileAccess));
};

const removeHostProxyClaim = Effect.fnUntraced(function* (
  claim: WorkerClaim,
  app: Pick<AppRef, "id" | "root">,
  options: TerminateHostProxyWorkerOptions,
  removal: RunDirRemoval,
) {
  if (options.preserveRetained) {
    const state = yield* readWorkerRecordStateAt(claim.path);
    if (
      state._tag !== "absent" &&
      (yield* isWorkerSessionRetained(claim.path, "record" in state ? state.record : undefined))
    )
      return "preserved" as const;
  }
  return yield* isOwnerOnlyRecordFile(claim.path, options.privateFileAccess).pipe(
    Effect.flatMap((trusted) =>
      trusted ? readWorkerRecordStateAt(claim.path) : Effect.succeed({ _tag: "malformed" as const }),
    ),
    Effect.flatMap((state) => {
      const reap = changeWorkerClaim(claim, "reap-stale", removeRunDir(app, options, removal)).pipe(
        Effect.as("absent" as const),
      );
      switch (state._tag) {
        case "absent":
        case "malformed":
          return reap;
        case "current":
        case "legacy": {
          const root = state._tag === "current" ? state.record.appRoot : state.appRoot;
          if (state.record.appId !== app.id || (root !== undefined && root !== app.root)) return reap;
          return terminateControlRecord(
            state.record,
            { ...options, claim },
            removeRunDir(app, options, removal),
          ).pipe(Effect.as("terminated" as const));
        }
        default: {
          const exhaustive: never = state;
          return exhaustive;
        }
      }
    }),
  );
});

/** Replaces whatever worker the held claim names; the caller already owns the record lock. */
export const replaceExistingHostProxyWorker = (
  claim: WorkerClaim,
  app: Pick<AppRef, "id" | "root">,
  options: TerminateHostProxyWorkerOptions,
) => removeHostProxyClaim(claim, app, options, "reset").pipe(Effect.asVoid);

export const terminateOwnedHostProxyWorker = (
  app: Pick<AppRef, "id" | "root">,
  options: TerminateHostProxyWorkerOptions,
): Effect.Effect<TerminateOwnershipResult | "retained"> =>
  withWorkerRecordLock(
    app,
    options.paths,
    (claim) => removeHostProxyClaim(claim, app, options, "retire"),
    options.privateFileAccess,
  ).pipe(
    Effect.catch(() => Effect.succeed("retained" as const)),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed("retained" as const),
    ),
  );

/** Stops the app's worker and resets its run directory, keeping the container-facing directory. */
export const stopOwnedHostProxyWorker = (
  app: Pick<AppRef, "id" | "root">,
  options: TerminateHostProxyWorkerOptions,
): Effect.Effect<TerminateOwnershipResult> =>
  withWorkerRecordLock(
    app,
    options.paths,
    (claim) => removeHostProxyClaim(claim, app, options, "reset"),
    options.privateFileAccess,
  ).pipe(Effect.catch(() => Effect.succeed("absent" as const)));

export const removeOwnedHostProxyWorkerState = (
  app: Pick<AppRef, "id" | "root">,
  paths: RootOverrides | undefined,
  options: Omit<TerminateHostProxyWorkerOptions, "paths">,
): Effect.Effect<void, never> =>
  terminateOwnedHostProxyWorker(app, { ...options, ...(paths === undefined ? {} : { paths }) }).pipe(
    Effect.asVoid,
  );

const WorkerSweepFailure = Schema.Struct({ path: Schema.String, detail: Schema.String });
type WorkerSweepFailure = typeof WorkerSweepFailure.Type;

class HostProxyWorkerSweepError extends Schema.TaggedError<HostProxyWorkerSweepError>()(
  "HostProxyWorkerSweepError",
  {
    message: Schema.String,
    failures: Schema.NonEmptyArray(WorkerSweepFailure),
    remediation: Schema.String,
  },
) {}

const sweepError = (failures: readonly [WorkerSweepFailure, ...WorkerSweepFailure[]]) =>
  new HostProxyWorkerSweepError({
    message: `Host-proxy cleanup failed: ${failures.map(({ path, detail }) => `${path}: ${detail}`).join("; ")}`,
    failures,
    remediation: "Resolve the listed host-proxy cleanup failures, then retry.",
  });

export const terminateOwnedHostProxyWorkersInRoot = Effect.fnUntraced(function* (
  userDataRoot: string,
  options: Omit<TerminateHostProxyWorkerOptions, "paths"> & {
    readonly removeDir?: (path: string) => Promise<void>;
  },
): Effect.fn.Return<void, HostProxyWorkerSweepError> {
  const paths = makeLandoPaths({ userDataRoot });
  const removeDir = (dir: string) =>
    Effect.promise(() => removeHostProxyRunDirectory(dir, options.privateFileAccess, options.removeDir));
  const entries = yield* Effect.tryPromise({
    try: () => readdir(paths.hostProxyRunRoot, { withFileTypes: true }),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      isErrnoCode(cause, "ENOENT")
        ? Effect.succeed([])
        : Effect.fail(sweepError([{ path: paths.hostProxyRunRoot, detail: causeMessage(cause) }])),
    ),
  );
  const failures: WorkerSweepFailure[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = resolve(paths.hostProxyRunRoot, entry.name);
    if (
      entry.name.endsWith("-ssh-agent") ||
      entry.name.endsWith("-gpg-agent") ||
      runDir === resolve(paths.tunnelRunDir)
    )
      continue;
    const recordPath = resolve(runDir, "worker.json");
    yield* withDetachedWorkerLock(
      {
        path: recordPath,
        label: "host-proxy-worker",
        paths: { userDataRoot },
        privateFileAccess: options.privateFileAccess,
      },
      Effect.fnUntraced(function* (claim) {
        if (!(yield* isOwnerOnlyRecordFile(recordPath, options.privateFileAccess))) {
          yield* changeWorkerClaim(claim, "reap-stale", removeDir(runDir));
          return;
        }
        const record = yield* readWorkerRecordAt(recordPath);
        if (record === undefined) {
          const legacyRecord = yield* readLegacyWorkerRecordAt(recordPath);
          if (legacyRecord === undefined) return;
          const state = yield* readWorkerRecordStateAt(recordPath);
          if (state._tag !== "legacy" || state.appRoot === null) return;
          const legacyDir =
            state.appRoot === undefined
              ? resolve(paths.hostProxyRunRoot, sanitizeAppName(legacyRecord.appId))
              : resolve(paths.hostProxyRunDir(legacyRecord.appId, state.appRoot));
          if (legacyDir !== runDir) return;
          yield* terminateControlRecord(legacyRecord, { ...options, claim }, removeDir(legacyDir));
          return;
        }
        if (resolve(paths.hostProxyRunDir(record.appId, record.appRoot)) !== runDir) return;
        yield* terminateControlRecord(record, { ...options, claim }, removeDir(runDir));
      }),
    ).pipe(
      Effect.orDie,
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        // Uninstall stops every later removal when it sees this refusal.
        if (error instanceof UninstallProtectedPathError || Cause.hasInterrupts(cause))
          return Effect.failCause(cause);
        return Effect.sync(() => {
          failures.push({ path: runDir, detail: causeMessage(error) });
        });
      }),
    );
  }
  const [first, ...rest] = failures;
  if (first !== undefined) return yield* Effect.fail(sweepError([first, ...rest]));
});
