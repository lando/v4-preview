import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { Effect } from "effect";
import { displayGitPath, gitFileError, gitFs, optionalStat, pathBytes, utf8 } from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";

const statWorktreePath = async (root: string, path: string, signal: AbortSignal) => {
  let prefix = "";
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted();
    prefix = prefix === "" ? part : `${prefix}/${part}`;
    const info = await optionalStat(pathBytes(root, prefix)).catch((cause: unknown) => {
      throw gitFileError(cause, `Could not inspect checkout path ${JSON.stringify(displayGitPath(prefix))}.`);
    });
    if (index === parts.length - 1 || info === undefined) return info;
    if (!info.isDirectory()) return undefined;
  }
  return undefined;
};

export const readWorktreePath = (root: string, path: string) =>
  gitFs((signal) => statWorktreePath(root, path, signal), "Could not inspect the checkout's files.");

export type IgnoreReceipt = { readonly path: string; readonly sha256: string };

export const readManagedReceipt = Effect.fnUntraced(function* (
  root: string,
  receipt: IgnoreReceipt,
  tracked: ReadonlySet<string>,
) {
  if (
    receipt.path
      .split("/")
      .some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") ||
    receipt.path.includes("\0") ||
    (sep === "\\" && (receipt.path.includes("\\") || receipt.path.includes(":")))
  )
    return yield* repositoryError("unrepresentable", "The managed checkout file has an invalid path.");
  const path = Buffer.from(receipt.path).toString("latin1");
  if (tracked.has(path)) return undefined;
  const item = yield* readWorktreePath(root, path);
  if (item === undefined) return undefined;
  if (!item.isFile()) return { path, matches: false };
  const matches = yield* gitFs(async () => {
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(join(root, receipt.path)).stream()) hasher.update(chunk);
    return hasher.digest("hex") === receipt.sha256;
  }, "Could not verify the managed checkout file.");
  return { path, matches };
});

/** The content a Git LFS pointer names, or undefined when the text is not a pointer. */
export const readLfsPointer = (text: string) => {
  const [, sha256, size] =
    /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (0|[1-9][0-9]*)\n$/u.exec(
      text,
    ) ?? [];
  return sha256 === undefined || size === undefined ? undefined : { sha256, size: BigInt(size) };
};

/** Whether a checkout's Git LFS file holds the content `pointer` names, a pointer itself, or neither. */
export const readLfsFile = (root: string, path: string, pointer: ReturnType<typeof readLfsPointer>) =>
  gitFs(async (signal): Promise<"content" | "pointer" | "other"> => {
    const before = await statWorktreePath(root, path, signal);
    if (before?.isFile() !== true || (before.size !== pointer?.size && before.size > 1024n)) return "other";
    const file = await open(
      pathBytes(root, path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await file.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.dev !== before.dev ||
        opened.ino !== before.ino ||
        opened.size !== before.size
      )
        return "other";
      const hash = new Bun.CryptoHasher("sha256");
      const chunk = Buffer.alloc(64 * 1024);
      let size = 0n;
      let start = "";
      while (true) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        size += BigInt(bytesRead);
        if (size > opened.size) return "other";
        hash.update(chunk.subarray(0, bytesRead));
        if (size <= 1024n) start += chunk.toString("latin1", 0, bytesRead);
      }
      const after = await statWorktreePath(root, path, signal);
      if (
        size !== opened.size ||
        after?.dev !== opened.dev ||
        after.ino !== opened.ino ||
        after.ctimeNs !== opened.ctimeNs ||
        after.mtimeNs !== opened.mtimeNs
      )
        return "other";
      if (size === pointer?.size && hash.digest("hex") === pointer.sha256) return "content";
      return size <= 1024n && readLfsPointer(start) !== undefined ? "pointer" : "other";
    } finally {
      await file.close();
    }
  }, "Could not verify Git LFS worktree content.");

export const foldWorktreePath = (path: string) => {
  if (/^[ -~]*$/u.test(path)) return path.toLowerCase();
  const text = utf8(path);
  return Buffer.from(text).toString("latin1") === path ? text.normalize("NFC").toLowerCase() : path;
};

export function* worktreePrefixes(paths: Iterable<string>): Generator<string> {
  const seen = new Set<string>();
  for (const path of paths) {
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      const prefix = path.slice(0, end);
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      yield prefix;
    }
    if (seen.has(path)) continue;
    seen.add(path);
    yield path;
  }
}

/** Folders with tracked files that are also Git repositories. Git's status says nothing about them. */
export const readTrackedRepositories = (root: string, tracked: ReadonlySet<string>) =>
  gitFs(async (signal) => {
    const folders = new Set([""]);
    const repositories: string[] = [];
    // A parent comes before its children, so a link never leads the check out of the checkout.
    for (const path of worktreePrefixes(tracked)) {
      if (tracked.has(path) || !folders.has(path.slice(0, Math.max(0, path.lastIndexOf("/"))))) continue;
      signal.throwIfAborted();
      if ((await optionalStat(pathBytes(root, path)))?.isDirectory() !== true) continue;
      folders.add(path);
      if ((await optionalStat(pathBytes(root, `${path}/.git`))) !== undefined) repositories.push(path);
    }
    return repositories;
  }, "Could not check the checkout's folders for Git repositories.");

const slash = Buffer.from("/");

export const pathIdentity = (
  root: string,
  paths: {
    readonly changed: ReadonlySet<string>;
    readonly omitted: ReadonlySet<string>;
    readonly populatedSubmodules: ReadonlySet<string>;
  },
  digest: Bun.CryptoHasher,
) =>
  gitFs(async (signal) => {
    const nestedRepositories = new Set<string>();
    const record = (name: string, info: Awaited<ReturnType<typeof statWorktreePath>>) => {
      digest.update(
        info === undefined
          ? JSON.stringify([name])
          : JSON.stringify([
              name,
              String(info.mode),
              String(info.size),
              String(info.ino),
              String(info.mtimeNs),
              String(info.ctimeNs),
            ]),
      );
    };
    const walk = async (path: string, absolute: string | Buffer, parentOmitted: boolean): Promise<void> => {
      signal.throwIfAborted();
      const omitted =
        (parentOmitted || paths.omitted.has(path)) &&
        !paths.populatedSubmodules.has(path) &&
        !path.split("/").includes(".git");
      const names = (
        await readdir(absolute, { encoding: "buffer" }).catch((cause: unknown) => {
          throw gitFileError(
            cause,
            `Could not list checkout directory ${JSON.stringify(displayGitPath(path))}.`,
          );
        })
      ).sort(Buffer.compare);
      const holds = (name: string) => names.some((entry) => entry.toString("latin1") === name);
      // A bare repository has no `.git`: the folder itself is one.
      if (omitted && (holds(".git") || ["HEAD", "objects", "refs"].every(holds)))
        nestedRepositories.add(path);
      digest.update("{");
      for (let at = 0; at < names.length; at += 256) {
        signal.throwIfAborted();
        const batch = await Promise.all(
          names.slice(at, at + 256).map(async (name) => {
            const child =
              typeof absolute === "string"
                ? join(absolute, name.toString("utf8"))
                : Buffer.concat([absolute, slash, name]);
            const label = name.toString("latin1");
            const info = await lstat(child, { bigint: true }).catch((cause: unknown) => {
              throw gitFileError(
                cause,
                `Could not inspect checkout path ${JSON.stringify(displayGitPath(`${path}/${label}`))}.`,
              );
            });
            return { child, label, info };
          }),
        );
        for (const { child, label, info } of batch) {
          record(label, info);
          if (info.isDirectory()) await walk(`${path}/${label}`, child, omitted);
        }
      }
      digest.update("}");
    };
    for (const path of [...new Set([...paths.changed, ...paths.omitted])].sort()) {
      const info = await statWorktreePath(root, path, signal);
      record(path, info);
      if (info?.isDirectory() === true) await walk(path, pathBytes(root, path), false);
    }
    return [...nestedRepositories].sort();
  }, "Could not verify the checkout paths.");
