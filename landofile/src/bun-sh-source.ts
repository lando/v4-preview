import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

export { canonicalIdFromRelativePath } from "./bun-sh-identity.ts";

export const SCRIPTS_DIRNAME = join(".lando", "scripts");

export const checkedScriptPath = async (
  appRoot: string,
  relativePath: string,
): Promise<string | undefined> => {
  const segments = relativePath.split(/[\\/]/);
  if (segments.some((segment) => !segment || segment.startsWith(".") || segment.includes(":")))
    return undefined;
  let path = join(appRoot, SCRIPTS_DIRNAME);
  for (const [index, segment] of segments.entries()) {
    path = join(path, segment);
    const stats = await lstat(path).catch((cause: unknown) => {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
        return undefined;
      throw cause;
    });
    if (index === segments.length - 1 ? stats?.isFile() !== true : stats?.isDirectory() !== true)
      return undefined;
  }
  return path;
};

export interface BunShellScriptSource {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export const readDiskBunShellScript = async (
  appRoot: string,
  relativePath: string,
): Promise<BunShellScriptSource | undefined> => {
  const path = await checkedScriptPath(appRoot, relativePath);
  return path === undefined ? undefined : { path, bytes: await readFile(path) };
};

const diskText = new TextDecoder("utf-8", { ignoreBOM: true });
export const decodeBunShellScript = (bytes: Uint8Array): string => diskText.decode(bytes);
