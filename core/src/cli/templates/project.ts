import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  statfsSync,
} from "node:fs";
import { relative, resolve, sep } from "node:path";
import { LINUX_O_PATH, procFdPath, supportsProcFd } from "@lando/engine/host/proc-fd";
import { sensitiveLandofileOccurrences } from "@lando/landofile/authored-literal";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { makeLandofileLoadHelperOverrides } from "@lando/landofile/load-expression-decoders";
import { DEFAULT_LANDOFILE_LOAD_POLICY, LandofileFileSession } from "@lando/landofile/load-expression-file";
import { composeProjectLandofile } from "@lando/landofile/root-compile";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { isPathWithin } from "@lando/paths";
import { TemplateProjectReadError, type TemplateScopes } from "@lando/scaffold/template";
import { isErrnoCode } from "@lando/sdk/errors";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Exit } from "effect";
import { type TemplateDirectoryIdentity, conflict, sameDestination } from "./files";

const { maxFileBytes, maxFilesPerExpression: maxFiles } = DEFAULT_LANDOFILE_LOAD_POLICY;
const maxBytes = 4 * maxFileBytes;
const maxVisits = 10_000;
const maxGlobDepth = 64;
const decoders = new Set(["text", "json", "yaml", "fromToml", "bytes"]);

const projectError = (message: string) =>
  new TemplateProjectReadError({
    message,
    remediation: "Use a readable, bounded path relative to the template destination.",
  });

function relativePath(path: unknown): string {
  if (typeof path !== "string" || path === "" || /[\\:\p{Cc}]/u.test(path) || path.startsWith("/"))
    throw projectError("Project access requires a relative path inside the destination.");
  return path;
}

function pathStat(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
type OpenDirectory = (path: string, flags: number) => number;
const fdStat = (fd: number) => fstatSync(fd, { bigint: true });

function openVerifiedDirectory(
  path: string,
  identity: TemplateDirectoryIdentity,
  openDirectory: OpenDirectory,
): number {
  const fd = openDirectory(path, directoryFlags);
  try {
    const opened = fdStat(fd);
    if (opened.isDirectory() && sameDestination(identity, opened)) return fd;
    throw projectError("Project directory changed during open.");
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function assertDestination(root: string, identity: TemplateDirectoryIdentity) {
  const current = pathStat(root);
  if (!current?.isDirectory() || !sameDestination(identity, current) || realpathSync(root) !== root)
    throw projectError("Project destination changed after resolution.");
}

function readRegularFile(path: string, observed: BigIntStats): Uint8Array {
  const lookup = openSync(path, LINUX_O_PATH | constants.O_NOFOLLOW);
  try {
    const unchanged = (stat: BigIntStats) =>
      stat.isFile() &&
      sameDestination(observed, stat) &&
      stat.size === observed.size &&
      stat.mtimeNs === observed.mtimeNs &&
      stat.ctimeNs === observed.ctimeNs;
    if (!unchanged(fdStat(lookup))) throw projectError("Project file changed during open.");
    const fd = openSync(procFdPath(lookup), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!unchanged(fdStat(fd))) throw projectError("Project file changed during open.");
      const bytes = new Uint8Array(Number(observed.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (count === 0) break;
        offset += count;
      }
      if (offset !== bytes.length || !unchanged(fdStat(fd)))
        throw projectError("Project file changed during read.");
      return bytes;
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(lookup);
  }
}

function destinationReader(
  root: string,
  identity: TemplateDirectoryIdentity | undefined,
  rootFd: number | undefined,
  openDirectory: OpenDirectory,
) {
  let files = 0;
  let bytes = 0;
  let visits = 0;
  const visit = () => {
    if (++visits > maxVisits) throw projectError("Project context exceeds its traversal budget.");
  };
  const useRoot = <A>(use: (parent: number) => A): A | undefined => {
    if (identity === undefined) return undefined;
    if (rootFd === undefined)
      throw projectError("Project reads require a verified destination identity and directory handles.");
    assertDestination(root, identity);
    if (!sameDestination(identity, fdStat(rootFd))) throw projectError("Project destination handle changed.");
    const value = use(rootFd);
    assertDestination(root, identity);
    return value;
  };
  const withDirectory = <A>(
    path: string,
    expected: TemplateDirectoryIdentity,
    use: (parent: number) => A,
  ): A => {
    const fd = openVerifiedDirectory(path, expected, openDirectory);
    try {
      const result = use(fd);
      const current = pathStat(path);
      if (!current?.isDirectory() || !sameDestination(expected, current))
        throw projectError("Project directory changed during traversal.");
      return result;
    } finally {
      closeSync(fd);
    }
  };
  const visitPath = <A>(
    path: string,
    use: (lookup: string, stat: BigIntStats, canonical: string) => A,
  ): A | undefined => {
    const canonical = resolve(root, relativePath(path));
    if (!isPathWithin(root, canonical)) throw projectError("Project path escapes the destination.");
    const parts = relative(root, canonical).split(sep).filter(Boolean);
    const descend = (parent: number, index: number): A | undefined => {
      const part = parts[index];
      if (part === undefined) return use(`${procFdPath(parent)}/.`, fdStat(parent), canonical);
      visit();
      const lookup = `${procFdPath(parent)}/${part}`;
      const stat = pathStat(lookup);
      if (stat?.isSymbolicLink()) throw projectError("Project paths must not traverse symbolic links.");
      if (stat === undefined) return undefined;
      if (index === parts.length - 1) return use(lookup, stat, canonical);
      if (!stat.isDirectory()) return undefined;
      return withDirectory(lookup, stat, (child) => descend(child, index + 1));
    };
    return useRoot((fd) => descend(fd, 0));
  };

  const inspect = (path: string) => visitPath(path, (_, stat, canonical) => ({ path: canonical, stat }));
  const observe = (path: string) => {
    const file = inspect(path);
    if (!file?.stat.isFile()) throw projectError("Project load requires a regular file.");
    if (file.stat.size > BigInt(maxFileBytes))
      throw projectError("Project file exceeds the per-file byte limit.");
    const size = Number(file.stat.size);
    files++;
    bytes += size;
    if (files > maxFiles || bytes > maxBytes)
      throw projectError("Project context exceeds its file read budget.");
    return {
      path: file.path,
      stat: { size, mtimeMs: Number(file.stat.mtimeMs) },
      read: () => {
        const content = visitPath(path, (lookup) => readRegularFile(lookup, file.stat));
        if (content === undefined) throw projectError("Project file disappeared before reading.");
        return content;
      },
    };
  };

  const glob = (pattern: string): string[] => {
    const parts = pattern.split("/");
    if (parts.includes("..")) throw projectError("Project globs require a path without parent segments.");
    if (identity === undefined) return [];
    const magic = parts.findIndex((part) => /[*?[{]/u.test(part));
    const portable = (path: string) => relative(root, resolve(root, path)).replaceAll("\\", "/");
    if (magic === -1) return inspect(pattern)?.stat.isFile() ? [portable(pattern)] : [];

    const prefix = parts.slice(0, magic).join("/") || ".";
    const matcher = new Bun.Glob(pattern.replace(/^(?:\.\/)+/u, ""));
    const matches: string[] = [];
    const recursive = pattern.includes("**");
    const depthLimit = recursive ? maxGlobDepth : parts.length - magic;
    const walk = (fd: number, name: string, depth: number): void => {
      const directory = procFdPath(fd);
      const entries = opendirSync(directory);
      try {
        for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
          visit();
          if (entry.name.includes("\uFFFD"))
            throw projectError("Project glob encountered an ambiguous directory entry.");
          const child = name ? `${name}/${entry.name}` : entry.name;
          const lookup = `${directory}/${entry.name}`;
          if (entry.isDirectory() && recursive && depth === depthLimit)
            throw projectError("Project glob exceeds the directory depth limit.");
          if (entry.isDirectory() && depth < depthLimit) {
            const stat = pathStat(lookup);
            if (!stat?.isDirectory()) throw projectError("Project directory changed during traversal.");
            withDirectory(lookup, stat, (childFd) => walk(childFd, child, depth + 1));
          } else if (matcher.match(child)) {
            const stat = pathStat(lookup);
            if (stat?.isSymbolicLink()) throw projectError("Project glob matched a symbolic link.");
            if (stat?.isFile()) matches.push(child);
          }
        }
      } finally {
        entries.closeSync();
      }
    };
    visitPath(prefix, (lookup, stat) => {
      if (stat.isDirectory()) withDirectory(lookup, stat, (fd) => walk(fd, portable(prefix), 1));
    });
    return matches.sort();
  };

  return { inspect, observe, glob, useRoot };
}

function projectLandofile(root: string, reader: ReturnType<typeof destinationReader>): unknown {
  const readYaml = (path: string) => {
    const file = reader.observe(path);
    const bytes = file.read();
    return {
      filePath: file.path,
      digest: landofileSourceDigest(bytes),
      content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  };
  const layers = landofileLayerPaths(root).flatMap(({ yamlPath, typescriptPath, ...position }) => {
    const path = relative(root, yamlPath);
    const yaml = reader.inspect(path);
    if (reader.inspect(relative(root, typescriptPath)) !== undefined)
      throw projectError(
        yaml ? "Ambiguous project Landofile layer." : "Project context requires a YAML Landofile.",
      );
    if (!yaml) return [];
    const { content } = readYaml(path);
    return [{ layer: { ...position, filePath: yaml.path }, content }];
  });
  if (layers.length === 0) return undefined;
  const result = Effect.runSyncExit(
    composeProjectLandofile(root, layers, (sourceRoot, source) =>
      readYaml(relative(root, resolve(sourceRoot, relativePath(source))).replaceAll("\\", "/")),
    ),
  );
  if (Exit.isFailure(result)) throw projectError("Could not read the declarative project Landofile.");
  const values = Array.from(sensitiveLandofileOccurrences(result.value), ({ value }) => value);
  return createRedactor("secrets", { values }).redactValue(result.value);
}

const singlePath = (args: readonly unknown[]) => {
  if (args.length !== 1) throw projectError("Project helper requires one path.");
  return relativePath(args[0]);
};

export const templateProjectContext = Effect.fnUntraced(function* (
  root: string,
  identity: TemplateDirectoryIdentity | undefined,
  openDirectory: OpenDirectory = openSync,
) {
  const rootFd =
    identity !== undefined &&
    identity.ino !== 0n &&
    identity.birthtimeNs !== 0n &&
    supportsProcFd({
      platform: process.platform,
      statfsSync,
      openSync,
      fstatSync: fdStat,
      closeSync,
    })
      ? yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              assertDestination(root, identity);
              return openVerifiedDirectory(root, identity, openDirectory);
            },
            catch: () => conflict(root),
          }),
          (fd) => Effect.sync(() => closeSync(fd)),
        )
      : undefined;
  const reader = destinationReader(root, identity, rootFd, openDirectory);
  const fileSession = new LandofileFileSession(
    { appRoot: root, sourceRoot: root, sourcePath: "template.yml", layer: "canonical" },
    DEFAULT_LANDOFILE_LOAD_POLICY,
    reader.observe,
  );
  const { load, text } = makeLandofileLoadHelperOverrides(fileSession);
  let landofile: { readonly value: unknown } | undefined;
  const context: Pick<TemplateScopes, "project" | "projectHelpers"> = {
    project:
      identity !== undefined
        ? {
            get landofile() {
              return reader.useRoot(() => {
                landofile ??= { value: projectLandofile(root, reader) };
                return landofile.value;
              });
            },
          }
        : {},
    projectHelpers: {
      "fs.exists": (args) => reader.inspect(singlePath(args)) !== undefined,
      "fs.isFile": (args) => reader.inspect(singlePath(args))?.stat.isFile() ?? false,
      "fs.isDir": (args) => reader.inspect(singlePath(args))?.stat.isDirectory() ?? false,
      glob: (args) => reader.glob(singlePath(args)),
      load: (args, options) => {
        if (
          typeof args[0] !== "string" ||
          args.length > 2 ||
          (args.length === 2 && (typeof args[1] !== "string" || !decoders.has(args[1])))
        )
          throw projectError("Project load requires a path and an optional file decoder.");
        return load(args, options);
      },
      text: (args, options) => {
        if (args.length !== 1) throw projectError("Project text requires one file reference.");
        return reader.useRoot(() => text(args, options));
      },
    },
  };
  return context;
});
