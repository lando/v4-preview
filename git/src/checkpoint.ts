import { type Stats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import * as git from "isomorphic-git";

export interface CaptureCheckpointOptions {
  readonly root: string;
  /** An existing, owner-only, run-owned directory outside the project. */
  readonly gitdir: string;
  readonly managedPaths: readonly string[];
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
  signal,
}: CaptureCheckpointOptions) => {
  signal?.throwIfAborted();
  const hasProject = await exists(root);
  const project = hasProject ? await fs.realpath(root) : root;
  const store = await fs.realpath(gitdir);
  if (!isAbsolute(project) || inside(project, store) || inside(store, project))
    throw new Error("Checkpoint storage must be outside the project.");
  if ((await fs.lstat(gitdir)).isSymbolicLink() || !(await fs.stat(store)).isDirectory())
    throw new Error("Checkpoint storage must be a run-owned directory.");
  if (managedPaths.some((path) => !validProjectPath(path)))
    throw new Error("Invalid managed checkpoint path.");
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

  // Use explicit metadata location even when reading ignore rules.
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
        return fs.writeFile(path, data, { mode: 0o600 });
      },
      mkdir: async (path: string) => {
        await assertStorePath(path);
        return fs.mkdir(path, { mode: 0o700 });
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
  const ignoreFs = {
    promises: {
      ...fs,
      readFile: async (path: string, encoding?: BufferEncoding) => {
        if (inside(project, path) && (await exists(path))) await assertUnredirected(path);
        return encoding === undefined ? fs.readFile(path) : fs.readFile(path, encoding);
      },
    },
  };
  const walk = async (parent: string): Promise<string> => {
    signal?.throwIfAborted();
    const directory = parent === "" ? project : join(project, ...parent.split("/"));
    await assertUnredirected(directory);
    const before = await fs.lstat(directory);
    if (!before.isDirectory()) throw new Error("Checkpoint directory changed while capturing.");
    const children = (await fs.readdir(directory)).sort();
    const tree: git.TreeObject = [];
    for (const name of children) {
      signal?.throwIfAborted();
      const path = parent === "" ? name : `${parent}/${name}`;
      if (name.toLowerCase() === ".git") continue;
      if (!validProjectPath(path)) throw new Error("Invalid project path while capturing a checkpoint.");
      const absolute = join(directory, name);
      const entry = await fs.lstat(absolute);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        excluded.push(path);
        continue;
      }
      const ignored =
        !managed.has(path) &&
        (await git.isIgnored({ fs: ignoreFs, gitdir: store, dir: project, filepath: path }));
      if (ignored && (!entry.isDirectory() || !managedParents.has(path))) {
        excluded.push(path);
        continue;
      }
      if (entry.isDirectory()) {
        if (await exists(join(absolute, ".git"))) {
          excluded.push(path);
          continue;
        }
        const oid = await walk(path);
        tree.push({ mode: "040000", type: "tree", path: name, oid });
      } else {
        const blob = await readRegular(absolute, entry);
        signal?.throwIfAborted();
        const oid = await git.writeBlob({ ...gitFs, blob });
        modes[path] = entry.mode & 0o7777;
        tree.push({ mode: entry.mode & 0o111 ? "100755" : "100644", type: "blob", path: name, oid });
      }
    }
    if (!sameContent(before, await fs.lstat(directory)))
      throw new Error("Checkpoint directory changed while capturing.");
    await assertUnredirected(directory);
    if (parent !== "") {
      modes[parent] = before.mode & 0o7777;
      if (children.length === 0) emptyDirectories.push(parent);
    }
    signal?.throwIfAborted();
    return git.writeTree({ ...gitFs, tree });
  };

  const ref = hasProject ? await walk("") : await git.writeTree({ ...gitFs, tree: [] });
  if (!hasProject && (await exists(root)))
    throw new Error("Checkpoint destination appeared while capturing.");
  signal?.throwIfAborted();
  return { checkpoint: { ref, modes, emptyDirectories }, excluded };
};
