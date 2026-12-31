import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import { lockPathMayBeDisappearing } from "./native-lock.ts";
import { ADVISORY_LOCK_SUFFIX } from "./path-resolution.ts";

export type LockLocation = { readonly path: string; readonly kind: "sentinel" | "target" };

const reopenDuringRetirement = async <A>(action: () => Promise<A>, allowRetry: boolean): Promise<A> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (cause) {
      if (!allowRetry || attempt >= 3 || !lockPathMayBeDisappearing(cause)) throw cause;
      await Bun.sleep(5);
    }
  }
};

const makeParent = (parent: string) => mkdir(parent, { recursive: true, mode: 0o755 });

export const recreateLockParent = (lockPath: string, retiringParent: boolean) =>
  reopenDuringRetirement(() => makeParent(dirname(lockPath)), retiringParent);

export const resolveLockPath = (
  location: LockLocation,
  retiringParent: boolean,
  error: (path: string, cause: unknown) => StateStoreError,
) => {
  const sentinel = location.kind === "sentinel" ? location.path : `${location.path}${ADVISORY_LOCK_SUFFIX}`;
  return Effect.tryPromise({
    try: async () => {
      if (location.kind === "target") {
        // Resolve the target, never the sentinel itself: symlink sentinels must still be rejected.
        try {
          return `${await realpath(location.path)}${ADVISORY_LOCK_SUFFIX}`;
        } catch (cause) {
          if (!isErrnoCode(cause, "ENOENT")) throw cause;
        }
      }
      const parent = dirname(sentinel);
      return reopenDuringRetirement(async () => {
        await makeParent(parent);
        return join(await realpath(parent), basename(sentinel));
      }, retiringParent);
    },
    catch: (cause) => error(isErrnoCode(cause, "ELOOP") ? dirname(sentinel) : sentinel, cause),
  });
};
