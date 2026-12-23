import { type Stats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { inflateSync } from "node:zlib";
import * as git from "isomorphic-git";
import { type IgnoreRules, isIgnoredByRules, parseIgnoreRules } from "./ignore-rules.ts";

export interface CaptureCheckpointOptions {
  /** The canonical destination pinned by the caller. */
  readonly root: string;
  /** An existing, owner-only, run-owned directory outside the project. */
  readonly gitdir: string;
  readonly managedPaths: readonly string[];
  readonly selectedFiles?: readonly string[];
  readonly selectedEmptyDirectories?: readonly string[];
  readonly signal?: AbortSignal;
}

const inside = (root: string, path: string) => {
  const fromRoot = relative(root, path);
  return fromRoot === "" || (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`));
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await fs.lstat(path);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
};

const validProjectPath = (path: string) =>
  !/[\\:\p{Cc}\p{Cf}]/u.test(path) &&
  path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

const sameEntry = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino;
const sameContent = (left: Stats, right: Stats) =>
  sameEntry(left, right) &&
  left.mode === right.mode &&
  left.nlink === right.nlink &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.ctimeMs === right.ctimeMs;

const assertUnredirected = async (path: string) => {
  // The bundled Git library passes forward slashes even on Windows.
  if ((await fs.realpath(path)) !== normalize(path))
    throw new Error("Checkpoint path changed while capturing.");
};

const readRegular = async (path: string, expected: Stats) => {
  await assertUnredirected(path);
  const file = await fs.open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = await file.stat();
    if (!before.isFile() || !sameContent(expected, before))
      throw new Error("Checkpoint file changed before it could be read.");
    // Read at most the observed byte length; never follow a growing file.
    const bytes = Buffer.alloc(before.size);
    let at = 0;
    while (at < bytes.length) {
      const { bytesRead } = await file.read(bytes, at, bytes.length - at, at);
      if (bytesRead === 0) throw new Error("Checkpoint file changed while it was read.");
      at += bytesRead;
    }
    const after = await file.stat();
    if (!sameContent(before, after) || !sameEntry(after, await fs.lstat(path)))
      throw new Error("Checkpoint file changed while it was read.");
    await assertUnredirected(path);
    return bytes;
  } finally {
    await file.close();
  }
};

/** Store one tree in the run's private Git object store. The project is never a Git repository input. */
export const captureCheckpointTree = async ({
  root,
  gitdir,
  managedPaths,
  selectedFiles,
  selectedEmptyDirectories = [],
  signal,
}: CaptureCheckpointOptions) => {
  signal?.throwIfAborted();
  const project = normalize(root);
  const hasProject = await exists(project);
  if (hasProject) await assertUnredirected(project);
  const store = await fs.realpath(gitdir);
  if (!isAbsolute(project) || inside(project, store) || inside(store, project))
    throw new Error("Checkpoint storage must be outside the project.");
  if ((await fs.lstat(gitdir)).isSymbolicLink() || !(await fs.stat(store)).isDirectory())
    throw new Error("Checkpoint storage must be a run-owned directory.");
  if (managedPaths.some((path) => !validProjectPath(path)))
    throw new Error("Invalid managed checkpoint path.");
  const selectedDirectories = new Set(selectedEmptyDirectories);
  if (selectedFiles === undefined && selectedDirectories.size !== 0)
    throw new Error("Directory approval requires an explicit checkpoint selection.");
  const selected =
    selectedFiles === undefined ? undefined : new Set([...selectedFiles, ...selectedDirectories]);
  if (
    selected !== undefined &&
    (!hasProject ||
      managedPaths.length !== 0 ||
      selected.size === 0 ||
      [...selected].some((path) => !validProjectPath(path) || path.includes("/")))
  )
    throw new Error("Invalid checkpoint selection.");
  const managed = new Set(managedPaths);
  const managedParents = new Set<string>();
  for (const path of managed) {
    const segments = path.split("/");
    for (let count = 1; count < segments.length; count++)
      managedParents.add(segments.slice(0, count).join("/"));
  }
  const modes: Record<string, number> = Object.create(null);
  const emptyDirectories: string[] = [];
  const excluded: string[] = [];
  const writtenDirectories = new Set([store]);

  const assertStorePath = async (path: string) => {
    if (!inside(store, path)) throw new Error("Checkpoint storage write escaped its root.");
    let ancestor = path;
    while (ancestor !== store && !(await exists(ancestor))) ancestor = dirname(ancestor);
    await assertUnredirected(ancestor);
  };
  const storageFs = {
    promises: {
      ...fs,
      writeFile: async (path: string, data: string | Uint8Array) => {
        await assertStorePath(path);
        if (selected === undefined) return fs.writeFile(path, data, { mode: 0o600 });
        const handle = await fs.open(
          path,
          constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          await handle.writeFile(data);
          await handle.sync();
        } finally {
          await handle.close();
        }
        writtenDirectories.add(dirname(path));
      },
      mkdir: async (path: string) => {
        await assertStorePath(path);
        await fs.mkdir(path, { mode: 0o700 });
        writtenDirectories.add(path);
        writtenDirectories.add(dirname(path));
      },
      rename: async (from: string, to: string) => {
        await assertStorePath(from);
        await assertStorePath(to);
        return fs.rename(from, to);
      },
    },
  };
  const gitFs = { fs: storageFs, gitdir: store };
  await git.init({ ...gitFs, bare: true, defaultBranch: "main" });
  const ignoreRules = new Map<string, IgnoreRules>();
  const walk = async (parent: string, expected?: Stats): Promise<string> => {
    signal?.throwIfAborted();
    const directory = parent === "" ? project : join(project, ...parent.split("/"));
    await assertUnredirected(directory);
    const before = await fs.lstat(directory);
    if (!before.isDirectory() || (expected !== undefined && !sameContent(expected, before)))
      throw new Error("Checkpoint directory changed while capturing.");
    const children = (await fs.readdir(directory)).sort();
    if (selectedDirectories.has(parent) && children.length !== 0)
      throw new Error("Selected checkpoint directory is no longer empty.");
    const rulePath = parent === "" ? ".gitignore" : `${parent}/.gitignore`;
    const ruleFile = join(directory, ".gitignore");
    const ruleEntry = children.includes(".gitignore") ? await fs.lstat(ruleFile) : undefined;
    if (ruleEntry !== undefined) {
      await assertUnredirected(ruleFile);
      if (!ruleEntry.isFile()) throw new Error("Checkpoint ignore rules must be a regular file.");
      ignoreRules.set(rulePath, parseIgnoreRules((await readRegular(ruleFile, ruleEntry)).toString("utf8")));
    }
    const tree: git.TreeObject = [];
    for (const name of children) {
      signal?.throwIfAborted();
      const path = parent === "" ? name : `${parent}/${name}`;
      if (name.toLowerCase() === ".git") continue;
      if (selected !== undefined && !selected.has(path)) {
        excluded.push(path);
        continue;
      }
      if (!validProjectPath(path)) throw new Error("Invalid project path while capturing a checkpoint.");
      const absolute = join(directory, name);
      const entry = await fs.lstat(absolute);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        excluded.push(path);
        continue;
      }
      const ignored =
        !managed.has(path) && isIgnoredByRules(ignoreRules, entry.isDirectory() ? `${path}/` : path);
      if (ignored && (!entry.isDirectory() || !managedParents.has(path))) {
        excluded.push(path);
        continue;
      }
      const approvedDirectory = selectedDirectories.has(path);
      if (
        approvedDirectory &&
        (!entry.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o7072) !== 0o050)
      )
        throw new Error("Selected checkpoint directory is not an ordinary empty directory.");
      if (
        selected !== undefined &&
        !approvedDirectory &&
        (!entry.isFile() ||
          entry.nlink !== 1 ||
          entry.uid !== process.getuid?.() ||
          (entry.mode & 0o7777) !== 0o644)
      )
        throw new Error("Selected checkpoint file does not have ordinary file permissions.");
      if (entry.isDirectory()) {
        if (await exists(join(absolute, ".git"))) {
          excluded.push(path);
          continue;
        }
        const oid = await walk(path, approvedDirectory ? entry : undefined);
        if (approvedDirectory && !emptyDirectories.includes(path))
          throw new Error("Selected checkpoint directory is no longer empty.");
        tree.push({ mode: "040000", type: "tree", path: name, oid });
      } else {
        const blob = await readRegular(absolute, entry);
        signal?.throwIfAborted();
        const oid = await git.writeBlob({ ...gitFs, blob });
        modes[path] = entry.mode & 0o7777;
        tree.push({ mode: entry.mode & 0o111 ? "100755" : "100644", type: "blob", path: name, oid });
      }
    }
    if (ruleEntry !== undefined) {
      if (!sameContent(ruleEntry, await fs.lstat(ruleFile)))
        throw new Error("Checkpoint ignore rules changed while capturing.");
      await assertUnredirected(ruleFile);
      ignoreRules.delete(rulePath);
    }
    if (!sameContent(before, await fs.lstat(directory)))
      throw new Error("Checkpoint directory changed while capturing.");
    await assertUnredirected(directory);
    if (parent !== "") {
      modes[parent] = before.mode & 0o7777;
      if (tree.length === 0) emptyDirectories.push(parent);
    }
    signal?.throwIfAborted();
    return git.writeTree({ ...gitFs, tree });
  };

  const ref = hasProject ? await walk("") : await git.writeTree({ ...gitFs, tree: [] });
  if (!hasProject && (await exists(project)))
    throw new Error("Checkpoint destination appeared while capturing.");
  signal?.throwIfAborted();
  if (selected !== undefined && [...selected].some((path) => !Object.hasOwn(modes, path)))
    throw new Error("A selected checkpoint file was missing or excluded.");
  if (selected !== undefined) {
    for (const directory of [...writtenDirectories, dirname(store), dirname(dirname(store))].sort(
      (a, b) => b.length - a.length,
    )) {
      await assertUnredirected(directory);
      const handle = await fs.open(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }
  // Capture has no disclosure grant. Preserve that decision with the observed coverage.
  return {
    checkpoint: {
      ref,
      modes,
      emptyDirectories,
      exportScope: {
        allowed: 0 as const,
        excluded: excluded.length,
        protected: Object.keys(modes).length,
      },
    },
    excluded,
  };
};

type CheckpointMetadata = {
  readonly ref: string;
  readonly modes: Readonly<Record<string, number>>;
  readonly emptyDirectories: readonly string[];
};

type ManifestEntry =
  | { readonly kind: "directory"; readonly path: string; readonly mode: number }
  | { readonly kind: "file"; readonly path: string; readonly mode: number; readonly oid: string };

const objectId = /^[0-9a-f]{40}$/u;
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const invalidSnapshot = () => new Error("The checkpoint snapshot could not be read safely.");

type CheckpointManifestOptions = {
  readonly gitdir: string;
  readonly root: string;
  readonly checkpoint: CheckpointMetadata;
  readonly signal?: AbortSignal;
};

/**
 * Captured paths only: omissions (including children of empty trees) are not
 * worktree absence evidence. Capture stores loose objects, never refs or packs.
 */
const exportEntryLimit = 128;
const exportByteLimit = 8 * 1024 * 1024;

const readVerifiedCheckpoint = async (
  { root, gitdir, checkpoint, signal }: CheckpointManifestOptions,
  blobSizes?: Map<string, number>,
  verifiedBytes?: Map<string, Uint8Array>,
): Promise<readonly ManifestEntry[]> => {
  try {
    signal?.throwIfAborted();
    const store = normalize(gitdir);
    if (!isAbsolute(root) || !isAbsolute(store) || inside(root, store) || inside(store, root))
      throw invalidSnapshot();
    const storeInfo = await fs.lstat(store);
    if (!storeInfo.isDirectory()) throw invalidSnapshot();
    await assertUnredirected(store);
    let exportBytesRemaining = exportByteLimit;
    if (verifiedBytes !== undefined && Object.keys(checkpoint.modes).length > exportEntryLimit)
      throw invalidSnapshot();
    const readObject = async (oid: string) => {
      signal?.throwIfAborted();
      if (!objectId.test(oid)) throw invalidSnapshot();
      const path = join(store, "objects", oid.slice(0, 2), oid.slice(2));
      await assertUnredirected(dirname(path));
      const info = await fs.lstat(path);
      if (!info.isFile() || info.nlink !== 1) throw invalidSnapshot();
      if (verifiedBytes !== undefined && info.size > exportByteLimit) throw invalidSnapshot();
      const bytes = await readRegular(path, info);
      if (verifiedBytes !== undefined) {
        if (exportBytesRemaining === 0) throw invalidSnapshot();
        // Bound decompression before the Git library verifies and parses the same bytes.
        exportBytesRemaining -= inflateSync(bytes, { maxOutputLength: exportBytesRemaining }).byteLength;
      }
      // isomorphic-git synthesizes the empty tree without reading disk.
      if (
        oid === emptyTree &&
        !Buffer.from(Bun.inflateSync(bytes, { windowBits: 15 })).equals(Buffer.from("tree 0\0"))
      )
        throw invalidSnapshot();
      const deny = async () => {
        throw invalidSnapshot();
      };
      // Confine Git to these bytes; no repository discovery or object fallback.
      const object = await git.readObject({
        fs: {
          promises: {
            readFile: async (requested: string) => {
              if (normalize(requested) !== path) throw invalidSnapshot();
              return bytes;
            },
            stat: async (requested: string) => {
              if (normalize(requested) !== store) throw invalidSnapshot();
              return storeInfo;
            },
            mkdir: deny,
            readdir: deny,
            rmdir: deny,
            lstat: deny,
            unlink: deny,
            writeFile: deny,
            readlink: deny,
            symlink: deny,
          },
        },
        gitdir: store,
        oid,
        format: "parsed",
      });
      signal?.throwIfAborted();
      return object;
    };

    const modes = new Map(Object.entries(checkpoint.modes));
    const empty = new Set(checkpoint.emptyDirectories);
    if (empty.size !== checkpoint.emptyDirectories.length) throw invalidSnapshot();
    const entries: ManifestEntry[] = [];
    const walk = async (oid: string, parent: string): Promise<void> => {
      const tree = await readObject(oid);
      if (tree.type !== "tree" || tree.format !== "parsed") throw invalidSnapshot();
      if (parent !== "" && (tree.object.length === 0) !== empty.delete(parent)) throw invalidSnapshot();
      for (const entry of [...tree.object].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
        if (
          entry.path.includes("/") ||
          !validProjectPath(entry.path) ||
          !(
            (entry.type === "tree" && entry.mode === "040000") ||
            (entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"))
          )
        )
          throw invalidSnapshot();
        const path = parent === "" ? entry.path : `${parent}/${entry.path}`;
        const mode = modes.get(path);
        if (mode === undefined || !Number.isInteger(mode) || mode < 0 || mode > 0o7777)
          throw invalidSnapshot();
        // Consuming each metadata entry also rejects duplicate tree paths.
        modes.delete(path);
        if (entry.type === "tree") {
          entries.push({ kind: "directory", path, mode });
          await walk(entry.oid, path);
        } else {
          if ((mode & 0o111 ? "100755" : "100644") !== entry.mode) throw invalidSnapshot();
          const blob = await readObject(entry.oid);
          // isomorphic-git verifies the loose object's SHA against the requested OID.
          if (blob.type !== "blob" || blob.format !== "content") throw invalidSnapshot();
          blobSizes?.set(path, blob.object.byteLength);
          verifiedBytes?.set(path, blob.object);
          entries.push({ kind: "file", path, mode, oid: entry.oid });
        }
      }
    };
    await walk(checkpoint.ref, "");
    if (modes.size !== 0 || empty.size !== 0) throw invalidSnapshot();
    signal?.throwIfAborted();
    return entries;
  } catch {
    // The Git library and IO errors can carry filenames or arbitrary object bytes.
    throw invalidSnapshot();
  }
};

export const readCheckpointManifest = (options: CheckpointManifestOptions) => readVerifiedCheckpoint(options);

/** Read the bytes from the same verified object reads that establish the manifest. */
export const readCheckpointContents = async (options: CheckpointManifestOptions) => {
  const bytes = new Map<string, Uint8Array>();
  const entries = await readVerifiedCheckpoint(options, undefined, bytes);
  return entries.map((entry) => {
    const { kind, path, mode } = entry;
    if (kind === "directory") return { kind, path, mode };
    const contents = bytes.get(path);
    if (contents === undefined) throw invalidSnapshot();
    return { kind, path, mode, bytes: contents };
  });
};

type PathAssessment = {
  readonly path: string;
} & (
  | { readonly status: "already-correct" }
  | { readonly status: "conflicting"; readonly reason: "checkpoint-difference" }
  | { readonly status: "unverified"; readonly reason: "not-captured" | "unsafe-or-unreadable" }
);

/**
 * Verify retained bytes before comparing checkpoint entries. Directory results describe the
 * directory itself, not its descendants. Omitted paths are never deletion
 * candidates, even if a completed step reported creating them.
 */
export const inspectCheckpointRecovery = async (options: CheckpointManifestOptions) => {
  const blobSizes = new Map<string, number>();
  const entries = await readVerifiedCheckpoint(options, blobSizes);
  const { root, signal } = options;
  const children = new Map<string, ManifestEntry[]>();
  for (const entry of entries) {
    const parent = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/")));
    const siblings = children.get(parent) ?? [];
    siblings.push(entry);
    children.set(parent, siblings);
  }

  const paths: PathAssessment[] = [];
  const conflict = (path: string) =>
    paths.push({ path, status: "conflicting", reason: "checkpoint-difference" });
  const unsafe = (path: string) => paths.push({ path, status: "unverified", reason: "unsafe-or-unreadable" });
  const unavailable = (parent: string, report: (path: string) => void) => {
    for (const entry of children.get(parent) ?? []) {
      report(entry.path);
      if (entry.kind === "directory") unavailable(entry.path, report);
    }
  };

  const walk = async (parent: string, expected?: Stats): Promise<void> => {
    signal?.throwIfAborted();
    const absolute = parent === "" ? root : join(root, ...parent.split("/"));
    await assertUnredirected(absolute);
    const before = await fs.lstat(absolute);
    if (!before.isDirectory() || (expected !== undefined && !sameContent(before, expected)))
      throw new Error("Worktree directory changed during inspection.");
    const remaining = new Set((await fs.readdir(absolute)).sort());
    for (const entry of children.get(parent) ?? []) {
      signal?.throwIfAborted();
      const name = entry.path.slice(parent === "" ? 0 : parent.length + 1);
      if (!remaining.delete(name)) {
        conflict(entry.path);
        if (entry.kind === "directory") unavailable(entry.path, conflict);
        continue;
      }
      const path = join(absolute, name);
      const start = paths.length;
      try {
        await assertUnredirected(path);
        const info = await fs.lstat(path);
        if (
          info.isSymbolicLink() ||
          (!info.isFile() && !info.isDirectory()) ||
          (info.isFile() && info.nlink !== 1)
        )
          throw new Error("Unsafe worktree entry.");
        // A newly introduced nested repository is outside checkpoint coverage.
        if (info.isDirectory() && (await exists(join(path, ".git")))) throw new Error("Nested repository.");
        if ((entry.kind === "directory") !== info.isDirectory()) {
          conflict(entry.path);
          if (entry.kind === "directory") unavailable(entry.path, unsafe);
          continue;
        }
        // A replaced file must not force reads beyond the verified checkpoint size.
        const matches =
          (info.mode & 0o7777) === entry.mode &&
          (entry.kind === "directory" ||
            (info.size === blobSizes.get(entry.path) &&
              (await git.hashBlob({ object: await readRegular(path, info) })).oid === entry.oid));
        if (matches) paths.push({ path: entry.path, status: "already-correct" });
        else conflict(entry.path);
        if (entry.kind === "directory") await walk(entry.path, info);
      } catch {
        signal?.throwIfAborted();
        paths.length = start;
        unsafe(entry.path);
        if (entry.kind === "directory") unavailable(entry.path, unsafe);
      }
    }
    // Do not open omitted paths or enumerate their descendants.
    for (const name of remaining) {
      if (name.toLowerCase() === ".git") continue;
      paths.push({
        path: parent === "" ? name : `${parent}/${name}`,
        status: "unverified",
        reason: "not-captured",
      });
    }
    if (!sameContent(before, await fs.lstat(absolute)))
      throw new Error("Worktree changed during inspection.");
    await assertUnredirected(absolute);
  };

  try {
    await walk("");
  } catch {
    signal?.throwIfAborted();
    paths.length = 0;
    unavailable("", unsafe);
  }

  // No production template step persists a path-level receipt tied to the run
  // and checkpoint revision. Neither matching bytes nor drift establishes who
  // changed a path, so this observation cannot authorize any recovery effect.
  return {
    entries,
    assessment: { recovery: "unverified", reason: "no-run-bound-path-receipts", paths },
  } as const;
};
