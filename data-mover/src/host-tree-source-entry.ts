import { type BigIntStats, type Stats, lstatSync } from "node:fs";
import type { HostTreeCopyEntry } from "./host-tree-copy-guard.ts";
import { type CopyPaths, physicalLinkTarget, readSource } from "./host-tree-copy-paths.ts";

const entryKind = (info: BigIntStats | Stats, directoryLink: boolean): HostTreeCopyEntry["kind"] => {
  if (info.isFile()) return "file";
  if (info.isDirectory()) return "directory";
  if (info.isSymbolicLink()) return directoryLink ? "directory-link" : "link";
  return "special";
};

export const inspectSourceEntry = <Projection>(
  paths: CopyPaths,
  sourceRoot: string,
  projected: Projection | undefined,
) => {
  const inspected =
    projected === undefined
      ? { projection: undefined, info: readSource(paths, () => lstatSync(paths.source)) }
      : { projection: projected, info: readSource(paths, () => lstatSync(paths.source, { bigint: true })) };
  const target = inspected.info.isSymbolicLink()
    ? readSource(paths, () => physicalLinkTarget(paths.source, sourceRoot, projected !== undefined))
    : undefined;
  const kind = entryKind(inspected.info, target?.directory === true);
  const sourceDirectory =
    kind === "directory"
      ? "ctimeNs" in inspected.info
        ? inspected.info
        : readSource(paths, () => lstatSync(paths.source, { bigint: true }))
      : undefined;
  return { inspected, target, kind, sourceDirectory };
};
