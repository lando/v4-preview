import { randomUUID } from "node:crypto";
import { type Stats, constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeAccessIsPrivate } from "@lando/engine/host/private-group";
import { openHostTarget } from "@lando/engine/services/host-opener";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { PathsService, type ProcessRunner } from "@lando/sdk/services";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import {
  type PrivateFileAccess,
  PrivateFileAccessError,
  PrivateFileAccessService,
} from "@lando/state-store/private-file-access";
import { Clock, Effect, Schema } from "effect";

export class WebReportError extends Schema.TaggedError<WebReportError>()("WebReportError", {
  message: Schema.String,
  remediation: Schema.String,
}) {}

type WebReport = {
  readonly path: string;
  readonly open: Effect.Effect<void, WebReportError, ProcessRunner | PrivateFileAccessService>;
  readonly replace: (html: string) => Effect.Effect<void, WebReportError, PrivateFileAccessService>;
};

const storageError = () =>
  new WebReportError({
    message: "Could not safely store the private web report.",
    remediation:
      "Check that your Lando cache and the directories above it are owned by you or root, are not writable by a shared group or by others (chmod g-w,o-w the offending directory), and are free of redirected report paths.",
  });

const windows = process.platform === "win32";
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const reportName = new RegExp(`^lando-${uuid}\\.html$`, "u");
// writeFileAtomicScoped stages at `<report>.tmp-<uuid>`; a crash can leave one, alone or linked to its report.
const stageName = new RegExp(`^(lando-${uuid}\\.html)\\.tmp-${uuid}$`, "u");
const retentionMs = 24 * 60 * 60 * 1_000;

/**
 * Whether only root and this user can rename entries in `dir` and every directory above it:
 * each is owned by one of them and is not writable by anyone else unless sticky, like `/tmp`.
 * Group-write through the user's own private group (the Ubuntu/Debian `0775 user:user`
 * default) reaches nobody else and is accepted. Windows relies on the owner-only ACL of the
 * report directory instead.
 */
const trustedAncestry = async (dir: string): Promise<boolean> => {
  if (windows) return true;
  const stat = await lstat(dir);
  const euid = process.geteuid?.();
  if (
    !stat.isDirectory() ||
    euid === undefined ||
    (stat.uid !== 0 && stat.uid !== euid) ||
    ((stat.mode & 0o1000) === 0 &&
      !writeAccessIsPrivate(stat.mode, stat.uid, stat.gid) &&
      !writeAccessIsPrivate(stat.mode, euid, stat.gid))
  )
    return false;
  return dirname(dir) === dir || trustedAncestry(dirname(dir));
};

const existingAncestor = async (path: string): Promise<string> =>
  lstat(path).then(
    () => path,
    (cause: unknown) => {
      if (!isErrnoCode(cause, "ENOENT") || dirname(path) === path) throw cause;
      return existingAncestor(dirname(path));
    },
  );

const prepareDirectory = async (cache: string, access: PrivateFileAccess) => {
  if (!isAbsolute(cache)) throw storageError();
  const root = resolve(cache);
  if (!(await trustedAncestry(await realpath(await existingAncestor(root))))) throw storageError();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const canonical = await realpath(root);
  const parent = await lstat(canonical);
  if (
    pathToFileURL(canonical).hostname !== "" ||
    !parent.isDirectory() ||
    (!windows &&
      (parent.uid !== process.geteuid?.() || !writeAccessIsPrivate(parent.mode, parent.uid, parent.gid))) ||
    !(await trustedAncestry(dirname(canonical)))
  )
    throw storageError();
  const path = join(canonical, "web-reports");
  const created = await mkdir(path, { mode: 0o700 }).then(
    () => true,
    (cause: unknown) => {
      if (isErrnoCode(cause, "EEXIST")) return false;
      throw cause;
    },
  );
  const identity = await lstat(path, { bigint: true });
  if (!identity.isDirectory() || identity.ino === 0n || (await realpath(path)) !== path) throw storageError();
  if (created) await access.enforce(path, "directory");

  const check = async (access: PrivateFileAccess) => {
    const current = await lstat(path, { bigint: true });
    if (
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      (!windows &&
        (current.uid !== BigInt(process.geteuid?.() ?? -1) || (current.mode & 0o777n) !== 0o700n)) ||
      (await realpath(path)) !== path ||
      !(await trustedAncestry(dirname(path)))
    )
      throw storageError();
    await access.verify(path, "directory");
  };
  await check(access);
  return { path, check };
};

// Bind the HTML to its random name so expiry leaves edited files and unrelated copies alone.
const footer = (name: string, body: string | Uint8Array) => `<!-- ${name} sha256:${sha256Hex(body)} -->`;

const privateFile = (file: Stats, links = 1) =>
  file.isFile() &&
  file.nlink === links &&
  (windows || (file.uid === process.geteuid?.() && (file.mode & 0o777) === 0o600));

// One handle, so the bytes belong to the inode `file` describes.
const readInode = async (path: string, file: Stats) => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.dev !== file.dev || opened.ino !== file.ino) return undefined;
    const bytes = await handle.readFile();
    const after = await handle.stat();
    return after.size === opened.size && after.mtimeMs === opened.mtimeMs && after.ctimeMs === opened.ctimeMs
      ? bytes
      : undefined;
  } finally {
    await handle.close();
  }
};

/** An aged file to expire, whose footer must name `report`: itself, or the report a stage was for. */
type Expiry = { readonly cutoff: number; readonly report: string };

const ownedReport = async (
  directory: Awaited<ReturnType<typeof prepareDirectory>>,
  name: string,
  { access, expiry }: { readonly access: PrivateFileAccess; readonly expiry?: Expiry },
) => {
  await directory.check(access);
  const path = join(directory.path, name);
  const file = await lstat(path);
  // An interrupted create-only publish leaves the stage hard-linked to its report and nothing else.
  const links = expiry !== undefined && expiry.report !== name && file.nlink === 2 ? 2 : 1;
  if (links === 2 && expiry !== undefined) {
    const report = await lstat(join(directory.path, expiry.report));
    if (report.dev !== file.dev || report.ino !== file.ino) return undefined;
  }
  if (!privateFile(file, links) || (expiry !== undefined && file.mtimeMs > expiry.cutoff)) return undefined;
  await access.verify(path);
  const bytes = await readInode(path, file);
  if (bytes === undefined) return undefined;
  if (expiry !== undefined) {
    const end = bytes.lastIndexOf(0x0a);
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    if (end < 0 || decoder.decode(bytes.subarray(end + 1)) !== footer(expiry.report, bytes.subarray(0, end)))
      return undefined;
  }
  await directory.check(access);
  const current = await lstat(path);
  return privateFile(current, links) &&
    current.dev === file.dev &&
    current.ino === file.ino &&
    current.ctimeMs === file.ctimeMs
    ? sha256Hex(bytes)
    : undefined;
};

export const createWebReport = Effect.fn("WebReport.create")(function* (
  html: string,
): Effect.fn.Return<WebReport, WebReportError, PathsService | PrivateFileAccessService> {
  const { roots } = yield* PathsService;
  const cutoff = (yield* Clock.currentTimeMillis) - retentionMs;
  const directory = yield* PrivateFileAccessService.use((access) =>
    Effect.tryPromise({
      try: async () => {
        const dir = await prepareDirectory(roots.userCacheRoot, access);
        const names = await readdir(dir.path);
        // Stages first: expiring one linked to its report leaves that report alone for this pass.
        const expiring = [
          ...names.flatMap((name) => {
            const report = stageName.exec(name)?.[1];
            return report === undefined ? [] : [{ name, report }];
          }),
          ...names.filter((name) => reportName.test(name)).map((name) => ({ name, report: name })),
        ];
        for (const { name, report } of expiring) {
          try {
            if (await ownedReport(dir, name, { access, expiry: { cutoff, report } }))
              await unlink(join(dir.path, name));
          } catch (cause) {
            // Another invocation may have expired this file, or its ACL may belong to someone else.
            if (!isErrnoCode(cause, "ENOENT") && !(cause instanceof PrivateFileAccessError)) throw cause;
          }
        }
        return dir;
      },
      catch: storageError,
    }),
  );
  const name = `lando-${randomUUID()}.html`;
  const path = join(directory.path, name);
  let expected: string | undefined;
  const checkReport = async (access: PrivateFileAccess) => {
    if (expected === undefined || (await ownedReport(directory, name, { access })) !== expected)
      throw storageError();
  };
  const publish = Effect.fnUntraced(function* (body: string, createOnly: boolean) {
    const access = yield* PrivateFileAccessService;
    const content = `${body}\n${footer(name, body)}`;
    const check = () => (createOnly ? directory.check(access) : checkReport(access));
    yield* Effect.tryPromise({ try: check, catch: storageError });
    yield* writeFileAtomicScoped(path, content, {
      mode: 0o600,
      createOnly,
      privateFileAccess: async (stage) => {
        await directory.check(access);
        if (!privateFile(await lstat(stage))) throw storageError();
        await access.enforce(stage);
      },
      beforeCommit: check,
    }).pipe(mapFailures(storageError));
    expected = sha256Hex(content);
  });
  yield* publish(html, true);
  return {
    path,
    replace: (body) => publish(body, false),
    open: PrivateFileAccessService.use((access) =>
      Effect.tryPromise({ try: () => checkReport(access), catch: storageError }),
    ).pipe(
      Effect.andThen(
        openHostTarget(pathToFileURL(path).href).pipe(
          mapFailures(
            (error) =>
              new WebReportError({
                message: "Could not open the private web report.",
                remediation: error.remediation,
              }),
          ),
        ),
      ),
    ),
  };
});
