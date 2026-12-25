import { isAbsolute, join, posix } from "node:path";
import { DataTransferError } from "@lando/sdk/errors";
import type { HostTreeProjection, HostTreeProjectionEntry } from "./host-tree-copy-guard.ts";
import { type CopyPaths, copyPathError } from "./host-tree-copy-paths.ts";

export const portableName = (name: string) =>
  name !== "" &&
  !/[<>:"/\\|?*\p{Cc}]/u.test(name) &&
  !/[ .]$/u.test(name) &&
  !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name);

type Metric = keyof HostTreeProjection["limits"];

export const makeProjectionBudget = (paths: CopyPaths, limits: HostTreeProjection["limits"]) => {
  for (const limit of [limits.entries, limits.bytes, limits.depth]) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw copyPathError(paths, "Invalid projection limit.");
  }
  let entries = 0;
  let bytes = 0;
  const check = (path: string, metric: Metric, value: number) => {
    const limit = limits[metric];
    if (value > limit) {
      throw new DataTransferError({
        fromEndpoint: `hostPath:${paths.source}`,
        toEndpoint: `hostPath:${join(paths.destination, path)}`,
        operation: "copy-host-tree",
        message: `The file projection exceeded ${limit} ${metric} while processing '${path}'.`,
        remediation: "Reduce the projected files or directory depth and retry the transfer.",
        cause: { _tag: "HostTreeProjectionLimit", path, metric, limit },
      });
    }
  };
  return {
    entry(path: string) {
      check(path, "entries", ++entries);
      check(path, "depth", path.split("/").length);
    },
    bytes(path: string, size: number) {
      bytes += size;
      check(path, "bytes", bytes);
    },
  };
};

export type ProjectionBudget = ReturnType<typeof makeProjectionBudget>;

export const admitProjectionEntries = (
  paths: CopyPaths,
  entries: HostTreeProjection["entries"],
  budget: ProjectionBudget,
) => {
  const placements = new Map<string, HostTreeProjectionEntry>();
  for (const entry of entries) {
    if (
      !entry.destination.split("/").every(portableName) ||
      (entry.kind === "link" && !entry.target.split("/").every(portableName)) ||
      ("source" in entry && !isAbsolute(entry.source))
    ) {
      throw copyPathError(paths, "A projected entry has an invalid source or managed path.");
    }
    budget.entry(entry.destination);
    if (placements.has(entry.destination)) throw copyPathError(paths, "Duplicate projected destination.");
    placements.set(entry.destination, entry);
  }
  for (const entry of placements.values()) {
    let parent = posix.dirname(entry.destination);
    while (parent !== ".") {
      const placement = placements.get(parent);
      if (placement?.kind === "file" || placement?.kind === "link") {
        throw copyPathError(paths, "A projected destination descends through a projected file or link.");
      }
      parent = posix.dirname(parent);
    }
  }
  return [...placements.values()].sort(
    (a, b) => a.destination.split("/").length - b.destination.split("/").length,
  );
};
