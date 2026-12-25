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
import { join, relative, resolve, sep } from "node:path";
import { LINUX_O_PATH, procFdPath, supportsProcFd } from "@lando/engine/host/proc-fd";
import { sensitiveLandofileOccurrences } from "@lando/landofile/authored-literal";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { makeLandofileLoadHelperOverrides } from "@lando/landofile/load-expression-decoders";
import { DEFAULT_LANDOFILE_LOAD_POLICY, LandofileFileSession } from "@lando/landofile/load-expression-file";
import { normalizeEnvironmentSites } from "@lando/landofile/normalize-environment-sites";
import type { SourceDocument } from "@lando/landofile/provenance";
import { composeProjectLandofileDocument } from "@lando/landofile/root-compile";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { isCreateStageName } from "@lando/managed-file/staged-create";
import { isPathWithin } from "@lando/paths";
import { TemplateProjectReadError, type TemplateScopes } from "@lando/scaffold/template";
import { isErrnoCode } from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Exit, Result } from "effect";
import { type TemplateDirectoryIdentity, conflict, sameDestination } from "./files";
import { templateFragmentPath } from "./instance-name";
import { emptyFragment } from "./lando-candidate";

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

export type ProjectReadStrategy = "fd" | "path";

const fileUnchanged = (observed: BigIntStats, stat: BigIntStats): boolean =>
  stat.isFile() &&
  sameDestination(observed, stat) &&
  stat.size === observed.size &&
  stat.mtimeNs === observed.mtimeNs &&
  stat.ctimeNs === observed.ctimeNs;

function readRegularFileFd(path: string, observed: BigIntStats): Uint8Array {
  const lookup = openSync(path, LINUX_O_PATH | constants.O_NOFOLLOW);
  try {
    if (!fileUnchanged(observed, fdStat(lookup))) throw projectError("Project file changed during open.");
    return readRegularFile(procFdPath(lookup), observed, "fd");
  } finally {
    closeSync(lookup);
  }
}

// Without an anchored descriptor, comparing lstat to fstat detects a swap rather than preventing it.
function readRegularFile(path: string, observed: BigIntStats, strategy: ProjectReadStrategy): Uint8Array {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (strategy === "path" ? constants.O_NOFOLLOW : 0);
  const fd = openSync(path, flags);
  try {
    if (!fileUnchanged(observed, fdStat(fd))) throw projectError("Project file changed during open.");
    const bytes = new Uint8Array(Number(observed.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const afterPath = strategy === "path" ? pathStat(path) : undefined;
    if (
      offset !== bytes.length ||
      !fileUnchanged(observed, fdStat(fd)) ||
      (strategy === "path" && (afterPath === undefined || !fileUnchanged(observed, afterPath)))
    )
      throw projectError("Project file changed during read.");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function destinationReader(
  root: string,
  identity: TemplateDirectoryIdentity | undefined,
  strategy: ProjectReadStrategy,
  rootFd: number | undefined,
  openDirectory: OpenDirectory,
) {
  let files = 0;
  let bytes = 0;
  let visits = 0;
  const visit = () => {
    if (++visits > maxVisits) throw projectError("Project context exceeds its traversal budget.");
  };
  const useRoot = <A>(use: (parent: number | string) => A): A | undefined => {
    if (identity === undefined) return undefined;
    if (strategy === "fd") {
      if (rootFd === undefined)
        throw projectError("Project reads require a verified destination identity and directory handles.");
      assertDestination(root, identity);
      if (!sameDestination(identity, fdStat(rootFd)))
        throw projectError("Project destination handle changed.");
      const value = use(rootFd);
      assertDestination(root, identity);
      return value;
    }
    // Path-based strategy detects a root or directory swap via before/after lstat checks rather than preventing it.
    if (identity.ino === 0n) throw projectError("Project reads require a verified destination identity.");
    assertDestination(root, identity);
    const value = use(root);
    assertDestination(root, identity);
    return value;
  };
  const withDirectory = <A>(
    path: string,
    expected: TemplateDirectoryIdentity,
    use: (parent: number | string) => A,
  ): A => {
    if (strategy === "fd") {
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
    }
    const before = pathStat(path);
    if (!before?.isDirectory() || before.isSymbolicLink() || !sameDestination(expected, before))
      throw projectError("Project directory changed during traversal.");
    const result = use(path);
    const after = pathStat(path);
    if (!after?.isDirectory() || after.isSymbolicLink() || !sameDestination(expected, after))
      throw projectError("Project directory changed during traversal.");
    return result;
  };
  const parentLookup = (parent: number | string, child: string): string =>
    typeof parent === "number" ? `${procFdPath(parent)}/${child}` : join(parent, child);
  const parentStat = (parent: number | string): BigIntStats => {
    if (typeof parent === "number") return fdStat(parent);
    const current = pathStat(parent);
    if (current === undefined) throw projectError("Project directory disappeared during traversal.");
    return current;
  };
  const visitPath = <A>(
    path: string,
    use: (lookup: string, stat: BigIntStats, canonical: string) => A,
  ): A | undefined => {
    const canonical = resolve(root, relativePath(path));
    if (!isPathWithin(root, canonical)) throw projectError("Project path escapes the destination.");
    const parts = relative(root, canonical).split(sep).filter(Boolean);
    const descend = (parent: number | string, index: number): A | undefined => {
      const part = parts[index];
      if (part === undefined) return use(parentLookup(parent, "."), parentStat(parent), canonical);
      visit();
      const lookup = parentLookup(parent, part);
      const stat = pathStat(lookup);
      if (stat?.isSymbolicLink()) throw projectError("Project paths must not traverse symbolic links.");
      if (stat === undefined) return undefined;
      if (index === parts.length - 1) return use(lookup, stat, canonical);
      if (!stat.isDirectory()) return undefined;
      return withDirectory(lookup, stat, (child) => descend(child, index + 1));
    };
    return useRoot((parent) => descend(parent, 0));
  };

  const readFile = (path: string, observed: BigIntStats) =>
    strategy === "fd" ? readRegularFileFd(path, observed) : readRegularFile(path, observed, strategy);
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
        const content = visitPath(path, (lookup) => readFile(lookup, file.stat));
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
    const walk = (parent: number | string, name: string, depth: number): void => {
      const directory = typeof parent === "number" ? procFdPath(parent) : parent;
      const entries = opendirSync(directory);
      try {
        for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
          // What a killed create left behind is not part of the project.
          if (name === "" && entry.isDirectory() && isCreateStageName(entry.name)) continue;
          visit();
          if (entry.name.includes("\uFFFD"))
            throw projectError("Project glob encountered an ambiguous directory entry.");
          const child = name ? `${name}/${entry.name}` : entry.name;
          const lookup = parentLookup(parent, entry.name);
          if (entry.isDirectory() && recursive && depth === depthLimit)
            throw projectError("Project glob exceeds the directory depth limit.");
          if (entry.isDirectory() && depth < depthLimit) {
            const stat = pathStat(lookup);
            if (!stat?.isDirectory() || stat.isSymbolicLink())
              throw projectError("Project directory changed during traversal.");
            withDirectory(lookup, stat, (childParent) => walk(childParent, child, depth + 1));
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
      if (stat.isDirectory()) withDirectory(lookup, stat, (parent) => walk(parent, portable(prefix), 1));
    });
    return matches.sort();
  };

  return { inspect, observe, glob, useRoot };
}

/** List the services the root Landofile layers declare before the ones only an include adds. */
function rootServicesFirst(value: unknown, documents: readonly SourceDocument[]): unknown {
  if (!isPlainRecord(value) || !isPlainRecord(value.services)) return value;
  const { services } = value;
  const declared = documents.flatMap(({ include, document }) =>
    include === undefined && isPlainRecord(document) && isPlainRecord(document.services)
      ? Object.keys(document.services)
      : [],
  );
  const names = new Set([
    ...declared.filter((name) => Object.hasOwn(services, name)),
    ...Object.keys(services),
  ]);
  return { ...value, services: Object.fromEntries([...names].map((name) => [name, services[name]])) };
}

/** Read each project YAML file once, so every view of the project shares one read budget and one snapshot. */
const readYamlOnce = (reader: ReturnType<typeof destinationReader>) => {
  const read = (path: string) => {
    const file = reader.observe(path);
    const bytes = file.read();
    return {
      filePath: file.path,
      digest: landofileSourceDigest(bytes),
      content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  };
  const files = new Map<string, ReturnType<typeof read>>();
  return (path: string) => {
    const file = files.get(path) ?? read(path);
    files.set(path, file);
    return file;
  };
};

/** Compose the project's Landofile as it would be without the fragments in `omitted`. */
function projectLandofile(
  root: string,
  reader: ReturnType<typeof destinationReader>,
  readYaml: ReturnType<typeof readYamlOnce>,
  omitted: ReadonlySet<string>,
): unknown {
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
    composeProjectLandofileDocument(root, layers, (sourceRoot, source) => {
      const path = relative(root, resolve(sourceRoot, relativePath(source))).replaceAll("\\", "/");
      return omitted.has(path) ? emptyFragment(join(root, path)) : readYaml(path);
    }),
  );
  if (Exit.isFailure(result)) throw projectError("Could not read the declarative project Landofile.");
  const { value: composed, provenance } = result.value;
  // A single layer keeps KEY=value lists as authored; expressions always read a mapping.
  const normalized = Result.try({
    try: () => normalizeEnvironmentSites({ value: composed, origins: provenance.origins }).value,
    catch: () => projectError("Could not read the declarative project Landofile."),
  });
  const value = rootServicesFirst(
    Result.getOrThrowWith(normalized, (error) => error),
    provenance.documents,
  );
  const values = Array.from(sensitiveLandofileOccurrences(value), ({ value }) => value);
  return createRedactor("secrets", { values }).redactValue(value);
}

const singlePath = (args: readonly unknown[]) => {
  if (args.length !== 1) throw projectError("Project helper requires one path.");
  return relativePath(args[0]);
};

export interface TemplateProjectContextOptions {
  readonly openDirectory?: OpenDirectory;
  readonly strategy?: ProjectReadStrategy;
}

/**
 * What the template with `instances` reads as its project. The fragments those instances own are left out, so a
 * repeat run sees the project its first run saw instead of what that run added.
 */
export type TemplateProjectView = (
  ...instances: readonly string[]
) => Pick<TemplateScopes, "project" | "projectHelpers">;

export const templateProjectContext = Effect.fnUntraced(function* (
  root: string,
  identity: TemplateDirectoryIdentity | undefined,
  options: TemplateProjectContextOptions = {},
) {
  const openDirectory = options.openDirectory ?? openSync;
  const procFdAvailable = supportsProcFd({
    platform: process.platform,
    statfsSync,
    openSync,
    fstatSync: fdStat,
    closeSync,
  });
  const strategy: ProjectReadStrategy = options.strategy ?? (procFdAvailable ? "fd" : "path");
  const rootFd =
    strategy === "fd" &&
    identity !== undefined &&
    identity.ino !== 0n &&
    identity.birthtimeNs !== 0n &&
    procFdAvailable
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
  const reader = destinationReader(root, identity, strategy, rootFd, openDirectory);
  const fileSession = new LandofileFileSession(
    { appRoot: root, sourceRoot: root, sourcePath: "template.yml", layer: "canonical" },
    DEFAULT_LANDOFILE_LOAD_POLICY,
    reader.observe,
  );
  const { load, text } = makeLandofileLoadHelperOverrides(fileSession);
  const readYaml = readYamlOnce(reader);
  const view: TemplateProjectView = (...instances) => {
    const omitted = new Set(instances.map(templateFragmentPath));
    let landofile: Result.Result<unknown, TemplateProjectReadError> | undefined;
    const readLandofile = () =>
      reader.useRoot(() => {
        landofile ??= Result.try({
          try: () => projectLandofile(root, reader, readYaml, omitted),
          catch: (cause) => {
            if (cause instanceof TemplateProjectReadError) return cause;
            throw cause;
          },
        });
        return landofile;
      });
    return {
      project:
        identity !== undefined
          ? {
              get landofile() {
                const read = readLandofile();
                return read === undefined ? undefined : Result.getOrThrowWith(read, (error) => error);
              },
            }
          : {},
      projectHelpers: {
        // A member of `project` would fail too: reading the scope reads its Landofile.
        landofileReadable: (args) => {
          if (args.length > 0) throw projectError("landofileReadable takes no arguments.");
          const read = readLandofile();
          return read === undefined || Result.isSuccess(read);
        },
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
  };
  return view;
});
