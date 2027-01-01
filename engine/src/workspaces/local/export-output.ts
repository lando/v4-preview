import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { GitRepositoryError } from "@lando/git/repository-error";
import { writeAccessVerdict } from "@lando/paths/private-write";
import { WorkspaceExportError } from "@lando/sdk/errors";
import { Effect } from "effect";

interface PatchOutput {
  readonly output: string;
  readonly source: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly recheck: Effect.Effect<void, GitRepositoryError | WorkspaceExportError>;
}

const unsafe = () =>
  new WorkspaceExportError({
    reason: "output-unsafe",
    message: "The patch destination could not be verified or published safely.",
    remediation:
      "Choose a new file in a directory you own on a Linux filesystem that supports anonymous temporary files.",
  });

const unstable = () =>
  new WorkspaceExportError({
    reason: "unstable",
    message: "The staged patch changed before publication.",
    remediation: "Retry the export with the workspace stopped.",
  });

const exists = () =>
  new WorkspaceExportError({
    reason: "output-exists",
    message: "The patch destination already exists.",
    remediation: "Choose a different output path.",
  });

const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof WorkspaceExportError ? cause : unsafe()),
  }).pipe(Effect.uninterruptible);

const cleanup = (run: () => Promise<void>) => Effect.promise(() => run().catch(() => undefined));

const assertParent = async (path: string, directory: FileHandle) => {
  const before = await directory.stat({ bigint: true });
  const current = await lstat(path, { bigint: true });
  if (
    !current.isDirectory() ||
    before.dev !== current.dev ||
    before.ino !== current.ino ||
    current.uid !== BigInt(process.getuid?.() ?? -1) ||
    // No owner candidates for a private-group exception: patch directories must exclude all group writes.
    !writeAccessVerdict(current.mode, [], current.gid).private ||
    (await realpath(path)) !== path
  )
    throw unsafe();
};

const copyStage = async (input: PatchOutput, file: FileHandle, to: FileHandle) => {
  const info = await file.stat();
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o7777) !== 0o600 ||
    info.size !== input.bytes
  )
    throw unstable();
  const buffer = new Uint8Array(64 * 1024);
  const hash = new Bun.CryptoHasher("sha256");
  let total = 0;
  while (total < input.bytes) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, input.bytes - total), total);
    if (!bytesRead) throw unstable();
    hash.update(buffer.subarray(0, bytesRead));
    await to.writeFile(buffer.subarray(0, bytesRead));
    total += bytesRead;
  }
  if (hash.digest("hex") !== input.sha256) throw unstable();
  await to.chmod(0o600);
  await to.sync();
};

// Linux linkat follows the proc descriptor only on the source side. It never replaces the target.
const publishAnonymous = async (file: FileHandle, directory: FileHandle, name: string) => {
  const { dlopen } = await import("bun:ffi");
  const libc = dlopen("libc.so.6", {
    linkat: { args: ["i32", "ptr", "i32", "ptr", "i32"], returns: "i32" },
  });
  try {
    const AT_FDCWD = -100;
    const AT_SYMLINK_FOLLOW = 0x400;
    if (
      libc.symbols.linkat(
        AT_FDCWD,
        Buffer.from(`/proc/self/fd/${file.fd}\0`),
        directory.fd,
        Buffer.from(`${name}\0`),
        AT_SYMLINK_FOLLOW,
      ) !== 0
    ) {
      const leaf = await lstat(`/proc/self/fd/${directory.fd}/${name}`);
      if (!leaf.isSymbolicLink()) throw exists();
      throw unsafe();
    }
  } finally {
    libc.close();
  }
};

/** No temporary pathname in the destination, even on a crash or when the source is on another filesystem. */
export const publishPatch = Effect.fnUntraced(function* (input: PatchOutput) {
  if (process.platform !== "linux" || input.output.includes("\0") || resolve(input.output) !== input.output)
    return yield* unsafe();
  const parent = dirname(input.output);
  const acquire = (openFile: () => Promise<FileHandle>) =>
    Effect.acquireRelease(io(openFile), (file) => cleanup(() => file.close()));
  const directory = yield* acquire(() =>
    open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
  );
  yield* io(() => assertParent(parent, directory));
  const staged = yield* acquire(() =>
    open(input.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  const O_TMPFILE = 0o20000000 | constants.O_DIRECTORY;
  const anonymous = yield* acquire(() =>
    open(`/proc/self/fd/${directory.fd}`, O_TMPFILE | constants.O_RDWR, 0o600),
  );
  yield* io(() => copyStage(input, staged, anonymous));
  yield* input.recheck;
  yield* io(async () => {
    const info = await anonymous.stat();
    if (!info.isFile() || info.nlink !== 0 || (info.mode & 0o7777) !== 0o600 || info.size !== input.bytes)
      throw unstable();
    await assertParent(parent, directory);
    await publishAnonymous(anonymous, directory, basename(input.output));
  });
}, Effect.scoped);
