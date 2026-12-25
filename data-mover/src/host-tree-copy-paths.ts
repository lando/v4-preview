import { type BigIntStats, chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isPathWithin } from "@lando/paths";
import { DataTransferError, errnoCode, safeFileIoError } from "@lando/sdk/errors";

export type CopyPaths = {
  readonly source: string;
  readonly destination: string;
};

export type CopyDirectory = CopyPaths & {
  readonly sourceInfo: BigIntStats;
  readonly destinationInfo: BigIntStats;
};

const pathContext = (paths: CopyPaths) => ({
  fromEndpoint: `hostPath:${paths.source}`,
  toEndpoint: `hostPath:${paths.destination}`,
  operation: "copy-host-tree",
});

export const copyPathError = (
  paths: CopyPaths,
  message: string,
  remediation = "Choose readable source and writable destination paths without conflicting entries, then retry.",
) =>
  new DataTransferError({
    ...pathContext(paths),
    message,
    remediation,
  });

export const locateCopyError = (
  paths: CopyPaths,
  cause: unknown,
  operation: "read" | "persist" = "persist",
): DataTransferError => {
  if (cause instanceof DataTransferError) return cause;
  const failure = safeFileIoError(operation, operation === "read" ? paths.source : paths.destination, cause);
  return new DataTransferError({
    ...pathContext(paths),
    message: "Failed to copy host directory entry.",
    remediation: failure.remediation,
    cause: failure,
  });
};

export const sameInode = (left: BigIntStats, right: BigIntStats) =>
  left.dev === right.dev && left.ino === right.ino;

export const readSource = <A>(paths: CopyPaths, lookup: () => A): A => {
  try {
    return lookup();
  } catch (cause) {
    throw locateCopyError(paths, cause, "read");
  }
};

export const verifySourceDirectory = (paths: CopyPaths, sourceInfo: BigIntStats) => {
  const from = readSource(paths, () => lstatSync(paths.source, { bigint: true, throwIfNoEntry: false }));
  if (!from?.isDirectory() || !sameInode(from, sourceInfo) || from.ctimeNs !== sourceInfo.ctimeNs) {
    throw copyPathError(paths, "The source directory changed during the copy.");
  }
};

export const verifyDestinationDirectory = (paths: CopyPaths, destinationInfo: BigIntStats) => {
  const to = lstatSync(paths.destination, { bigint: true, throwIfNoEntry: false });
  if (!to?.isDirectory() || !sameInode(to, destinationInfo)) {
    throw copyPathError(paths, "The destination directory changed during the copy.");
  }
};

export const verifyDirectory = (directory: CopyDirectory) => {
  try {
    verifySourceDirectory(directory, directory.sourceInfo);
    verifyDestinationDirectory(directory, directory.destinationInfo);
  } catch (cause) {
    throw locateCopyError(directory, cause);
  }
};

export const matchingEntry = (paths: CopyPaths, names: ReadonlySet<string>, name: string) => {
  if (names.has(name)) return lstatSync(paths.destination, { bigint: true });
  if (names.size !== 0 && lstatSync(paths.destination, { throwIfNoEntry: false }) !== undefined) {
    throw copyPathError(paths, "The destination name collides with another spelling or a new entry.");
  }
  return undefined;
};

export const createDirectory = (path: string) => {
  mkdirSync(path, { mode: 0o700 });
  // mkdir applies the process umask even to the owner's working permissions.
  if ((process.umask() & 0o700) !== 0) chmodSync(path, 0o700);
  return lstatSync(path, { bigint: true });
};

export const hasPhysicalAncestor = (path: string, ancestor: BigIntStats) => {
  let candidate = path;
  while (true) {
    if (sameInode(statSync(candidate, { bigint: true }), ancestor)) return true;
    const parent = dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
};

export const admitCopyRoots = (paths: CopyPaths, overwrite: boolean, signal: AbortSignal) => {
  const source = readSource(paths, () => realpathSync.native(paths.source));
  const sourceInfo = readSource(paths, () => lstatSync(source, { bigint: true }));
  if (!sourceInfo.isDirectory()) throw copyPathError(paths, "The copy source must be a directory.");
  const existing = lstatSync(paths.destination, { bigint: true, throwIfNoEntry: false });
  if (existing !== undefined && !existing.isDirectory()) {
    throw copyPathError(paths, "The copy destination must be a directory, not a link or file.");
  }
  const missing: string[] = [];
  let lookup = paths.destination;
  let ancestor: string;
  while (true) {
    try {
      ancestor = realpathSync.native(lookup);
      break;
    } catch (cause) {
      const parent = dirname(lookup);
      if (errnoCode(cause) !== "ENOENT" || parent === lookup) throw cause;
      missing.unshift(relative(parent, lookup));
      lookup = parent;
    }
  }
  const ancestorInfo = statSync(lookup, { bigint: true });
  if (
    !ancestorInfo.isDirectory() ||
    (existing === undefined
      ? missing.length === 0
      : missing.length !== 0 || !sameInode(ancestorInfo, existing))
  ) {
    throw copyPathError(paths, "The destination directory changed during admission.");
  }
  if (
    hasPhysicalAncestor(ancestor, sourceInfo) ||
    (existing !== undefined && hasPhysicalAncestor(source, existing))
  ) {
    throw copyPathError(paths, "The source and destination directory trees overlap.");
  }
  if (existing !== undefined && !overwrite) {
    throw copyPathError(
      paths,
      "The copy destination already exists.",
      "Choose a fresh destination or explicitly authorize merging with overwrite:true.",
    );
  }
  let destination = ancestor;
  let destinationInfo = ancestorInfo;
  for (const part of missing) {
    signal.throwIfAborted();
    verifyDirectory({ source, destination, sourceInfo, destinationInfo });
    destination = join(destination, part);
    destinationInfo = createDirectory(destination);
  }
  return {
    source,
    destination,
    sourceInfo,
    destinationInfo,
    merge: existing !== undefined,
  };
};

export const physicalLinkTarget = (source: string, root: string, internalOnly = false) => {
  try {
    const target = realpathSync.native(source);
    const rel = relative(root, target);
    // Canonical spelling must agree even on a host whose path.relative folds case.
    const inside = isPathWithin(root, target) && join(root, rel) === target;
    if (internalOnly && !inside) return undefined;
    return {
      physicalRelativePath: inside ? rel.split(sep).join("/") : undefined,
      directory: statSync(target).isDirectory(),
    };
  } catch (cause) {
    // Target metadata only informs filtering; copying reads the link itself.
    if (errnoCode(cause) !== undefined) return undefined;
    throw cause;
  }
};

export const writeHostLink = async (
  link: {
    readonly text: string;
    readonly destination: string;
    readonly directory: boolean;
    readonly junctionTarget?: string;
  },
  check: () => void,
) => {
  try {
    await symlink(link.text, link.destination, link.directory ? "dir" : "file");
  } catch (cause) {
    const target = link.junctionTarget ?? link.text;
    if (
      process.platform !== "win32" ||
      !link.directory ||
      !isAbsolute(target) ||
      errnoCode(cause) !== "EPERM"
    ) {
      throw cause;
    }
    check();
    await symlink(target, link.destination, "junction");
  }
};

export const verifyProjectedSource = (paths: CopyPaths, expected: BigIntStats) => {
  const current = readSource(paths, () => lstatSync(paths.source, { bigint: true, throwIfNoEntry: false }));
  if (
    current === undefined ||
    !sameInode(current, expected) ||
    current.ctimeNs !== expected.ctimeNs ||
    current.mtimeNs !== expected.mtimeNs ||
    current.size !== expected.size
  ) {
    throw copyPathError(
      paths,
      "A projected source entry changed during the copy.",
      "Finish editing the source and retry.",
    );
  }
};
