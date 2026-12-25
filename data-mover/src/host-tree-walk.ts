import { type BigIntStats, readlinkSync, unlinkSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  listedBatches,
  observeChildDirectory,
  observeSourceEntries,
  projectedBatches,
} from "./host-tree-copy-batches.ts";
import { type makeFileCopier, restoreMetadata } from "./host-tree-copy-files.ts";
import type { HostTreeCopyFilter } from "./host-tree-copy-guard.ts";
import {
  type CopyDirectory,
  type CopyPaths,
  copyPathError,
  createDirectory,
  locateCopyError,
  matchingEntry,
  physicalLinkTarget,
  readSource,
  verifyDirectory,
  verifyProjectedSource,
  verifySourceDirectory,
  writeHostLink,
} from "./host-tree-copy-paths.ts";
import { type ProjectionBudget, portableName } from "./host-tree-projection.ts";
import type { makeProjectionDestination } from "./host-tree-projection-destination.ts";
import { inspectSourceEntry } from "./host-tree-source-entry.ts";

type Subdirectory = CopyPaths & {
  readonly relativePath: string;
  readonly info: BigIntStats;
  readonly name: string;
  readonly observed: ReturnType<typeof observeSourceEntries>;
};

type WalkMode = HostTreeCopyFilter & {
  readonly sourceRoot: string;
} & (
    | { readonly kind: "ordinary"; readonly merge: boolean }
    | {
        readonly kind: "projected";
        readonly destinationPrefix: string;
        readonly budget: ProjectionBudget;
        readonly managed: ReturnType<typeof makeProjectionDestination>;
      }
  );

const under = (base: string, path: string) => (base === "" ? path : path === "" ? base : `${base}/${path}`);

export const makeHostTreeWalker = (input: {
  readonly files: ReturnType<typeof makeFileCopier>;
  readonly signal: AbortSignal;
  readonly managed?: ReturnType<typeof makeProjectionDestination> | undefined;
}) => {
  const { managed } = input;
  const visit = async (
    directory: CopyDirectory,
    mode: WalkMode,
    location: {
      readonly relativePath: string;
      readonly checkParent?: (() => void) | undefined;
      readonly observed?: ReturnType<typeof observeSourceEntries>;
    },
  ): Promise<number> => {
    const { relativePath } = location;
    const projected = mode.kind === "projected" ? mode : undefined;
    const prefix = under(projected?.destinationPrefix ?? "", relativePath);
    const check = () => {
      input.signal.throwIfAborted();
      location.checkParent?.();
      verifyDirectory(directory);
    };
    try {
      check();
      const projectionBatch = projected === undefined ? undefined : { prefix, budget: projected.budget };
      const observed =
        location.observed ??
        observeSourceEntries(directory, { signal: input.signal, projection: projectionBatch });
      const checkBeforeWrite = () => {
        check();
        observed?.beforeWrite();
      };
      if (mode.kind === "ordinary") managed?.ordinaryDirectory(relativePath, directory);
      const existing = new Set(
        mode.kind === "ordinary" && mode.merge ? await readdir(directory.destination) : [],
      );
      const subdirectories: Subdirectory[] = [];
      const copyEntry = async (name: string): Promise<number> => {
        input.signal.throwIfAborted();
        const child = under(relativePath, name);
        const coordinate = under(prefix, name);
        const paths = {
          source: join(directory.source, name),
          destination: join(directory.destination, name),
        };
        try {
          if (mode.excludeByName?.(child) === true) return 0;
          if (projected !== undefined) {
            if (!portableName(name)) throw copyPathError(paths, "A projected entry name is not portable.");
            check();
          }
          const { inspected, target, kind, sourceDirectory } = inspectSourceEntry(
            paths,
            mode.sourceRoot,
            projected,
          );
          const physicalRelativePath = target?.physicalRelativePath;
          if (physicalRelativePath !== undefined && mode.excludeByName?.(physicalRelativePath) === true)
            return 0;
          if (mode.filter?.({ relativePath: child, physicalRelativePath, kind }) === false) return 0;

          const prepare = () => {
            checkBeforeWrite();
            const previous = matchingEntry(paths, existing, name);
            if (previous === undefined) return;
            const compatible = kind === "file" ? previous.isFile() : previous.isSymbolicLink();
            if (!compatible) throw copyPathError(paths, "The destination entry has a conflicting type.");
            // Exclusive creation after unlinking cannot write through a pre-existing inode.
            unlinkSync(paths.destination);
          };
          switch (kind) {
            case "directory":
              if (sourceDirectory !== undefined) {
                const observed = observeChildDirectory(paths, sourceDirectory, {
                  signal: input.signal,
                  projection: projectionBatch && { ...projectionBatch, prefix: coordinate },
                });
                subdirectories.push({ ...paths, relativePath: child, name, info: sourceDirectory, observed });
              }
              return 0;
            case "special":
              return 0;
            case "file": {
              const job = {
                ...paths,
                sourceInfo: inspected.info,
                destinationDevice: directory.destinationInfo.dev,
                check,
                record:
                  managed === undefined
                    ? undefined
                    : (copied: BigIntStats) => managed.recordFile(coordinate, copied),
              };
              return inspected.projection === undefined
                ? await input.files.copy({ ...job, prepare })
                : await input.files.copyProjected({
                    ...job,
                    sourceInfo: inspected.info,
                    check: checkBeforeWrite,
                    charge: (size) => inspected.projection.budget.bytes(coordinate, size),
                  });
            }
            case "link":
            case "directory-link":
              if (inspected.projection === undefined) {
                prepare();
                const text = readSource(paths, () => readlinkSync(paths.source));
                await writeHostLink(
                  { text, destination: paths.destination, directory: kind === "directory-link" },
                  check,
                );
              } else if (physicalRelativePath !== undefined) {
                const { projection, info } = inspected;
                projection.managed.deferLink({
                  kind: "internal",
                  path: coordinate,
                  target:
                    physicalRelativePath === ""
                      ? projection.destinationPrefix
                      : `${projection.destinationPrefix}/${physicalRelativePath}`,
                  directory: kind === "directory-link",
                  checkSource: () => {
                    check();
                    verifyProjectedSource(paths, info);
                    const current = readSource(paths, () =>
                      physicalLinkTarget(paths.source, mode.sourceRoot, true),
                    );
                    if (
                      current?.physicalRelativePath !== physicalRelativePath ||
                      current.directory !== target?.directory
                    ) {
                      throw copyPathError(paths, "A projected source link changed during the copy.");
                    }
                  },
                });
              }
              return 0;
            default:
              return kind satisfies never;
          }
        } catch (cause) {
          throw locateCopyError(paths, cause);
        }
      };

      let sizeBytes = 0;
      const batches =
        projectionBatch !== undefined && observed === undefined
          ? projectedBatches(directory, projectionBatch, check)
          : listedBatches(directory, observed?.names);
      for await (const names of batches) {
        check();
        const results = await Promise.allSettled(names.map(copyEntry));
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          sizeBytes += result.value;
        }
      }
      if (subdirectories.length > 0) observed?.checkEntries();
      for (const child of subdirectories) {
        check();
        try {
          verifySourceDirectory(child, child.info);
          child.observed?.checkEntries();
          const nextLocation = { relativePath: child.relativePath, observed: child.observed };
          if (mode.kind === "projected") {
            const coordinate = under(prefix, child.name);
            const { directory: next } = mode.managed.treeDirectory(coordinate, child, child.info);
            sizeBytes += await visit(next, mode, {
              ...nextLocation,
              checkParent: check,
            });
          } else {
            const old = matchingEntry(child, existing, child.name);
            if (old !== undefined && !old.isDirectory()) {
              throw copyPathError(child, "The destination entry has a conflicting type.");
            }
            sizeBytes += await visit(
              {
                ...child,
                sourceInfo: child.info,
                destinationInfo: old ?? createDirectory(child.destination),
              },
              { ...mode, merge: old !== undefined },
              {
                ...nextLocation,
                checkParent: managed === undefined ? undefined : check,
              },
            );
          }
        } catch (cause) {
          throw locateCopyError(child, cause);
        }
      }
      check();
      observed?.checkEntries();
      if (managed === undefined) {
        restoreMetadata(directory.destination, directory.sourceInfo, directory.destinationInfo.mode);
      }
      return sizeBytes;
    } catch (cause) {
      throw locateCopyError(directory, cause);
    }
  };
  return visit;
};
