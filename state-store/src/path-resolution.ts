import { realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";

export const ADVISORY_LOCK_SUFFIX = ".lck";
/** Standard single-component filename limit across ext4, APFS, and NTFS. */
export const MAX_STATE_SEGMENT_BYTES = 255;
/** `.tmp-` (5) + RFC 4122 UUID (36) appended by atomic writes. */
export const ATOMIC_TEMP_SUFFIX_BYTES = 41;
export const MAX_STATE_BUCKET_KEY_BYTES = MAX_STATE_SEGMENT_BYTES - ATOMIC_TEMP_SUFFIX_BYTES;
export const MAX_STATE_LOCK_KEY_BYTES =
  MAX_STATE_SEGMENT_BYTES - Buffer.byteLength(ADVISORY_LOCK_SUFFIX, "utf8");

export type StatePathKind = "bucket" | "lock";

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
  constructor(
    readonly path: string,
    readonly detail?: string,
  ) {
    super(detail ?? "State path escapes the resolved state root.");
  }
}

const isUnsafeSegment = (segment: string): boolean =>
  segment.length === 0 ||
  segment === "." ||
  segment === ".." ||
  segment.includes("\0") ||
  segment.includes("/") ||
  segment.includes("\\");

/** Validate single-segment identity, sentinel disjointness, and filename byte budgets synchronously. */
export const validateStatePathSegments = (
  baseDir: string,
  namespace: string | undefined,
  key: string,
  kind: StatePathKind = "bucket",
): readonly string[] => {
  const hasNamespace = namespace !== undefined && namespace !== "";
  if (isUnsafeSegment(key)) {
    throw new StatePathEscape(
      baseDir,
      "State keys must be non-empty single path segments without dot segments or NUL bytes.",
    );
  }
  if (hasNamespace && isUnsafeSegment(namespace)) {
    throw new StatePathEscape(
      baseDir,
      "State namespaces must be single path segments without dot segments or NUL bytes.",
    );
  }
  if (hasNamespace && Buffer.byteLength(namespace, "utf8") > MAX_STATE_SEGMENT_BYTES) {
    throw new StatePathEscape(
      baseDir,
      `State namespace exceeds the ${MAX_STATE_SEGMENT_BYTES}-byte filename limit.`,
    );
  }
  if (kind === "bucket") {
    if (key.toLowerCase().endsWith(ADVISORY_LOCK_SUFFIX)) {
      throw new StatePathEscape(
        baseDir,
        `Bucket key ${JSON.stringify(key)} cannot end with ${ADVISORY_LOCK_SUFFIX}, which is reserved for advisory lock sentinels.`,
      );
    }
    if (Buffer.byteLength(key, "utf8") > MAX_STATE_BUCKET_KEY_BYTES) {
      throw new StatePathEscape(
        baseDir,
        `Bucket key exceeds the ${MAX_STATE_BUCKET_KEY_BYTES}-byte limit required for atomic temp files and lock sentinels.`,
      );
    }
  } else if (Buffer.byteLength(key, "utf8") > MAX_STATE_LOCK_KEY_BYTES) {
    throw new StatePathEscape(
      baseDir,
      `Lock key exceeds the ${MAX_STATE_LOCK_KEY_BYTES}-byte limit required for lock sentinels.`,
    );
  }
  return hasNamespace ? [namespace, key] : [key];
};

/** Apply the same containment, identity, and filename-budget checks to existing and missing targets. */
export const resolveContainedStatePath = async (
  baseDir: string,
  namespace: string | undefined,
  key: string,
  kind: StatePathKind = "bucket",
): Promise<ResolvedStatePath> => {
  const hasNamespace = namespace !== undefined && namespace !== "";
  const segments = validateStatePathSegments(baseDir, namespace, key, kind);
  const rootReal = await realpathOrDeepestExisting(baseDir);
  const target = resolve(rootReal, ...segments);
  const targetReal = await realpathOrDeepestExisting(target);
  if (
    target === rootReal ||
    targetReal === rootReal ||
    !isPathWithin(rootReal, target) ||
    !isPathWithin(rootReal, targetReal) ||
    !isPathWithin(rootReal, dirname(targetReal))
  ) {
    throw new StatePathEscape(target);
  }
  if (hasNamespace) {
    const namespaceReal = await realpathOrDeepestExisting(resolve(rootReal, namespace));
    if (
      namespaceReal === rootReal ||
      !isPathWithin(rootReal, namespaceReal) ||
      targetReal === namespaceReal ||
      !isPathWithin(namespaceReal, targetReal) ||
      !isPathWithin(namespaceReal, dirname(targetReal))
    ) {
      throw new StatePathEscape(target);
    }
  }
  return { rootReal, file: target };
};
