import type { BigIntStats } from "node:fs";
import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { type FileSnapshot, readVerifiedFile, resolveContainedPath } from "@lando/managed-file/publish";
import { orDieWithRole } from "@lando/sdk/command-result";
import { FileIoError } from "@lando/sdk/errors";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Schema } from "effect";
import type { ExportEntry } from "./plugin-build-package";

const OutputPath = Schema.String.check(
  Schema.makeFilter((value) =>
    value
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          !/[\\:<>"|?*]/u.test(part) &&
          !/[. ]$/u.test(part) &&
          ![...part].some((character) => character.charCodeAt(0) < 32),
      ),
  ),
);
const decodeOutputPath = Schema.decodeUnknownSync(OutputPath);

const fileError = (path: string, message: string, cause?: unknown, remediation?: string): FileIoError =>
  new FileIoError({
    message,
    path,
    ...(cause === undefined ? {} : { cause }),
    remediation:
      remediation ?? "Check the plugin directory for redirected paths or permission problems, then retry.",
  });

const io = <A>(path: string, message: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof FileIoError ? cause : fileError(path, message, cause)),
  });

const privateDirectory = async (path: string, access: PrivateFileAccess, created: boolean) => {
  const current = await lstat(path, { bigint: true });
  if (!current.isDirectory() || current.isSymbolicLink() || (await realpath(path)) !== path)
    throw fileError(path, "The plugin build directory is not a real directory at its expected path.");
  if (process.platform === "win32") {
    if (created) await access.enforce(path, "directory");
    await access.verify(path, "directory");
  } else if (current.uid !== BigInt(process.getuid?.() ?? -1) || (current.mode & 0o077n) !== 0n) {
    throw fileError(path, "The plugin build directory is not owner-only.");
  }
  return current;
};

interface BuildStage {
  readonly path: string;
  readonly identity: BigIntStats;
  readonly relative: string;
}

const openBuildStage = Effect.fnUntraced(function* (root: string) {
  const access = yield* PrivateFileAccessService;
  return yield* Effect.acquireRelease(
    io(root, "Unable to create a plugin build stage.", async () => {
      const path = await mkdtemp(join(root, ".lando-plugin-build.stage-"));
      const identity = await lstat(path, { bigint: true });
      try {
        await privateDirectory(path, access, true);
      } catch (cause) {
        // Only this empty directory was created; never clean a replacement.
        await removeStage({ path, identity });
        throw cause;
      }
      return { path, identity, relative: `./${basename(path)}` };
    }),
    (stage) =>
      io(stage.path, "Unable to remove the temporary plugin build stage.", () => removeStage(stage)).pipe(
        orDieWithRole("cleanup"),
      ),
  );
});

const checkBuildStage = async ({ path, identity }: Omit<BuildStage, "relative">) => {
  const current = await lstat(path, { bigint: true });
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    identity.ino === 0n ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino ||
    (await realpath(path)) !== path
  ) {
    throw fileError(path, "The plugin build stage was replaced; Lando will not use or remove it.");
  }
};

const removeStage = async (stage: Omit<BuildStage, "relative">) => {
  await checkBuildStage(stage);
  await rm(stage.path, { recursive: true, force: false });
};

const readOutput = async (root: string, path: string): Promise<FileSnapshot> => {
  const target = await resolveContainedPath({
    root,
    relativePath: path,
    allowMissingParents: true,
    checkTargetRegular: true,
  });
  const snapshot = await readVerifiedFile(target.absolutePath);
  if (snapshot.present && (await realpath(target.absolutePath)) !== target.absolutePath)
    throw fileError(path, "A plugin build output resolves to a different path.");
  return snapshot;
};

const checkedPaths = (paths: readonly string[], root: string) => {
  if (new Set(paths.map((path) => path.toLowerCase())).size !== paths.length)
    throw fileError(root, "Plugin build outputs contain ambiguous paths.");
};

const readStage = async (stage: BuildStage, entrypoints: ReadonlyArray<ExportEntry>) => {
  await checkBuildStage(stage);
  const files = new Map<string, { bytes: Uint8Array; digest: string }>();
  const walk = async (parent: string): Promise<void> => {
    const directory = join(stage.path, parent);
    if ((await realpath(directory)) !== directory) {
      throw fileError(directory, "A staged plugin build directory resolves to a different path.");
    }
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = decodeOutputPath(posix.join(parent, item.name));
      if (item.isDirectory()) await walk(path);
      else {
        const output = await readOutput(stage.path, path);
        if (!output.present) throw fileError(path, "A staged plugin build output disappeared.");
        files.set(path, output);
      }
    }
  };
  await walk("");
  checkedPaths([...files.keys()], stage.path);
  for (const expected of [
    "package.json",
    ...entrypoints.flatMap(({ js, dts }) => [js.slice(2), dts.slice(2)]),
  ]) {
    if (!files.has(expected)) throw fileError(expected, "The compiler did not emit a plugin entrypoint.");
  }
  return files;
};

export {
  type BuildStage,
  OutputPath,
  checkBuildStage,
  checkedPaths,
  fileError,
  io,
  openBuildStage,
  privateDirectory,
  readOutput,
  readStage,
};
