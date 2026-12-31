import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isPathWithin } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errors";
import { type LocatedUninstall, canonicalRoot, uninstallFallbackPaths } from "./uninstall-input";

/** What Lando, or macOS, puts in a config root. None of it is installation state. */
const CONFIG_ENTRIES = [
  "config.yml",
  "config.d",
  "global.config.yml",
  "includes",
  "plugin-trust.yml",
  "host-approvals.json",
  "template-consents.json",
  "operation-locks",
  "in-use.lck",
  ".DS_Store",
];

/**
 * The entries of a data root that aren't configuration or a root being purged. A name or folder that
 * can't be judged counts, so a gap here keeps a folder instead of deleting someone's data.
 */
const otherThanConfig = (dataRoot: string, purged: readonly string[]): readonly string[] => {
  const list = (directory: string): readonly string[] => {
    try {
      return readdirSync(directory);
    } catch (cause) {
      return isErrnoCode(cause, "ENOENT") ? [] : [directory];
    }
  };
  return list(dataRoot).filter((name) => {
    const path = join(dataRoot, name);
    if (name === "certs")
      return list(path).some((file) => !file.startsWith("network-ca-") && file !== ".DS_Store");
    return (
      !purged.includes(canonicalRoot(path)) &&
      // Backups and quarantined copies add a suffix.
      !CONFIG_ENTRIES.some((entry) => name === entry || name.startsWith(`${entry}.`))
    );
  });
};

const nameSome = (names: readonly string[]): string =>
  `${names
    .slice(0, 3)
    .map((name) => `"${name}"`)
    .join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;

export const occupiedFallbackConfig = (options: LocatedUninstall) => {
  const { paths } = options;
  const fallback = uninstallFallbackPaths(options);
  const dataRoot = fallback.roots.userDataRoot;
  const canonical = canonicalRoot(dataRoot);
  const configRoot = canonicalRoot(paths.roots.userConfRoot);
  const selected = canonicalRoot(paths.roots.userDataRoot);
  if (
    canonical === selected ||
    (!isPathWithin(canonical, configRoot) && !isPathWithin(configRoot, canonical))
  )
    return undefined;

  const other = otherThanConfig(dataRoot, [configRoot, selected, canonicalRoot(paths.roots.userCacheRoot)]);
  if (other.length === 0) return undefined;

  const pathsToKeep = [
    { path: paths.roots.userConfRoot, canonical: configRoot },
    { path: dataRoot, canonical },
  ];
  // A hole covering the selected root would prevent retiring that installation too.
  const enclosesSelected = (root: string) => root !== selected && isPathWithin(root, selected);
  return {
    paths: pathsToKeep.filter((root) => !enclosesSelected(root.canonical)).map(({ path }) => path),
    blocksOuterRemoval: (target: string) => {
      const removal = canonicalRoot(target);
      return (
        !isPathWithin(selected, removal) &&
        pathsToKeep.some(
          (root) =>
            enclosesSelected(root.canonical) &&
            (isPathWithin(root.canonical, removal) || isPathWithin(removal, root.canonical)),
        )
      );
    },
    detail: `Keep this folder because "${dataRoot}" also holds ${nameSome(other)}, which can belong to another Lando installation. After this installation is removed, delete "${paths.configFile}", then run \`lando uninstall --purge\` again if you want to remove the rest.`,
  };
};
