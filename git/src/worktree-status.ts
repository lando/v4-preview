import { readdir } from "node:fs/promises";
import { Effect } from "effect";
import {
  type Git,
  displayGitPath,
  gitBytes,
  gitFs,
  nulBytes,
  nulFields,
  optionalStat,
  pathBytes,
  utf8,
} from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
import type { Stage } from "./worktree-index.ts";
import {
  foldWorktreePath,
  readLfsFile,
  readLfsPointer,
  readWorktreePath,
  worktreePrefixes,
} from "./worktree-paths.ts";
import type { PinnedGit } from "./worktree-pin.ts";

const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

export const readStatus = Effect.fnUntraced(function* (
  git: Git,
  options: {
    readonly ignoreCase: boolean;
    readonly root: string;
    readonly entries: readonly { readonly path: string }[];
  },
) {
  const read = (strictCase: boolean) =>
    gitBytes(git, [
      ...(strictCase ? ["-c", "core.ignoreCase=false"] : []),
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--ignore-submodules=all",
      "--untracked-files=normal",
      "--ignored=traditional",
    ]).pipe(Effect.map(nulFields));
  const fields = yield* read(false);
  if (options.ignoreCase) {
    // On a case-sensitive disk an enabled ignoreCase can hide a real second file.
    const name = (field: string) => field.slice(3).replace(/\/$/u, "");
    const paths = new Set(fields.map(name));
    const hidden = new Map(
      (yield* read(true))
        .map(name)
        .filter((path) => !paths.has(path))
        .map((path) => [path, foldWorktreePath(path)] as const),
    );
    const keys = new Set(hidden.values());
    const candidates = new Map<string, string[]>();
    if (keys.size !== 0)
      for (const path of worktreePrefixes(options.entries.map(({ path }) => path))) {
        const key = foldWorktreePath(path);
        if (!keys.has(key)) continue;
        const paths = candidates.get(key);
        if (paths === undefined) candidates.set(key, [path]);
        else paths.push(path);
      }
    const statParent = (path: string) =>
      path === ""
        ? gitFs(() => optionalStat(options.root), "Could not inspect the checkout root.")
        : readWorktreePath(options.root, path);
    const ambiguous: string[] = [];
    for (const [path, key] of hidden) {
      const item = yield* readWorktreePath(options.root, path);
      let same = false;
      if (item !== undefined && item.ino !== 0n)
        for (const candidate of candidates.get(key) ?? []) {
          if (candidate === path) continue;
          const tracked = yield* readWorktreePath(options.root, candidate);
          if (tracked?.ino !== item.ino || tracked.dev !== item.dev) continue;

          // Hardlinks share a file inode even when they are distinct directory entries.
          const parent = parentPath(path);
          const trackedParent = parentPath(candidate);
          const directory = yield* statParent(parent);
          if (directory?.isDirectory() !== true || directory.ino === 0n) continue;
          const trackedDirectory = parent === trackedParent ? directory : yield* statParent(trackedParent);
          if (trackedDirectory?.ino !== directory.ino || trackedDirectory.dev !== directory.dev) continue;
          const foldedName = foldWorktreePath(candidate.slice(candidate.lastIndexOf("/") + 1));
          const directoryPath = parent === "" ? options.root : pathBytes(options.root, parent);
          const names = yield* gitFs(
            () => readdir(directoryPath, { encoding: "buffer" }),
            "Could not list the parent directory of a case-hidden checkout path.",
            "unrepresentable",
          );
          if (names.filter((entry) => foldWorktreePath(entry.toString("latin1")) === foldedName).length !== 1)
            continue;
          same = true;
          break;
        }
      if (!same) ambiguous.push(path);
    }
    if (ambiguous.length !== 0)
      return yield* repositoryError(
        "unrepresentable",
        "Git's case settings hide checkout paths.",
        ambiguous.map(displayGitPath),
      );
  }
  const changed: string[] = [];
  const untracked: string[] = [];
  const ignored: string[] = [];
  for (const field of fields) {
    const path = field.slice(3).replace(/\/$/u, "");
    switch (field.slice(0, 2)) {
      case "??":
        untracked.push(path);
        break;
      case "!!":
        ignored.push(path);
        break;
      default:
        changed.push(path);
    }
  }
  return { fields, changed, untracked, ignored };
});

export const readTrackedChanges = Effect.fnUntraced(function* (git: Git) {
  const fields = nulFields(
    yield* gitBytes(git, ["diff-files", "--raw", "-z", "--no-renames", "--ignore-submodules=all", "--"]),
  );
  const changes: { readonly path: string; readonly kind: string; readonly mode: string }[] = [];
  for (let at = 0; at < fields.length; at += 2) {
    const path = fields[at + 1];
    const [, mode, kind] = /^:[0-7]{6} ([0-7]{6}) [^\0]+ ([A-Z])$/u.exec(fields[at] ?? "") ?? [];
    if (path === undefined || mode === undefined || kind === undefined)
      return yield* repositoryError(
        "unrepresentable",
        "The checkout contains an unsupported tracked change.",
      );
    changes.push({ path, kind, mode });
  }
  return changes;
});

/** A file Lando cannot compare, because only the filter that wrote it knows what Git would record. */
export type BlockedFilter = { readonly path: string; readonly filter: string };
type FilteredChanges = {
  readonly preserved: ReadonlySet<string>;
  readonly blocked: readonly BlockedFilter[];
};

export const readSmallBlobs = Effect.fnUntraced(function* (git: Git, objects: readonly string[]) {
  const ids = [...new Set(objects)];
  const batch = (lines: readonly string[]) => `${lines.join("\n")}\n`;
  const rows = (yield* gitBytes(git, ["cat-file", "--batch-check"], { stdin: batch(ids) }))
    .toString("latin1")
    .split("\n");
  const malformed = repositoryError("git-failed", "Git returned malformed blob data.");
  if (rows.pop() !== "" || rows.length !== ids.length) return yield* malformed;
  const small = new Map<string, number>();
  for (const [at, id] of ids.entries()) {
    const row = rows[at];
    if (row === `${id} missing`) continue;
    const [name, kind, length, extra] = row?.split(" ") ?? [];
    if (name !== id || length === undefined || !/^[0-9]+$/u.test(length) || extra !== undefined)
      return yield* malformed;
    if (kind === "blob" && Number(length) <= 1024) small.set(id, Number(length));
  }
  const blobs = new Map<string, Buffer>();
  if (small.size === 0) return blobs;
  const bytes = yield* gitBytes(git, ["cat-file", "--batch"], { stdin: batch([...small.keys()]) });
  let at = 0;
  for (const [id, size] of small) {
    const header = `${id} blob ${size}\n`;
    const start = at + header.length;
    if (bytes.toString("latin1", at, start) !== header || bytes[start + size] !== 10) return yield* malformed;
    blobs.set(id, bytes.subarray(start, start + size));
    at = start + size + 1;
  }
  if (at !== bytes.length) return yield* malformed;
  return blobs;
});

export const readFilteredChanges = Effect.fnUntraced(function* (
  repo: PinnedGit,
  git: Git,
  options: { readonly entries: readonly Stage[]; readonly changed: ReadonlySet<string> },
): Effect.fn.Return<FilteredChanges, ReturnType<typeof repositoryError>> {
  const drivers = new Set<string>();
  for (const [key, program] of repo.config) {
    const [, name] = /^filter\.(.+)\.(?:clean|process)$/su.exec(key) ?? [];
    if (name !== undefined && program !== "") drivers.add(name);
  }
  const preserved = new Set<string>();
  const blocked: BlockedFilter[] = [];
  const candidates = options.entries.filter(
    ({ path, mode, stage }) => stage === "0" && mode !== "160000" && options.changed.has(path),
  );
  if (candidates.length === 0) return { preserved, blocked };
  const attributes = nulFields(
    yield* gitBytes(git, ["check-attr", "-z", "--stdin", "filter"], {
      stdin: nulBytes(candidates.map(({ path }) => path)),
    }),
  );
  const malformed = repositoryError("git-failed", "Git returned malformed filter attributes.");
  if (attributes.length !== candidates.length * 3) return yield* malformed;
  const lfs: Stage[] = [];
  for (const [at, entry] of candidates.entries()) {
    const name = attributes[at * 3 + 2];
    if (attributes[at * 3] !== entry.path || attributes[at * 3 + 1] !== "filter" || name === undefined)
      return yield* malformed;
    // The pointer proves an LFS file even without LFS on this host: a container can have downloaded it.
    if (name !== "lfs" && !drivers.has(utf8(name))) continue;
    const item = yield* readWorktreePath(repo.pin.root, entry.path);
    if (item === undefined) continue;
    if (name === "lfs" && item.isFile() && (entry.mode === "100644" || entry.mode === "100755"))
      lfs.push(entry);
    else if (drivers.has(utf8(name))) blocked.push({ path: entry.path, filter: utf8(name) });
  }
  if (lfs.length === 0) return { preserved, blocked };
  const modes = new Map((yield* readTrackedChanges(git)).map(({ path, mode }) => [path, mode]));
  const pointers = yield* readSmallBlobs(
    git,
    lfs.map(({ oid }) => oid),
  );
  for (const entry of lfs) {
    const pointer = readLfsPointer(pointers.get(entry.oid)?.toString("latin1") ?? "");
    const held = yield* readLfsFile(repo.pin.root, entry.path, pointer);
    // Git records a pointer nobody downloaded as it is.
    if (held === "pointer") continue;
    if (held === "content" && (modes.get(entry.path) ?? entry.mode) === entry.mode) preserved.add(entry.path);
    // Without LFS on this host, Git would record the downloaded content in place of its pointer.
    else if (drivers.has("lfs") || pointer !== undefined) blocked.push({ path: entry.path, filter: "lfs" });
  }
  return { preserved, blocked };
});
