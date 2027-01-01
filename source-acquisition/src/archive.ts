import { lstat, mkdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isPathWithin } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errors";
import { archiveRecords, extractFailure } from "./archive-records.ts";

const lstatIfPresent = (path: string) =>
  lstat(path).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return undefined;
    throw cause;
  });

/** Follows a link on disk one component at a time, so `..` after another link counts from where that link leads. */
const linkResolvesWithin = async (root: string, link: string): Promise<boolean> => {
  const pending = [basename(link)];
  let current = dirname(link);
  let followed = 0;
  for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
    const path = join(current, part);
    if (!isPathWithin(root, path)) return false;
    if (!(await lstatIfPresent(path))?.isSymbolicLink()) {
      current = path;
      continue;
    }
    const target = await readlink(path);
    followed += 1;
    if (followed > 40 || isAbsolute(target) || /^[a-z]:/iu.test(target)) return false;
    pending.unshift(...target.split(sep === "\\" ? /[\\/]/u : "/"));
  }
  return true;
};

export const extractArchive = async (
  archiveBytes: Uint8Array,
  destDir: string,
  options?: { readonly maxDecompressedBytes?: number },
): Promise<void> => {
  const records = archiveRecords(archiveBytes, options);
  await mkdir(destDir, { recursive: true, mode: 0o755 });
  // Links are created only after every directory and file exists, so no write can pass through one.
  const links = new Map<string, string>();
  for (const record of records) {
    const target = join(destDir, record.path);
    if (record.kind === "directory") {
      await mkdir(target, { recursive: true, mode: 0o755 });
      continue;
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    if (record.kind === "link") {
      links.set(target, record.target);
      continue;
    }
    links.delete(target);
    const file = { flag: "wx", mode: record.executable ? 0o755 : 0o644 };
    await writeFile(target, record.bytes, file).catch(async (cause: unknown) => {
      if (!isErrnoCode(cause, "EEXIST")) throw cause;
      await rm(target);
      await writeFile(target, record.bytes, file);
    });
  }
  for (const [link, target] of links) {
    const existing = await lstatIfPresent(link);
    if (existing?.isDirectory())
      throw extractFailure(
        `Archive uses one path as both a symbolic link and a directory: ${relative(destDir, link)}`,
        "Re-publish the archive without entries beneath a symbolic link.",
      );
    if (existing !== undefined) await rm(link);
    await symlink(target, link).catch((cause: unknown) => {
      if (!isErrnoCode(cause, "EPERM")) throw cause;
      throw extractFailure(
        `This host refused to create a symbolic link from the archive: ${relative(destDir, link)} -> ${target}`,
        "On Windows, turn on Developer Mode in Windows settings and retry. Elsewhere, keep the Lando cache on a file system that supports symbolic links.",
      );
    });
  }
  for (const [link, target] of links) {
    if (!(await linkResolvesWithin(destDir, link)))
      throw extractFailure(
        `Archive symbolic link does not resolve inside the extracted tree: ${relative(destDir, link)} -> ${target}`,
        "Re-publish the archive with relative links that stay inside it.",
      );
  }
};

export {
  type ReviewedNpmEvidence,
  checkReviewedNpmMetadata,
  matchesReviewedNpmRoutes,
  readPinnedNpmPackage,
  reviewedNpmLimits,
} from "./pinned-npm-package.ts";
