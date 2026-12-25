import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { DiscoveryRefusal, type Observation } from "./author-closure-protocol.ts";

export const authorFileStat = (path: string): BigIntStats | undefined => {
  try {
    return lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOTDIR") return undefined;
    throw cause;
  }
};

export const authorVersion = ({ dev, ino, mode, ctimeNs, mtimeNs, size }: BigIntStats): string =>
  `${dev}:${ino}:${mode}:${ctimeNs}:${mtimeNs}:${size}`;

// Bun's emulated Windows realpath follows junctions but preserves 8.3 components.
export const canonicalAuthorPath = (path: string): string => realpathSync.native(path);

export const observeAuthorPath = (path: string): Observation | undefined => {
  const stat = authorFileStat(path);
  if (stat === undefined) return undefined;
  const kind = stat.isSymbolicLink()
    ? "link"
    : stat.isFile()
      ? "file"
      : stat.isDirectory()
        ? "directory"
        : undefined;
  if (kind === undefined) throw new DiscoveryRefusal({ reason: "layout", path });
  return { path, physical: canonicalAuthorPath(path), kind, version: authorVersion(stat) };
};

export const assertAuthorObservations = (observations: readonly Observation[]): void => {
  for (const expected of observations) {
    let current: Observation | undefined;
    try {
      current = observeAuthorPath(expected.path);
    } catch {
      throw new DiscoveryRefusal({ reason: "changed", path: expected.path });
    }
    if (
      current?.physical !== expected.physical ||
      current.kind !== expected.kind ||
      current.version !== expected.version
    ) {
      throw new DiscoveryRefusal({ reason: "changed", path: expected.path });
    }
  }
};
