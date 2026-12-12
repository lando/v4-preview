import { join } from "node:path";

import type { KitContentEntry } from "./descriptor.ts";

export interface SdkSourceFile {
  /** Path inside the `@lando/sdk` package. */
  readonly path: string;
  readonly source: string;
}

/** Maps, incremental state, and the declaration receipt never ship: they are build output. */
const excluded = (relativePath: string): boolean =>
  /\.(?:map|tsbuildinfo)$/u.test(relativePath) || relativePath === ".lando-sdk-declarations.json";

/** Windows checkouts carry CRLF; the shipped SDK is one canonical LF text tree. */
export const normalizeLineEndings = (bytes: Uint8Array): Uint8Array => {
  if (!bytes.includes(0x0d)) return bytes;
  const output = new Uint8Array(bytes.byteLength);
  let length = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (byte === 0x0d && bytes[index + 1] === 0x0a) continue;
    output[length] = byte ?? 0;
    length += 1;
  }
  return output.slice(0, length);
};

/** Every source and declaration file the authoring project's `@lando/sdk` carries. */
export const sdkSourceFiles = async (sdkDirectory: string): Promise<readonly SdkSourceFile[]> => {
  const files: SdkSourceFile[] = [];
  for (const subtree of ["src", "dist"]) {
    const glob = new Bun.Glob("**/*");
    for await (const relativePath of glob.scan({ cwd: join(sdkDirectory, subtree) })) {
      if (excluded(relativePath)) continue;
      files.push({
        path: `${subtree}/${relativePath.replaceAll("\\", "/")}`,
        source: join(sdkDirectory, subtree, relativePath),
      });
    }
  }
  return files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
};

/** The normalized contents of the current `src` and `dist` trees. */
export const sdkContentEntries = async (sdkDirectory: string): Promise<readonly KitContentEntry[]> =>
  Promise.all(
    (await sdkSourceFiles(sdkDirectory)).map(async (file) => ({
      path: file.path,
      bytes: normalizeLineEndings(new Uint8Array(await Bun.file(file.source).arrayBuffer())),
    })),
  );
