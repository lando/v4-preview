import { lstat, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const unsupportedEntry = async (directory: string): Promise<string | undefined> => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const found = entry.isDirectory() ? await unsupportedEntry(path) : entry.isFile() ? undefined : path;
    if (found !== undefined) return found;
  }
  return undefined;
};

/**
 * A link that stays inside its source may point outside the package once only that directory is copied.
 * Check before copying a package or reading its package.json, which could itself be a link.
 */
export const pluginPackageTreeProblem = async (packageDir: string): Promise<string | undefined> => {
  const found = (await lstat(packageDir)).isDirectory() ? await unsupportedEntry(packageDir) : packageDir;
  return found === undefined
    ? undefined
    : `Plugin packages must contain only regular files and directories; found ${relative(packageDir, found) || "a linked package directory"}.`;
};
