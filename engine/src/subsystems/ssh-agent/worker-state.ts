import { readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RootOverrides } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { SshAgentTransportError, UninstallProtectedPathError, errnoCode } from "@lando/sdk/errors";
import { runProbe } from "@lando/sdk/probe";
import type { AgentSocketKind, AppRef } from "@lando/sdk/schema";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Duration, Effect, Option } from "effect";
import { type WorkerClaim, changeWorkerClaim, withDetachedWorkerLock } from "../detached-worker/claim.ts";
import { terminateWorker } from "../detached-worker/lifecycle.ts";
import { clearWorkerRetention, isWorkerSessionRetained } from "../detached-worker/retention.ts";
import {
  isOwnerOnlyRecordFile,
  readDetachedWorkerRecord,
  writeDetachedWorkerRecord,
} from "../detached-worker/state-file.ts";
import {
  AGENT_RELAY_DIRECTORY_MODE,
  AGENT_RELAY_KEYRING_DIRECTORY,
  AGENT_RELAY_SOCKET_DIRECTORY,
  ensureAgentRelayRunRoot,
  sshAgentSessionPaths,
} from "./session.ts";
import {
  AgentRelayWorkerRecord,
  type TerminableAgentRelayWorkerIdentity,
  TerminableAgentRelayWorkerRecord,
  identifyAgentRelayWorker,
} from "./worker-protocol.ts";

export interface AgentRelayWorkerStateOptions {
  readonly paths?: RootOverrides;
  readonly kind: AgentSocketKind;
  readonly privateFileAccess: PrivateFileAccess;
}
export interface TerminateAgentRelayWorkerOptions extends AgentRelayWorkerStateOptions {
  readonly preserveRetained?: boolean;
  readonly removeDir?: (path: string) => Promise<void>;
  readonly identify?: (
    record: TerminableAgentRelayWorkerRecord,
  ) => Promise<TerminableAgentRelayWorkerIdentity>;
  readonly isAlive?: (pid: number) => boolean;
  readonly terminateProcess?: (pid: number, signal: NodeJS.Signals) => Promise<void>;
}
export type AgentRelayCleanupIntent = "stop" | "retire";

const stateError = (cause: unknown) =>
  cause instanceof SshAgentTransportError
    ? cause
    : new SshAgentTransportError({
        message: "Unable to safely manage the agent relay worker.",
        stage: "worker",
        remediation: "Inspect the app's relay worker state and stop its owning session before retrying.",
      });
const recordPath = (app: Pick<AppRef, "id" | "root">, options: AgentRelayWorkerStateOptions) =>
  sshAgentSessionPaths(app, options.paths, options.kind).recordPath;

export const readAgentRelayWorkerRecord = (
  app: Pick<AppRef, "id" | "root">,
  options: AgentRelayWorkerStateOptions,
) => readDetachedWorkerRecord(recordPath(app, options), AgentRelayWorkerRecord).pipe(mapFailures(stateError));
/** Publishes the record under a claim the caller already holds. */
export const publishAgentRelayWorkerRecord = (
  claim: WorkerClaim,
  options: AgentRelayWorkerStateOptions,
  record: AgentRelayWorkerRecord,
) =>
  writeDetachedWorkerRecord(
    claim,
    {
      schema: AgentRelayWorkerRecord,
      privateFileAccess: options.privateFileAccess,
      directoryMode: AGENT_RELAY_DIRECTORY_MODE,
    },
    record,
  ).pipe(
    mapFailures(stateError),
    Effect.andThen(
      Effect.tryPromise({
        try: () => ensureAgentRelayRunRoot(dirname(claim.path)),
        catch: stateError,
      }),
    ),
  );
export const writeAgentRelayWorkerRecord = (
  app: Pick<AppRef, "id" | "root">,
  options: AgentRelayWorkerStateOptions,
  record: AgentRelayWorkerRecord,
) => withAgentRelayWorkerLock(app, options, (claim) => publishAgentRelayWorkerRecord(claim, options, record));
export const withAgentRelayWorkerLock = <A, E>(
  app: Pick<AppRef, "id" | "root">,
  options: AgentRelayWorkerStateOptions,
  body: (claim: WorkerClaim) => Effect.Effect<A, E>,
) =>
  withDetachedWorkerLock(
    {
      path: recordPath(app, options),
      label: "agent-relay-worker",
      paths: options.paths,
      privateFileAccess: options.privateFileAccess,
    },
    body,
  ).pipe(mapFailures(stateError));

export const agentRelayWorkerProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ESRCH") return false;
    throw cause;
  }
};

/** Replaces whatever worker the held claim names; the caller already owns the record lock. */
export const replaceAgentRelayWorkerClaim = Effect.fnUntraced(function* (
  claim: WorkerClaim,
  app: Pick<AppRef, "id" | "root">,
  options: TerminateAgentRelayWorkerOptions,
) {
  const record = yield* readDetachedWorkerRecord(
    recordPath(app, options),
    TerminableAgentRelayWorkerRecord,
  ).pipe(mapFailures(stateError));
  const paths = sshAgentSessionPaths(app, options.paths, options.kind);
  const remove = Effect.tryPromise({
    try: async () => {
      if (record !== undefined) await rm(join(paths.socketDir, record.socketName), { force: true });
      await rm(paths.recordPath, { force: true });
      await clearWorkerRetention(paths.recordPath);
    },
    catch: stateError,
  });
  if (record === undefined) {
    yield* changeWorkerClaim(claim, "reap-stale", remove).pipe(mapFailures(stateError));
    return false;
  }
  const alive = options.isAlive ?? agentRelayWorkerProcessAlive;
  yield* terminateWorker({
    claim,
    owned: Effect.gen(function* () {
      yield* registerAgentRelayControlToken(record.controlToken);
      if (record.appId !== app.id || record.appRoot !== app.root || record.kind !== options.kind)
        return yield* Effect.fail(stateError("Worker record belongs to another app."));
      if (!(yield* isOwnerOnlyRecordFile(recordPath(app, options), options.privateFileAccess)))
        return yield* Effect.fail(stateError("Worker record is not private and owned by this user."));
      if (yield* Effect.try({ try: () => alive(record.pid), catch: stateError })) {
        const identity = yield* Effect.tryPromise({
          try: () => (options.identify ?? identifyAgentRelayWorker)(record),
          catch: stateError,
        });
        if (
          identity.pid !== record.pid ||
          identity.sessionId !== record.sessionId ||
          identity.appId !== app.id ||
          identity.appRoot !== app.root ||
          identity.kind !== options.kind ||
          identity.protocolVersion !== record.protocolVersion ||
          (record.protocolVersion === 2 && identity.configDigest !== record.configDigest)
        )
          return yield* Effect.fail(stateError("Live worker identity differs from its record."));
        return true;
      }
      return false;
    }),
    shutdown: Effect.gen(function* () {
      const terminate =
        options.terminateProcess ??
        (async (pid: number, signal: NodeJS.Signals) => {
          process.kill(pid, signal);
        });
      yield* Effect.tryPromise({ try: () => terminate(record.pid, "SIGTERM"), catch: stateError });
      const exited = yield* runProbe(
        {
          id: "agent-relay-worker-exit",
          policy: { maxAttempts: 25, delay: Duration.millis(200), timeout: Duration.millis(5_000) },
          classify: { success: (value) => (value === false ? "green" : "red"), failure: () => "red" },
        },
        Effect.try({ try: () => alive(record.pid), catch: stateError }),
      ).pipe(mapFailures(stateError));
      if (exited.outcome !== "green")
        return yield* Effect.fail(
          stateError("Worker did not exit after termination; its state was retained."),
        );
    }),
    remove,
  }).pipe(mapFailures(stateError));
  return true;
});

export const replaceExistingAgentRelayWorker = (
  app: Pick<AppRef, "id" | "root">,
  options: TerminateAgentRelayWorkerOptions,
) => withAgentRelayWorkerLock(app, options, (claim) => replaceAgentRelayWorkerClaim(claim, app, options));

const entriesOf = (directory: string) =>
  readdir(directory).catch((cause: unknown) => {
    if (errnoCode(cause) === "ENOENT" || errnoCode(cause) === "ENOTDIR") return [];
    throw cause;
  });

/** Removes a relay's sockets and records but not the directories containers bind. */
const emptyRelayDirectory = async (stateDir: string): Promise<void> => {
  const bound: ReadonlyArray<string> = [AGENT_RELAY_SOCKET_DIRECTORY, AGENT_RELAY_KEYRING_DIRECTORY];
  for (const entry of await entriesOf(stateDir))
    if (!bound.includes(entry)) await rm(join(stateDir, entry), { recursive: true, force: true });
  const socketDir = join(stateDir, AGENT_RELAY_SOCKET_DIRECTORY);
  for (const entry of await entriesOf(socketDir))
    await rm(join(socketDir, entry), { recursive: true, force: true });
};

/**
 * Terminates the claimed worker; the caller holds the lock. `stop` keeps the directories the app's
 * stopped containers bind, so they can be read and start again: an empty one, and the public
 * keyring. `retire` removes the whole state directory.
 */
export const disposeAgentRelayWorker = Effect.fnUntraced(function* (
  claim: WorkerClaim,
  app: Pick<AppRef, "id" | "root">,
  options: TerminateAgentRelayWorkerOptions,
  intent: AgentRelayCleanupIntent,
) {
  if (options.preserveRetained) {
    const record = yield* readDetachedWorkerRecord(claim.path, TerminableAgentRelayWorkerRecord).pipe(
      mapFailures(stateError),
    );
    if (record !== undefined && (yield* isWorkerSessionRetained(claim.path, record))) return false;
  }
  const retired = yield* replaceAgentRelayWorkerClaim(claim, app, options);
  const dir = dirname(claim.path);
  yield* changeWorkerClaim(
    claim,
    "remove",
    Effect.tryPromise({
      try: () =>
        intent === "stop"
          ? emptyRelayDirectory(dir)
          : (options.removeDir?.(dir) ?? rm(dir, { recursive: true, force: true })),
      catch: (cause) => {
        // A purge refusal must not become a best-effort cleanup failure.
        if (cause instanceof UninstallProtectedPathError) throw cause;
        return stateError(cause);
      },
    }),
  ).pipe(mapFailures(stateError));
  return retired;
});

export const terminateOwnedAgentRelayWorker = (
  app: Pick<AppRef, "id" | "root">,
  options: TerminateAgentRelayWorkerOptions,
  intent: AgentRelayCleanupIntent = "retire",
) => withAgentRelayWorkerLock(app, options, (claim) => disposeAgentRelayWorker(claim, app, options, intent));

export const registerAgentRelayControlToken = Effect.fnUntraced(function* (token: string) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isSome(redaction)) yield* redaction.value.registerValues([token]);
});
