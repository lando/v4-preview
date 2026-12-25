import { resolveLandoRoots } from "@lando/paths";
import { StateStoreError } from "@lando/sdk/errors";
import type { LandoRoots, StateRoot } from "@lando/sdk/services";
import { Effect } from "effect";
import { type ResolvedStatePath, StatePathEscape, resolveContainedStatePath } from "./path-resolution.ts";

export {
  type ResolvedStatePath,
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

const pathError = (operation: string, path: string, cause?: unknown): StateStoreError =>
  new StateStoreError({
    reason: "path",
    operation,
    path,
    ...(cause === undefined ? {} : { cause }),
    remediation: "State paths must stay inside the resolved state root.",
  });

/**
 * Resolve `(root, namespace?, key)` to a contained absolute file path, failing
 * with {@link StateStoreError} (`reason: "path"`) if the realpath of the target
 * escapes the resolved root. `realpath` is applied to the root and to the
 * deepest existing ancestor of the target so a symlinked escape is rejected even
 * before the file exists.
 */
export const resolveStatePath = (
  root: StateRoot,
  namespace: string | undefined,
  key: string,
  operation: string,
  roots?: LandoRoots,
): Effect.Effect<ResolvedStatePath, StateStoreError> =>
  Effect.tryPromise({
    try: () => resolveContainedStatePath(baseDirForRoot(root, roots), namespace, key),
    catch: (cause) =>
      cause instanceof StatePathEscape
        ? pathError(operation, cause.path)
        : pathError(operation, baseDirForRoot(root, roots), cause),
  });
