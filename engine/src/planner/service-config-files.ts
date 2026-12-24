import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { mountedEntry, mountedFileBytes, mountedMissing } from "@lando/landofile/candidate-root";
import { assertUnderRoot } from "@lando/landofile/include-guard";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError } from "@lando/sdk/errors";
import { type ServiceFileConfig, type ServicePlan, validationIssue } from "@lando/sdk/schema";
import { Effect } from "effect";

export interface ServiceConfigSource {
  readonly key: "server" | "dir" | "php";
  readonly authored: string;
  readonly source: string;
  readonly digest: string;
}

// A recipe candidate's files are mounted in memory; every other path is on disk.
const kindOf = async (path: string): Promise<{ readonly file: boolean; readonly directory: boolean }> => {
  const mounted = mountedEntry(path);
  if (mounted === undefined) {
    const found = await stat(path);
    return { file: found.isFile(), directory: found.isDirectory() };
  }
  if (mounted.kind === "missing") throw mountedMissing(path);
  return { file: mounted.kind === "file", directory: mounted.kind === "directory" };
};
const entriesOf = async (directory: string): Promise<readonly string[]> => {
  const mounted = mountedEntry(directory);
  if (mounted === undefined) return readdir(directory);
  if (mounted.kind !== "directory") throw mountedMissing(directory);
  return mounted.names;
};
const canonicalOf = (path: string): Promise<string> =>
  mountedEntry(path) === undefined ? realpath(path) : kindOf(path).then(() => path);
const bytesOf = async (path: string): Promise<Uint8Array> => mountedFileBytes(path) ?? (await readFile(path));

/**
 * An image never contains the author's `php.ini`, so its digest identifies the mount instead of the
 * build: an edit replaces the container and keeps the image.
 */
export const withPhpConfigIdentity = (
  mounts: ServicePlan["mounts"],
  sources: ReadonlyArray<ServiceConfigSource>,
  appRoot: string,
): ServicePlan["mounts"] => {
  const php = sources.find(({ key }) => key === "php");
  if (php === undefined) return mounts;
  const source = resolve(appRoot, php.authored);
  return mounts.map((mount) =>
    mount.type === "bind" && mount.source === source ? { ...mount, sourceIdentity: php.digest } : mount,
  );
};

export const resolveServiceConfigSources = Effect.fnUntraced(function* (input: {
  readonly appRoot: string;
  readonly serviceName: string;
  readonly configFiles: ServiceFileConfig | undefined;
}): Effect.fn.Return<ReadonlyArray<ServiceConfigSource>, LandofileValidationError> {
  const sources: ServiceConfigSource[] = [];
  for (const key of ["server", "dir", "php"] as const) {
    const authored = input.configFiles?.[key];
    if (authored === undefined) continue;
    const issue = `services.${input.serviceName}.configFiles.${key}`;
    const validationError = (message: string): LandofileValidationError =>
      new LandofileValidationError({
        message: `${issue} ${message}`,
        remediation: "Use a readable source inside the app and a path relative to the app root.",
        file: input.appRoot,
        issues: [validationIssue(["services", input.serviceName, "configFiles", key], message)],
      });
    const io = <A>(path: string, operation: () => Promise<A>): Effect.Effect<A, LandofileValidationError> =>
      Effect.tryPromise({
        try: operation,
        catch: () =>
          validationError(
            `path ${path} is missing, unreadable, or a dangling symlink. Create a readable source inside the app and repair any broken symlinks.`,
          ),
      });
    const contained = (path: string, entry: string): Effect.Effect<string, LandofileValidationError> =>
      Effect.tryPromise({
        try: () => assertUnderRoot(input.appRoot, path, entry),
        catch: () =>
          validationError(
            `path ${entry} must stay inside the app root. Move the source inside the app and use a path relative to the app root.`,
          ),
      });
    const fileDigest = (path: string, entry: string): Effect.Effect<string, LandofileValidationError> =>
      io(entry, () => bytesOf(path)).pipe(Effect.map((bytes) => sha256Hex(bytes)));

    if (authored.length === 0) {
      return yield* Effect.fail(
        validationError(
          "path must be a non-empty path relative to the app root. Use a readable source inside the app.",
        ),
      );
    }
    if (isAbsolute(authored) || authored.startsWith("~")) {
      return yield* Effect.fail(
        validationError(
          `path ${authored} must not be absolute or start with ~. Use a path relative to the app root.`,
        ),
      );
    }
    const source = yield* contained(resolve(input.appRoot, authored), authored);
    const sourceKind = yield* io(authored, () => kindOf(source));
    const expectedKind = { server: "regular file", dir: "directory", php: "regular file" } as const;
    const correctKind = { server: sourceKind.file, dir: sourceKind.directory, php: sourceKind.file };
    if (!correctKind[key]) {
      return yield* Effect.fail(
        validationError(
          `path ${authored} must be a ${expectedKind[key]}. Use a readable ${expectedKind[key]} inside the app root.`,
        ),
      );
    }

    const walk = Effect.fnUntraced(function* (
      directory: string,
      relativeDirectory: string,
      ancestors: ReadonlyArray<string>,
    ): Effect.fn.Return<ReadonlyArray<string>, LandofileValidationError> {
      const entries = yield* io(relativeDirectory || authored, () => entriesOf(directory));
      const records: string[] = [];
      for (const name of entries) {
        const relativeEntry = relativeDirectory ? `${relativeDirectory}/${name}` : name;
        const candidate = join(directory, name);
        const canonical = yield* io(relativeEntry, () => canonicalOf(candidate));
        const path = yield* contained(canonical, relativeEntry);
        const entryKind = yield* io(relativeEntry, () => kindOf(path));
        if (entryKind.directory) {
          if (ancestors.includes(path)) {
            return yield* Effect.fail(
              validationError(
                `entry ${relativeEntry} creates a directory symlink cycle. Remove the cyclic link and use a directory inside the app.`,
              ),
            );
          }
          records.push(...(yield* walk(path, relativeEntry, [...ancestors, path])));
        } else if (entryKind.file) {
          const digest = yield* fileDigest(path, relativeEntry);
          records.push(`${relativeEntry}\0${digest}\n`);
        } else {
          return yield* Effect.fail(
            validationError(
              `entry ${relativeEntry} is not a regular file or directory. Replace it with a readable file or directory inside the app.`,
            ),
          );
        }
      }
      return records;
    });

    const digest = yield* {
      server: () => fileDigest(source, authored),
      php: () => fileDigest(source, authored),
      dir: () =>
        walk(source, "", [source]).pipe(Effect.map((records) => sha256Hex([...records].sort().join("")))),
    }[key]();
    sources.push({ key, authored, source, digest });
  }
  return sources;
});
