import { realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";

/** Climb only when the caller reports an unresolved candidate; thrown errors propagate. */
export const findRealpathAncestor = async (
  path: string,
  tryRealpath: (candidate: string) => Promise<string | null>,
): Promise<{ readonly ancestor: string; readonly realAncestor: string } | null> => {
  let ancestor = path;
  while (true) {
    const realAncestor = await tryRealpath(ancestor);
    if (realAncestor !== null) return { ancestor, realAncestor };
    const parent = dirname(ancestor);
    if (parent === ancestor) return null;
    ancestor = parent;
  }
};

export const realpathOrDeepestExisting = async (path: string): Promise<string> => {
  const found = await findRealpathAncestor(path, (candidate) =>
    realpath(candidate).catch((cause: unknown) => {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
        return null;
      throw cause;
    }),
  );
  return found === null ? path : resolve(found.realAncestor, relative(found.ancestor, path));
};

export interface ResolvedStatePath {
  readonly rootReal: string;
  readonly file: string;
}

export class StatePathEscape extends Error {
  constructor(readonly path: string) {
    super("State path escapes the resolved state root.");
  }
}

/** Apply the same containment check to existing paths and to the deepest existing ancestor. */
export const resolveContainedStatePath = async (
  baseDir: string,
  namespace: string | undefined,
  key: string,
): Promise<ResolvedStatePath> => {
  const segments = namespace === undefined || namespace === "" ? [key] : [namespace, key];
  if (segments.some((segment) => segment.includes("/") || segment.includes("\\")))
    throw new StatePathEscape(baseDir);
  const rootReal = await realpathOrDeepestExisting(baseDir);
  const target = resolve(rootReal, ...segments);
  if (!isPathWithin(rootReal, target) || !isPathWithin(rootReal, await realpathOrDeepestExisting(target)))
    throw new StatePathEscape(target);
  return { rootReal, file: target };
};
