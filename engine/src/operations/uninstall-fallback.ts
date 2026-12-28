import { dirname } from "node:path";
import { databaseAdminSeedPath, isPathWithin } from "@lando/paths";
import { hostChangeReceiptsFile } from "../host-changes/receipts";
import { serviceCertificatesOwnerDir } from "../lifecycle/service-certificate-paths";
import { type LocatedUninstall, canonicalRoot, uninstallFallbackPaths } from "./uninstall-input";
import { linkedPathStatus } from "./uninstall-plan-steps";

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

  // Use data-root paths, not folder existence: the config file and the admission sentinel are not data.
  const evidence = [
    fallback.installRecordFile,
    fallback.binDir,
    fallback.runtimeDir,
    fallback.globalAppRoot,
    fallback.pluginsDir,
    dirname(fallback.pluginStateDir("_")),
    dirname(dirname(fallback.appPluginsDir("_"))),
    fallback.keysDir,
    dirname(serviceCertificatesOwnerDir(fallback.certsDir, "_")),
    fallback.snapshotsDir,
    fallback.scratchDir,
    fallback.hostProxyRunRoot,
    dirname(fallback.fileSyncSessionsDir),
    dirname(dirname(fallback.shellHistoryFile("_", dataRoot))),
    dirname(dirname(fallback.managedFileLedger("_"))),
    hostChangeReceiptsFile(dataRoot),
    databaseAdminSeedPath(dataRoot, fallback.platform),
  ];
  if (!evidence.some((path) => linkedPathStatus(path, options.exists ?? (() => false)) === "owned"))
    return undefined;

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
    detail: `Keep this folder because it overlaps another Lando installation's data at "${dataRoot}". After this installation is removed, delete "${paths.configFile}", then run \`lando uninstall --purge\` again if you want to remove the other installation.`,
  };
};
