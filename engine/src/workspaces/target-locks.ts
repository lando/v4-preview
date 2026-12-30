import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { advisoryLockContended } from "@lando/state-store/lock-probe";
import { resolveStatePath } from "@lando/state-store/paths";
import { withRetainedOperationLock } from "@lando/state-store/service";
import { Effect } from "effect";
import { makeWorkspaceTransients } from "./transients.ts";

const workspaceKey = (id: string) => `workspace-${id}`;
const repositoryKey = (commonDir: string) => `repo-${sha256Hex(commonDir)}`;

export const makeTargetLocks = (store: StateStoreShape, bucketPath: string) => {
  const transients = makeWorkspaceTransients(dirname(bucketPath));
  const root = dirname(dirname(bucketPath));
  const namespace = "operation-locks";
  const directory = join(root, namespace);
  const existingSentinel = Effect.fnUntraced(function* (key: string) {
    const parent = yield* Effect.try({
      try: () => lstatSync(directory, { throwIfNoEntry: false }),
      catch: (cause) =>
        new StateStoreError({
          reason: "path",
          operation: "probe",
          path: directory,
          cause,
          remediation: "Check the operation-locks directory on this installation.",
        }),
    });
    if (parent === undefined) return undefined;
    // A redirected namespace cannot prove the lock is available.
    if (!parent.isDirectory() || parent.isSymbolicLink()) return false;
    const { file } = yield* resolveStatePath(
      { path: AbsolutePath.make(root) },
      namespace,
      key,
      "probe",
      undefined,
      "lock",
    );
    return `${file}${ADVISORY_LOCK_SUFFIX}`;
  });
  const contended = Effect.fnUntraced(function* (key: string, mode: "shared" | "exclusive") {
    const sentinel = yield* existingSentinel(key);
    return typeof sentinel === "string" ? yield* advisoryLockContended(sentinel, mode) : sentinel === false;
  });
  const tryLock = <A, E, R>(key: string, mode: "shared" | "exclusive", body: Effect.Effect<A, E, R>) =>
    store.withLock(key, Effect.exit(body), { mode, timeoutMs: 0 }).pipe(
      Effect.asSome,
      Effect.catchTag("StateStoreError", (error) =>
        error.reason === "lock" && error.lockFailure === "timeout" ? Effect.succeedNone : Effect.fail(error),
      ),
    );
  return {
    transients,
    workspace: <A, E, R>(id: string, mode: "shared" | "exclusive", body: Effect.Effect<A, E, R>) =>
      tryLock(workspaceKey(id), mode, body),
    reconciliationContended: (id: string) => contended(workspaceKey(id), "exclusive"),
    repositoryReadContended: (commonDir: string) => contended(repositoryKey(commonDir), "shared"),
    repositorySentinel: (commonDir: string): Effect.Effect<string | undefined, StateStoreError> =>
      existingSentinel(repositoryKey(commonDir)).pipe(
        Effect.map((path) => (typeof path === "string" ? path : undefined)),
      ),
    repository: <A, E, R>(commonDir: string, mode: "shared" | "exclusive", body: Effect.Effect<A, E, R>) => {
      const key = repositoryKey(commonDir);
      return mode === "exclusive"
        ? withRetainedOperationLock(store, key, body)
        : store.withLock(key, body, { mode, wait: "operation" });
    },
    tryRepositoryRead: <A, E, R>(commonDir: string, body: Effect.Effect<A, E, R>) =>
      tryLock(repositoryKey(commonDir), "shared", body),
  };
};
export type TargetLocks = ReturnType<typeof makeTargetLocks>;
