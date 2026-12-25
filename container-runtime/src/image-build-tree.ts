import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createSourceTreeDigest, sha256Hex } from "@lando/sdk/digest";
import type {
  ArtifactBuildContextFile,
  ArtifactBuildContextTree,
  ArtifactBuildRequest,
  ServiceBuildAcquisition,
} from "@lando/sdk/services";
import type { BuildContextEntry } from "./build-context.ts";

const MAX_BYTES = 128 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export const treeArchivePath = (contextName: string) => `.lando-trees/${contextName}/`;
export const fileArchivePath = (contextName: string) => `.lando-files/${contextName}`;

/** A realized file plus the in-image mode its acquisition declared. */
export interface VerifiedBuildFile extends ArtifactBuildContextFile {
  readonly executable: boolean;
}

export const imageTarget = (acquisition: ServiceBuildAcquisition): string => {
  switch (acquisition.kind) {
    case "npm":
    case "git":
      return acquisition.destination;
    case "file":
      return acquisition.path;
    default: {
      const exhaustive: never = acquisition;
      return exhaustive;
    }
  }
};

/** Pairs each declared acquisition with exactly one realized input of the same name and image target. */
export const matchRealizedInputs = (
  acquisitions: ReadonlyArray<ServiceBuildAcquisition>,
  realized: Pick<ArtifactBuildRequest, "contextTrees" | "contextFiles">,
) => {
  const trees = realized.contextTrees ?? [];
  const files = realized.contextFiles ?? [];
  const treesByName = new Map(trees.map((tree) => [tree.contextName, tree]));
  const filesByName = new Map(files.map((file) => [file.contextName, file]));
  const verifiedFiles: VerifiedBuildFile[] = [];
  for (const acquisition of acquisitions) {
    switch (acquisition.kind) {
      case "npm":
      case "git":
        if (treesByName.get(acquisition.contextName)?.destination !== acquisition.destination)
          return undefined;
        break;
      case "file": {
        const file = filesByName.get(acquisition.contextName);
        if (file?.path !== acquisition.path || file.sha256 !== acquisition.sha256) return undefined;
        verifiedFiles.push({ ...file, executable: acquisition.executable });
        break;
      }
      default: {
        const exhaustive: never = acquisition;
        return exhaustive;
      }
    }
  }
  return treesByName.size === trees.length &&
    filesByName.size === files.length &&
    trees.length + files.length === acquisitions.length
    ? { trees, files: verifiedFiles }
    : undefined;
};

/** Reads one regular file without following a link at its final component, within the byte budget. */
const readRegularFile = async (path: string, budget: { remaining: number }) => {
  await using handle = await open(path, OPEN_FLAGS);
  const opened = await handle.stat();
  if (!opened.isFile() || opened.size > budget.remaining)
    throw new RangeError("Build context byte limit exceeded.");
  const content = Buffer.alloc(opened.size);
  let offset = 0;
  while (offset < content.length) {
    const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
    if (bytesRead === 0) throw new TypeError("Build context file changed while reading.");
    offset += bytesRead;
  }
  budget.remaining -= content.length;
  return { content, executable: (opened.mode & 0o111) !== 0 };
};

const packTree = async (
  tree: ArtifactBuildContextTree,
  budget: { remaining: number },
  entries: BuildContextEntry[],
) => {
  const prefix = treeArchivePath(tree.contextName);
  const { root } = tree;
  if (!isAbsolute(root) || (await realpath(root)) !== root || !(await lstat(root)).isDirectory()) {
    throw new TypeError("Invalid verified build context root.");
  }
  const digest = createSourceTreeDigest();
  const walk = async (directory: string, parent: string): Promise<void> => {
    if ((await realpath(directory)) !== directory) throw new TypeError("Linked build context directory.");
    const names: string[] = [];
    for await (const entry of await opendir(directory)) {
      names.push(entry.name);
      if (names.length + entries.length >= MAX_ENTRIES)
        throw new RangeError("Build context entry limit exceeded.");
    }
    for (const name of names.sort()) {
      const relative = parent + name;
      const archived = prefix + relative;
      if (
        !/^[a-z0-9._@+ -]+$/iu.test(name) ||
        name === "." ||
        name === ".." ||
        Buffer.byteLength(archived) > 240 ||
        Buffer.byteLength(name) > 99 ||
        entries.length >= MAX_ENTRIES
      ) {
        throw new TypeError("Invalid or oversized build context entry.");
      }
      const path = join(directory, name);
      const stat = await lstat(path);
      if (stat.isDirectory()) {
        digest.entry(relative, "dir", false, new Uint8Array());
        entries.push({ kind: "directory", name: `${archived}/`, mode: 0o755 });
        await walk(path, `${relative}/`);
        continue;
      }
      if (!stat.isFile() || (await realpath(path)) !== path)
        throw new TypeError("Build context must contain only regular files and directories.");
      const { content, executable } = await readRegularFile(path, budget);
      digest.entry(relative, "file", executable, content);
      entries.push({ kind: "file", name: archived, mode: executable ? 0o755 : 0o644, content });
    }
  };
  entries.push({ kind: "directory", name: prefix, mode: 0o755 });
  await walk(root, "");
  if (digest.hex() !== tree.digest)
    throw new TypeError(`Build context digest mismatch for ${tree.contextName}.`);
};

const packFile = async (
  file: VerifiedBuildFile,
  budget: { remaining: number },
): Promise<BuildContextEntry> => {
  const { source } = file;
  if (!isAbsolute(source) || (await realpath(source)) !== source || !(await lstat(source)).isFile()) {
    throw new TypeError(`Invalid verified build file for ${file.contextName}.`);
  }
  const { content } = await readRegularFile(source, budget);
  if (sha256Hex(content) !== file.sha256)
    throw new TypeError(`Build file SHA-256 mismatch for ${file.contextName}.`);
  return {
    kind: "file",
    name: fileArchivePath(file.contextName),
    mode: file.executable ? 0o755 : 0o644,
    content,
  };
};

export const packVerifiedBuildInputs = async (inputs: {
  readonly trees: readonly ArtifactBuildContextTree[];
  readonly files: readonly VerifiedBuildFile[];
}) => {
  const entries: BuildContextEntry[] = [];
  const budget = { remaining: MAX_BYTES };
  for (const tree of inputs.trees) await packTree(tree, budget, entries);
  for (const file of inputs.files) entries.push(await packFile(file, budget));
  return entries;
};
