import { appendFile, lstat as nodeLstat, mkdir as nodeMkdir, rename } from "node:fs/promises";
import { FileIoError, FileNotFoundError, FilePermissionError } from "@lando/sdk/errors";
import { type FileStat, FileSystem, type FileSystemError } from "@lando/sdk/services";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { type Context, Effect, Layer, Stream } from "effect";

const permissionCodes = new Set(["EACCES", "EPERM"]);

const codeFrom = (cause: unknown): string | undefined => {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const code = (cause as { readonly code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
};

const messageFrom = (cause: unknown, fallback: string): string =>
  cause instanceof Error ? cause.message : fallback;

const fileError = (path: string, cause: unknown, fallback: string): FileSystemError => {
  const code = codeFrom(cause);
  if (code === "ENOENT") {
    return new FileNotFoundError({ message: messageFrom(cause, fallback), path, cause });
  }
  if (code !== undefined && permissionCodes.has(code)) {
    return new FilePermissionError({ message: messageFrom(cause, fallback), path, cause });
  }
  return new FileIoError({
    message: messageFrom(cause, fallback),
    path,
    cause,
    remediation:
      "Ensure the reported path exists and is readable/writable by this user, then re-run the command.",
  });
};

const notFound = (path: string): FileNotFoundError =>
  new FileNotFoundError({ message: `File not found: ${path}`, path });

const isFileSystemError = (cause: unknown): cause is FileSystemError =>
  cause instanceof FileNotFoundError || cause instanceof FilePermissionError || cause instanceof FileIoError;

export const mapFileError =
  (path: string, fallback: string) =>
  (cause: unknown): FileSystemError =>
    isFileSystemError(cause) ? cause : fileError(path, cause, fallback);

const joinPath = (base: string, child: string): string =>
  base.endsWith("/") ? `${base}${child}` : `${base}/${child}`;

async function* readChunks(path: string): AsyncGenerator<Uint8Array> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw notFound(path);
  }

  const reader = file.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

const readText = async (path: string): Promise<string> => {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw notFound(path);
  }
  // exists() caches size zero for virtual files; read with an uninspected BunFile.
  return await Bun.file(path).text();
};

const write = async (path: string, content: string | Uint8Array): Promise<void> => {
  await Bun.write(path, content);
};

type AtomicReplace = (source: string, destination: string) => Promise<void>;

export const writeAtomicFile = async (
  path: string,
  content: string | Uint8Array,
  replace: AtomicReplace = rename,
  options: { readonly mode?: 0o644 | 0o755 } = {},
): Promise<void> => writeFileAtomic(path, content, { ...options, renameFile: replace });

const stat = async (path: string): Promise<FileStat> => {
  // Bun.file(path).exists() returns false for directories, so stat directly.
  try {
    const stats = await Bun.file(path).stat();
    return {
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      uid: stats.uid,
      gid: stats.gid,
      mode: stats.mode,
      nlink: stats.nlink,
      dev: stats.dev,
      ino: stats.ino,
    };
  } catch (cause) {
    if (codeFrom(cause) === "ENOENT") {
      throw notFound(path);
    }
    throw cause;
  }
};

const lstat = async (path: string): Promise<FileStat> => {
  try {
    const stats = await nodeLstat(path);
    return {
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      isSymbolicLink: stats.isSymbolicLink(),
      uid: stats.uid,
      gid: stats.gid,
      mode: stats.mode,
      nlink: stats.nlink,
      dev: stats.dev,
      ino: stats.ino,
    };
  } catch (cause) {
    if (codeFrom(cause) === "ENOENT") {
      throw notFound(path);
    }
    throw cause;
  }
};

const mkdir = async (path: string): Promise<void> => {
  await nodeMkdir(path, { recursive: true, mode: 0o755 });
};

const readDir = async (path: string): Promise<ReadonlyArray<string>> => {
  const entries: string[] = [];
  for await (const entry of new Bun.Glob("*").scan({ cwd: path, onlyFiles: false, dot: true })) {
    entries.push(entry);
  }
  return entries.sort();
};

const remove = async (path: string): Promise<void> => {
  const file = Bun.file(path);
  if (await file.exists()) {
    await file.delete();
    return;
  }

  // Preserve no-op semantics when Bun.Glob.scan reports a missing path.
  try {
    for await (const entry of new Bun.Glob("**/*").scan({ cwd: path, onlyFiles: true, dot: true })) {
      await Bun.file(joinPath(path, entry)).delete();
    }
  } catch (err) {
    if (codeFrom(err) === "ENOENT") return;
    throw err;
  }
};

const fileSystemService: Context.Service.Shape<typeof FileSystem> = FileSystem.of({
  read: (path) => Stream.fromAsyncIterable(readChunks(path), mapFileError(path, `Failed to read ${path}`)),
  readText: (path) =>
    Effect.tryPromise({
      try: () => readText(path),
      catch: mapFileError(path, `Failed to read ${path}`),
    }),
  write: (path, content) =>
    Effect.tryPromise({
      try: () => write(path, content),
      catch: mapFileError(path, `Failed to write ${path}`),
    }),
  append: (path, content) =>
    Effect.tryPromise({
      try: () => appendFile(path, content),
      catch: mapFileError(path, `Failed to append to ${path}`),
    }),
  writeAtomic: (path, content, options) =>
    Effect.uninterruptible(
      Effect.tryPromise({
        try: () => writeAtomicFile(path, content, rename, options),
        catch: mapFileError(path, `Failed to write ${path}`),
      }),
    ),
  exists: (path) =>
    Effect.tryPromise({
      try: async () => {
        try {
          await Bun.file(path).stat();
          return true;
        } catch (cause) {
          if (codeFrom(cause) === "ENOENT") {
            return false;
          }
          throw cause;
        }
      },
      catch: mapFileError(path, `Failed to check ${path}`),
    }),
  stat: (path) =>
    Effect.tryPromise({
      try: () => stat(path),
      catch: mapFileError(path, `Failed to stat ${path}`),
    }),
  lstat: (path) =>
    Effect.tryPromise({
      try: () => lstat(path),
      catch: mapFileError(path, `Failed to lstat ${path}`),
    }),
  mkdir: (path) =>
    Effect.tryPromise({
      try: () => mkdir(path),
      catch: mapFileError(path, `Failed to create ${path}`),
    }),
  remove: (path) =>
    Effect.tryPromise({
      try: () => remove(path),
      catch: mapFileError(path, `Failed to remove ${path}`),
    }),
  readDir: (path) =>
    Effect.tryPromise({
      try: () => readDir(path),
      catch: mapFileError(path, `Failed to list ${path}`),
    }),
  readFile: (path) => fileSystemService.readText(path),
  writeFile: (path, content) => fileSystemService.write(path, content),
});

export const layer = Layer.succeed(FileSystem, fileSystemService);
