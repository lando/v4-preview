import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { TAR_BLOCK_SIZE, type UstarHeaderInput, encodeUstarHeader, endOfArchive, padToBlock } from "./tar.ts";

const textEncoder = new TextEncoder();

export type BuildContextEntry =
  | {
      readonly kind: "directory";
      readonly name: string;
      readonly mode: number;
    }
  | {
      readonly kind: "file";
      readonly name: string;
      readonly mode: number;
      readonly content: Uint8Array;
    }
  | {
      readonly kind: "symlink";
      readonly name: string;
      readonly mode: number;
      readonly linkName: string;
    };

type DockerignorePattern = {
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly regex: RegExp;
  /** The pattern's path segments, or `undefined` when it matches a name at any depth. */
  readonly segments: ReadonlyArray<RegExp | "**"> | undefined;
};

export interface PackedBuildContext {
  readonly entries: ReadonlyArray<BuildContextEntry>;
  readonly tar: AsyncIterable<Uint8Array>;
  readonly digest: string;
}

const normalizePath = (path: string): string => path.split(sep).join("/");
const escapeRegex = (value: string): string => value.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");

const segmentPattern = (segment: string): string => {
  let pattern = "";
  for (const char of segment) {
    if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += escapeRegex(char);
  }
  return pattern;
};

const pathPattern = (pattern: string): string =>
  pattern
    .split("/")
    .map((segment) => (segment === "**" ? ".*" : segmentPattern(segment)))
    .join("/");

const compileDockerignorePattern = (line: string): DockerignorePattern | undefined => {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return undefined;
  const negated = trimmed.startsWith("!");
  const withoutNegation = negated ? trimmed.slice(1).trim() : trimmed;
  if (withoutNegation.length === 0) return undefined;
  const dirOnly = withoutNegation.endsWith("/");
  const rawPattern = withoutNegation.replace(/^\/+|\/+$/gu, "");
  if (rawPattern.length === 0) return undefined;
  const body = pathPattern(rawPattern);
  const anchored = rawPattern.includes("/");
  const source = anchored ? `^${body}(?:/.*)?$` : `^(?:.*/)?${body}(?:/.*)?$`;
  const segments = anchored
    ? rawPattern
        .split("/")
        .map((segment) =>
          segment === "**" ? ("**" as const) : new RegExp(`^${segmentPattern(segment)}$`, "u"),
        )
    : undefined;
  return { negated, dirOnly, regex: new RegExp(source, "u"), segments };
};

const isGone = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

const readDockerignore = async (root: string): Promise<ReadonlyArray<DockerignorePattern>> => {
  try {
    const content = await readFile(join(root, ".dockerignore"), "utf8");
    return content
      .split(/\r?\n/u)
      .map(compileDockerignorePattern)
      .filter((pattern) => pattern !== undefined);
  } catch (cause) {
    if (isGone(cause)) return [];
    throw cause;
  }
};

const ignoredBy = (
  patterns: ReadonlyArray<DockerignorePattern>,
  path: string,
  kind: "file" | "directory" | "symlink",
): boolean => {
  let ignored = false;
  for (const pattern of patterns) {
    if (pattern.dirOnly && kind !== "directory" && !pattern.regex.test(path)) continue;
    if (pattern.regex.test(path)) ignored = !pattern.negated;
  }
  return ignored;
};

/** Whether a pattern could match something below a directory that it does not match itself. */
const reachesBelow = ({ segments }: DockerignorePattern, directory: string): boolean => {
  if (segments === undefined) return true;
  for (const [index, name] of directory.split("/").entries()) {
    const segment = segments[index];
    if (segment === "**") return true;
    if (segment === undefined || !segment.test(name)) return false;
  }
  return true;
};

const skipsDirectory = (patterns: ReadonlyArray<DockerignorePattern>, path: string): boolean =>
  ignoredBy(patterns, path, "directory") &&
  !patterns.some((pattern) => pattern.negated && reachesBelow(pattern, path));

/** The app can write to its context during the walk, so an entry that disappears counts as absent. */
const absentWhenGone = (cause: unknown): BuildContextEntry[] => {
  if (isGone(cause)) return [];
  throw cause;
};

const walkContext = async (
  root: string,
  dir: string,
  patterns: ReadonlyArray<DockerignorePattern>,
): Promise<BuildContextEntry[]> => {
  const dirents = await readdir(dir, { withFileTypes: true });
  const entries = await Promise.all(
    dirents.map((dirent) =>
      readContextEntry(root, join(dir, dirent.name), dirent, patterns).catch(absentWhenGone),
    ),
  );
  return entries.flat();
};

const readContextEntry = async (
  root: string,
  path: string,
  dirent: Dirent,
  patterns: ReadonlyArray<DockerignorePattern>,
): Promise<BuildContextEntry[]> => {
  const name = normalizePath(relative(root, path));
  if (dirent.isDirectory()) return skipsDirectory(patterns, name) ? [] : walkContext(root, path, patterns);
  const stats = await lstat(path);
  if (stats.isSymbolicLink())
    return ignoredBy(patterns, name, "symlink")
      ? []
      : [{ kind: "symlink", name, mode: stats.mode & 0o777, linkName: await readlink(path) }];
  if (!stats.isFile() || ignoredBy(patterns, name, "file")) return [];
  return [{ kind: "file", name, mode: stats.mode & 0o777, content: await readFile(path) }];
};

const tarEntry = (entry: BuildContextEntry): Uint8Array => {
  let content: Uint8Array = new Uint8Array();
  let input: UstarHeaderInput;
  switch (entry.kind) {
    case "file":
      content = entry.content;
      input = { name: entry.name, mode: entry.mode, size: content.byteLength, typeflag: "0" };
      break;
    case "symlink":
      input = { name: entry.name, mode: entry.mode, size: 0, typeflag: "2", linkName: entry.linkName };
      break;
    case "directory":
      input = { name: entry.name, mode: entry.mode, size: 0, typeflag: "5" };
      break;
    default: {
      const exhaustive: never = entry;
      return exhaustive;
    }
  }
  // Persisted build keys and image tags hash this stream, so the pre-codec checksum form stays.
  const header = encodeUstarHeader(input, { checksumForm: "nul-terminated", longNames: "ustar-prefix" });
  const output = new Uint8Array(TAR_BLOCK_SIZE + content.byteLength + padToBlock(content.byteLength));
  output.set(header, 0);
  output.set(content, TAR_BLOCK_SIZE);
  return output;
};

export async function* tarStream(entries: ReadonlyArray<BuildContextEntry>): AsyncGenerator<Uint8Array> {
  for (const entry of entries) yield tarEntry(entry);
  yield endOfArchive();
}

export const contextContentDigest = async (entries: ReadonlyArray<BuildContextEntry>): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of tarStream(entries)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
};

export const packBuildContext = async (root: string): Promise<PackedBuildContext> => {
  await lstat(root);
  const patterns = await readDockerignore(root);
  const entries = await walkContext(root, root, patterns);
  // Locale collation can leave distinct archive paths in filesystem order.
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return { entries, tar: tarStream(entries), digest: await contextContentDigest(entries) };
};

export const buildContextContentDigest = async (root: string): Promise<string> =>
  (await packBuildContext(root)).digest;

export const tarText = (value: string): Uint8Array => textEncoder.encode(value);
