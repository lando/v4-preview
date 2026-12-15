import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { Effect, type Scope } from "effect";

/** Candidate output bytes keyed by path relative to the app root, with the host separator. */
export type CandidateFiles = ReadonlyMap<string, Uint8Array>;

export type MountedEntry =
  | { readonly kind: "file"; readonly bytes: Uint8Array }
  | { readonly kind: "directory"; readonly names: readonly string[] }
  | { readonly kind: "missing" };

// Each root is a fresh path that never exists on disk, so a read the mount does not answer
// finds nothing instead of a file an existing destination holds.
const mounts = new Map<string, CandidateFiles>();

/**
 * Serve `files` as the whole app root for the scope: Landofile readers answer reads below the
 * returned root from these bytes only. Nothing is written.
 */
export const mountCandidateFiles = (files: CandidateFiles): Effect.Effect<string, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const root = join(tmpdir(), `lando-candidate-${randomUUID()}`);
      // Preparation keys destinations with the host separator; lookups use `/`. Only the host
      // separator is one: a POSIX filename may contain a literal backslash.
      mounts.set(root, new Map([...files].map(([path, bytes]) => [path.split(sep).join("/"), bytes])));
      return root;
    }),
    (root) => Effect.sync(() => mounts.delete(root)),
  );

/** What a mounted root holds at `path`, or undefined when no mount covers it. */
export const mountedEntry = (path: string): MountedEntry | undefined => {
  for (const [root, files] of mounts) {
    const rel = relative(root, path);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    const key = rel.split(sep).join("/");
    const bytes = key === "" ? undefined : files.get(key);
    if (bytes !== undefined) return { kind: "file", bytes };
    const prefix = key === "" ? "" : `${key}/`;
    const names = new Set<string>();
    for (const file of files.keys()) {
      if (file.startsWith(prefix)) names.add(file.slice(prefix.length).split("/")[0] ?? "");
    }
    return names.size === 0 && key !== "" ? { kind: "missing" } : { kind: "directory", names: [...names] };
  }
  return undefined;
};

/** The error a disk read reports for an absent path, for readers that branch on `code`. */
export const mountedMissing = (path: string): Error =>
  Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT", path });

/** Bytes of a mounted file; undefined when no mount covers `path`; throws ENOENT for anything else. */
export const mountedFileBytes = (path: string): Uint8Array | undefined => {
  const entry = mountedEntry(path);
  if (entry === undefined) return undefined;
  if (entry.kind === "file") return entry.bytes.slice();
  throw mountedMissing(path);
};

/** Whether `path` is the root of a mounted candidate, or below one. */
export const isMountedCandidate = (path: string): boolean => mountedEntry(path) !== undefined;
