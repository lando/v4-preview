import { lstat, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isPathWithin } from "@lando/paths";
import { LandoInUseError, causeMessage, isErrnoCode } from "@lando/sdk/errors";
import { Context, Effect, Scope } from "effect";
import { acquireAdvisoryLockAt } from "./lock.ts";

const SharedUseRoots = Context.Reference<ReadonlySet<string>>("@lando/state-store/SharedUseRoots", {
  defaultValue: () => new Set(),
});

// The sentinel stores no command input or user data. POSIX mode and inode checks
// still happen in the native primitive; Windows need not start an ACL worker.
const lockOnlyAccess = {
  enforce: () => Promise.resolve(),
  verify: () => Promise.resolve(),
};

const sentinelPath = (root: string) => join(root, "in-use.lck");

const commandInUse = () =>
  new LandoInUseError({
    reason: "command-running",
    message: "Another Lando command is running.",
    remediation:
      "Wait for another uninstall, a running Lando command, or an active MCP tool call to finish. Close any open Lando shells, then retry.",
  });

const uninstallInProgress = () =>
  new LandoInUseError({
    reason: "uninstall-running",
    message: "Lando is being uninstalled.",
    remediation: "Wait for uninstall to finish, then try again.",
  });

const lockUnavailable = (path: string, cause: unknown) =>
  new LandoInUseError({
    reason: "unavailable",
    message: `Could not acquire the uninstall lock at ${path} (${causeMessage(cause)}). Nothing was removed.`,
    remediation: "Check ownership, permissions, and filesystem support for file locking.",
  });

const acquire = (sentinel: string, mode: "shared" | "exclusive") =>
  acquireAdvisoryLockAt(sentinel, mode === "exclusive" ? "uninstall" : "command", {
    mode,
    timeoutMs: mode === "exclusive" ? 0 : 250,
    privateFileAccess: lockOnlyAccess,
    retiringParent: true,
  });

export const withLandoInUse = <A, E, R>(root: string, body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(SharedUseRoots, (roots) =>
    roots.has(root)
      ? body
      : Effect.scopedWith((scope) =>
          Effect.provideService(holdShared(root), Scope.Scope, scope).pipe(
            Effect.andThen(Effect.provideService(body, SharedUseRoots, new Set([...roots, root]))),
          ),
        ),
  );

const holdShared = (root: string) =>
  acquire(sentinelPath(root), "shared").pipe(
    Effect.catch((error) =>
      error.lockFailure === "timeout" ? Effect.fail(uninstallInProgress()) : Effect.void,
    ),
  );

export const holdLandoRuntimeInUse = holdShared;

const retireRoot = async (root: string, sentinel: string, through: string | null): Promise<void> => {
  if (process.platform === "win32") {
    try {
      await unlink(sentinel);
    } catch (cause) {
      if (isErrnoCode(cause, "EACCES") || isErrnoCode(cause, "EPERM") || isErrnoCode(cause, "EBUSY")) return; // Another opener denies delete-sharing, including between open and lock.
      if (!isErrnoCode(cause, "ENOENT")) throw cause;
    }
  }
  if (through === null) return;
  let directory = root;
  while (true) {
    try {
      await rmdir(directory);
    } catch (cause) {
      if (!isErrnoCode(cause, "ENOENT")) {
        // Filesystem failures here leave, at most, the directories already emptied by purge.
        if (cause instanceof Error && "code" in cause) return;
        throw cause;
      }
    }
    const parent = dirname(directory);
    if (parent === directory || !isPathWithin(through, parent)) return;
    directory = parent;
  }
};

export const holdExclusiveLandoUse = Effect.fnUntraced(function* (root: string) {
  if ((yield* SharedUseRoots).has(root)) return yield* commandInUse();
  const placement = yield* Effect.tryPromise({
    try: () =>
      lstat(root).catch((cause: unknown) => {
        if (isErrnoCode(cause, "ENOENT")) return undefined;
        throw cause;
      }),
    catch: (cause) => lockUnavailable(root, cause),
  });
  if (placement?.isSymbolicLink()) {
    return yield* new LandoInUseError({
      reason: "unavailable",
      message: `The data directory ${root} is a symbolic link. Nothing was removed.`,
      remediation: "Point Lando directly at the data directory, then rerun uninstall.",
    });
  }
  const sentinel = sentinelPath(root);
  let retireThrough: string | null | undefined;
  // Registered before acquisition so it runs after the kernel handle closes.
  yield* Effect.addFinalizer(() =>
    Effect.promise(() =>
      retireThrough === undefined ? Promise.resolve() : retireRoot(root, sentinel, retireThrough),
    ),
  );
  yield* acquire(sentinel, "exclusive").pipe(
    Effect.catch((error) =>
      error.lockFailure === "timeout"
        ? commandInUse()
        : lockUnavailable(error.path ?? sentinel, error.cause ?? error.message),
    ),
  );
  return {
    sentinel,
    retireDataRoot: (through: string | null = root) => {
      if (
        retireThrough === undefined ||
        (through !== null && (retireThrough === null || isPathWithin(through, retireThrough)))
      ) {
        retireThrough = through;
      }
    },
  };
});
