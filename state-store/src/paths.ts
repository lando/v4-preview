import { resolveLandoRoots } from "@lando/paths";
import { StateStoreError } from "@lando/sdk/errors";
import type { LandoRoots, StateRoot } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  type ResolvedStatePath,
  StatePathEscape,
  type StatePathKind,
  resolveContainedStatePath,
} from "./path-resolution.ts";

export {
  type ResolvedStatePath,
  type StatePathKind,
  findRealpathAncestor,
  realpathOrDeepestExisting,
} from "./path-resolution.ts";

const baseDirForRoot = (root: StateRoot, roots?: LandoRoots): string => {
  if (typeof root === "object") {
    return "app" in root ? root.app : root.path;
  }
  const resolvedRoots = roots ?? resolveLandoRoots();
  switch (root) {
    case "userData":
      return resolvedRoots.userDataRoot;
    case "userCache":
      return resolvedRoots.userCacheRoot;
    case "userConf":
      return resolvedRoots.userConfRoot;
  }
};

const pathError = (operation: string, path: string, cause?: unknown, detail?: string): StateStoreError =>
  new StateStoreError({
    reason: "path",
    operation,
    path,
    ...(detail === undefined ? {} : { message: detail }),
    ...(cause === undefined ? {} : { cause }),
    remediation:
      detail === undefined
        ? "State paths must stay inside the resolved state root."
        : `${detail} Use a shorter single-segment key inside the resolved state root.`,
  });

/**
 * Resolve `(root, namespace?, key)` to a contained absolute file path, failing
 * with {@link StateStoreError} (`reason: "path"`) if the key or namespace is
 * invalid, exceeds filename limits, collides with `.lck` sentinels, or escapes
 * the resolved root.
 */
export const resolveStatePath = (
  root: StateRoot,
  namespace: string | undefined,
  key: string,
  operation: string,
  roots?: LandoRoots,
  kind: StatePathKind = "bucket",
): Effect.Effect<ResolvedStatePath, StateStoreError> =>
  Effect.tryPromise({
    try: () => resolveContainedStatePath(baseDirForRoot(root, roots), namespace, key, kind),
    catch: (cause) =>
      cause instanceof StatePathEscape
        ? pathError(operation, cause.path, undefined, cause.detail)
        : pathError(operation, baseDirForRoot(root, roots), cause),
  });
