import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { UninstallRuntimeDirError } from "@lando/sdk/errors";

export const UNINSTALL_RUNTIME_DIR_LEFTOVER_MESSAGE = "Failed to remove runtime directory leftover";

export const uninstallRuntimeDirRemediation = (
  path: string,
  managedPodmanExists: boolean,
  managedPodman: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  if (platform === "win32") {
    const literalPath = path.replaceAll("'", "''");
    return `Close any Lando-managed process using this path, then run \`Remove-Item -LiteralPath '${literalPath}' -Recurse -Force\` in PowerShell and rerun \`lando uninstall --purge --yes\`.`;
  }
  // Managed unshare is only used on Linux; other platforms never invoke it.
  if (platform !== "linux" || !managedPodmanExists) {
    return `Run \`sudo rm -rf ${path}\` then rerun \`lando uninstall --purge --yes\`.`;
  }
  const configDir = join(dirname(dirname(managedPodman)), "config");
  return `Run \`CONTAINERS_CONF=${join(configDir, "containers.conf")} ${managedPodman} --config ${configDir} unshare rm -rf ${path}\` then rerun \`lando uninstall --purge --yes\`.`;
};

export const formatUninstallRuntimeDirStepError = (error: UninstallRuntimeDirError): string =>
  `${error.message} (${error.path}). ${error.remediation}`;

export const preferLeftoverRuntimePath = (runtimeDir: string, exists: (path: string) => boolean): string => {
  const volumesRoot = join(runtimeDir, "storage", "volumes");
  if (!exists(volumesRoot)) return runtimeDir;
  const first = firstExistingPath(volumesRoot, exists);
  return first ?? runtimeDir;
};

const firstExistingPath = (root: string, exists: (path: string) => boolean): string | undefined => {
  if (!exists(root)) return undefined;
  let names: string[];
  try {
    names = readdirSync(root).toSorted((a, b) => a.localeCompare(b));
  } catch {
    return root;
  }
  for (const name of names) {
    const child = join(root, name);
    const nested = firstExistingPath(child, exists);
    if (nested !== undefined) return nested;
  }
  return root;
};

export const leftoverUninstallRuntimeDirError = (
  runtimeDir: string,
  exists: (path: string) => boolean,
  cause?: unknown,
): UninstallRuntimeDirError => {
  const leftoverPath = preferLeftoverRuntimePath(runtimeDir, exists);
  const managedPodman = join(runtimeDir, "bin", "podman");
  return new UninstallRuntimeDirError({
    message: UNINSTALL_RUNTIME_DIR_LEFTOVER_MESSAGE,
    path: leftoverPath,
    remediation: uninstallRuntimeDirRemediation(leftoverPath, exists(managedPodman), managedPodman),
    ...(cause === undefined ? {} : { cause }),
  });
};
