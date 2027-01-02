import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { walkPrivateAncestry, writeAccessVerdict } from "@lando/paths/private-write";
import { Effect, Schema } from "effect";

class PrivateCopyError extends Schema.TaggedError<PrivateCopyError>()("PrivateCopyError", {
  reason: Schema.Literals(["unsafe", "changed", "exists", "unverified"]),
  remediation: Schema.NonEmptyString,
}) {}

const remediation: Record<PrivateCopyError["reason"], string> = {
  unsafe: "Choose a private directory you own on a Linux filesystem that supports anonymous temporary files.",
  changed: "Check the source file and retry with a fresh copy of the expected bytes.",
  exists: "Choose a new output path. The existing destination was left untouched.",
  unverified: "Inspect the destination before retrying. The file may already have been published.",
};
const failure = (reason: PrivateCopyError["reason"]) =>
  new PrivateCopyError({ reason, remediation: remediation[reason] });

const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof PrivateCopyError ? cause : failure("unsafe")),
  }).pipe(Effect.uninterruptible);

const acquire = (openFile: () => Promise<FileHandle>) =>
  Effect.acquireRelease(io(openFile), (file) => Effect.promise(() => file.close().catch(() => undefined)));

const descriptor = (file: FileHandle) => `/proc/self/fd/${file.fd}`;
const sameFile = (a: BigIntStats, b: BigIntStats) => a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;

// Anchor each lookup to the previous handle. O_PATH does not require read access
// to search-only ancestors. Keep all handles until the linked file is verified.
const pinDirectories = Effect.fnUntraced(function* (parent: string, user: number) {
  const O_PATH = 0o10000000;
  const flags = (path: string) =>
    (path === parent ? constants.O_RDONLY : O_PATH) | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const handles = new Map<string, FileHandle>();
  let current = yield* acquire(() => open("/", flags("/")));
  let path = "/";
  handles.set(path, current);
  for (const part of parent.split("/").filter(Boolean)) {
    const next = join(descriptor(current), part);
    path = join(path, part);
    current = yield* acquire(() => open(next, flags(path)));
    handles.set(path, current);
  }
  const directory = current;
  const verify = async () => {
    const stats = new Map<string, BigIntStats>();
    for (const [name, handle] of handles) {
      const held = await handle.stat({ bigint: true });
      const named = await lstat(name, { bigint: true });
      if (!held.isDirectory() || !sameFile(held, named)) throw failure("unsafe");
      stats.set(name, held);
    }
    const leaf = stats.get(parent);
    if (!leaf || leaf.uid !== BigInt(user) || !writeAccessVerdict(leaf.mode, [], leaf.gid).private)
      throw failure("unsafe");
    // Existing exports allow a private destination below shared ancestors.
    // Such a publication cannot attest to ownership of the full path.
    const ancestry = await walkPrivateAncestry(parent, {
      user,
      lstat: (name) => {
        const value = stats.get(name);
        if (!value) throw failure("unsafe");
        return value;
      },
    });
    return ancestry.status === "complete" && ancestry.path === parent
      ? { dev: leaf.dev, ino: leaf.ino }
      : undefined;
  };
  return { directory, verify };
});

interface PrivateCopy<E> {
  readonly output: string;
  readonly source: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly recheck: Effect.Effect<void, E>;
}

const digest = async (file: FileHandle, bytes: number, to?: FileHandle) => {
  const buffer = new Uint8Array(64 * 1024);
  const hash = new Bun.CryptoHasher("sha256");
  let total = 0;
  while (total < bytes) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, bytes - total), total);
    if (!bytesRead) throw failure("changed");
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    if (to) await to.writeFile(chunk);
    total += bytesRead;
  }
  return hash.digest("hex");
};

const checkFile = async (file: FileHandle, bytes: number, links: bigint, user: number) => {
  const info = await file.stat({ bigint: true });
  if (
    !info.isFile() ||
    info.nlink !== links ||
    info.uid !== BigInt(user) ||
    (info.mode & 0o7777n) !== 0o600n ||
    info.size !== BigInt(bytes)
  )
    throw failure("changed");
  return info;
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
        Buffer.from(`${descriptor(file)}\0`),
        directory.fd,
        Buffer.from(`${name}\0`),
        AT_SYMLINK_FOLLOW,
      ) !== 0
    ) {
      const leaf = await lstat(join(descriptor(directory), name));
      if (!leaf.isSymbolicLink()) throw failure("exists");
      throw failure("unsafe");
    }
  } finally {
    libc.close();
  }
};

/**
 * Publish a private, fresh copy only. Origin describes this observation while the
 * original Linux file is open. It is neither a durable receipt nor a guarantee
 * against later changes by another process running as this user.
 */
export const publishPrivateCopy = Effect.fnUntraced(function* <E>(input: PrivateCopy<E>) {
  const { output, bytes, sha256 } = input;
  const user = process.getuid?.();
  if (
    process.platform !== "linux" ||
    user === undefined ||
    output.includes("\0") ||
    resolve(output) !== output ||
    !basename(output) ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  )
    return yield* failure("unsafe");
  const { directory, verify } = yield* pinDirectories(dirname(output), user);
  const initialParent = yield* io(verify);
  const staged = yield* acquire(() =>
    open(input.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  const O_TMPFILE = 0o20000000 | constants.O_DIRECTORY;
  const file = yield* acquire(() => open(descriptor(directory), O_TMPFILE | constants.O_RDWR, 0o600));
  yield* io(async () => {
    await checkFile(staged, bytes, 1n, user);
    if ((await digest(staged, bytes, file)) !== sha256) throw failure("changed");
    await file.chmod(0o600);
    await file.sync();
  });
  yield* input.recheck;
  return yield* io(async () => {
    const anonymous = await checkFile(file, bytes, 0n, user);
    const beforeLink = await verify();
    const name = basename(output);
    await publishAnonymous(file, directory, name);
    // Never undo a successful link by name. The user may have replaced it.
    try {
      const before = await checkFile(file, bytes, 1n, user);
      const actual = await digest(file, bytes);
      const after = await checkFile(file, bytes, 1n, user);
      const afterLink = await verify();
      const linked = await lstat(join(descriptor(directory), name), { bigint: true });
      const named = await lstat(output, { bigint: true });
      if (
        actual !== sha256 ||
        !sameFile(anonymous, after) ||
        !sameFile(after, linked) ||
        !sameFile(after, named) ||
        named.nlink !== 1n ||
        before.ctimeNs !== after.ctimeNs ||
        named.ctimeNs !== after.ctimeNs
      )
        throw failure("unverified");
      const origin =
        initialParent && beforeLink && afterLink
          ? {
              output,
              parent: afterLink,
              dev: after.dev,
              ino: after.ino,
              ctimeNs: after.ctimeNs,
              bytes,
              sha256: actual,
            }
          : undefined;
      return { bytes, sha256: actual, origin };
    } catch {
      throw failure("unverified");
    }
  });
}, Effect.scoped);
