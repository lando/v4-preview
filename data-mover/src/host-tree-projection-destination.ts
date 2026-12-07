import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { restoreMetadata } from "./host-tree-copy-files.ts";
import {
  type CopyDirectory,
  type CopyPaths,
  copyPathError,
  createDirectory,
  locateCopyError,
  sameInode,
  verifyDestinationDirectory,
  writeHostLink,
} from "./host-tree-copy-paths.ts";
import type { ProjectionBudget } from "./host-tree-projection.ts";

type ManagedDirectory = {
  readonly paths: CopyPaths;
  readonly info: BigIntStats;
  readonly check: () => void;
  /** Only the ordinary walk can prove that another tree is supplementing the same app directory. */
  readonly ordinary: CopyDirectory | undefined;
};

type ManagedLink = {
  readonly path: string;
  readonly target: string;
  readonly directory: boolean;
} & ({ readonly kind: "explicit" } | { readonly kind: "internal"; readonly checkSource: () => void });

const relativeKey = (path: string) => (path === "." ? "" : path);

export const makeProjectionDestination = (
  root: CopyDirectory,
  budget: ProjectionBudget,
  signal: AbortSignal,
) => {
  const directories = new Map<string, ManagedDirectory>();
  const files = new Map<string, BigIntStats>();
  const links: ManagedLink[] = [];
  const metadata = new Map<string, CopyDirectory>();

  const remember = (
    path: string,
    paths: CopyPaths,
    identity: { readonly info: BigIntStats; readonly ordinary?: CopyDirectory },
  ): ManagedDirectory => {
    const key = relativeKey(path);
    const parent = key === "" ? undefined : directories.get(relativeKey(posix.dirname(key)));
    const directory = {
      paths,
      ...identity,
      ordinary: identity.ordinary,
      check() {
        signal.throwIfAborted();
        parent?.check();
        if (key === "" && realpathSync.native(paths.destination) !== paths.destination) {
          throw copyPathError(paths, "The managed destination path changed during the copy.");
        }
        verifyDestinationDirectory(paths, identity.info);
      },
    };
    directories.set(key, directory);
    return directory;
  };

  const ensure = (path: string, explicit = false): ManagedDirectory => {
    const key = relativeKey(path);
    const current = directories.get(key);
    if (current !== undefined) {
      current.check();
      return current;
    }
    ensure(posix.dirname(key));
    if (!explicit) budget.entry(key);
    const paths = { source: root.source, destination: join(root.destination, key) };
    return remember(key, paths, { info: createDirectory(paths.destination) });
  };

  // The empty key is the admitted root, not a placement coordinate.
  remember("", root, { info: root.destinationInfo, ordinary: root });
  const parentOf = (path: string) => ensure(posix.dirname(path));

  return {
    checkRoot() {
      ensure("");
    },
    ordinaryDirectory(path: string, directory: CopyDirectory) {
      remember(path, directory, { info: directory.destinationInfo, ordinary: directory });
      metadata.set(relativeKey(path), directory);
    },
    recordFile(path: string, info: BigIntStats) {
      files.set(relativeKey(path), info);
    },
    directory(path: string) {
      ensure(path, true);
    },
    treeDirectory(path: string, paths: CopyPaths, sourceInfo: BigIntStats) {
      const parent = parentOf(path);
      const key = relativeKey(path);
      const current = directories.get(key);
      if (
        current !== undefined &&
        (current.ordinary === undefined ||
          current.ordinary.source !== paths.source ||
          !sameInode(current.ordinary.sourceInfo, sourceInfo))
      ) {
        throw copyPathError(paths, "A projected tree cannot merge with an unrelated destination directory.");
      }
      current?.check();
      const destinationInfo = current?.info ?? createDirectory(paths.destination);
      remember(path, paths, { info: destinationInfo });
      const directory = { ...paths, sourceInfo, destinationInfo };
      metadata.set(key, directory);
      return { directory, checkParent: parent.check };
    },
    file(path: string) {
      return parentOf(path);
    },
    deferLink(link: ManagedLink) {
      links.push(link);
    },
    async finish() {
      for (const link of links) {
        const paths = {
          source: join(root.destination, link.target),
          destination: join(root.destination, link.path),
        };
        const targetKey = relativeKey(link.target);
        const directory = directories.get(targetKey);
        const file = files.get(targetKey);
        const target = link.directory ? directory?.info : file;
        if (target === undefined) {
          if (link.kind === "internal") continue;
          throw copyPathError(paths, "A projected link must target a copied file or directory.");
        }
        const parent = parentOf(link.path);
        const check = () => {
          parent.check();
          if (link.kind === "internal") link.checkSource();
          if (link.directory) directory?.check();
          else {
            parentOf(link.target).check();
            const current = lstatSync(paths.source, { bigint: true, throwIfNoEntry: false });
            if (!current?.isFile() || !sameInode(current, target)) {
              throw copyPathError(paths, "The managed link target changed during the copy.");
            }
          }
        };
        try {
          check();
          await writeHostLink(
            {
              text: relative(dirname(paths.destination), paths.source) || ".",
              junctionTarget: paths.source,
              directory: link.directory,
              destination: paths.destination,
            },
            check,
          );
          check();
        } catch (cause) {
          throw locateCopyError(paths, cause);
        }
      }
      // Keep copied directories writable until every projected descendant has been installed.
      for (const [key, directory] of [...metadata].reverse()) {
        directories.get(key)?.check();
        restoreMetadata(directory.destination, directory.sourceInfo, directory.destinationInfo.mode);
      }
    },
  };
};
