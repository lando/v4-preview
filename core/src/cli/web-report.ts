import { randomUUID } from "node:crypto";
import { type Stats, constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openHostTarget, requireUnmanagedHostOpen } from "@lando/engine/services/host-opener";
import { ensurePrivateDirectoryChain, freezePrivateWritePath } from "@lando/paths/private-write";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { ExecutionPolicyError, isErrnoCode } from "@lando/sdk/errors";
import { PathsService, type ProcessRunner } from "@lando/sdk/services";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import {
  type PrivateFileAccess,
  PrivateFileAccessError,
  PrivateFileAccessService,
} from "@lando/state-store/private-file-access";
import { Clock, Effect, Schema } from "effect";
import {
  WebReportRefusal,
  appendChildPath,
  evaluateWebReportStorage,
  webReportRefusalFromPrivate,
  webReportRefusalText,
} from "./web-report-storage";

export class WebReportError extends Schema.TaggedError<WebReportError>()("WebReportError", {
  message: Schema.String,
  remediation: Schema.String,
  refusal: Schema.optionalKey(WebReportRefusal),
}) {}

type WebReport = {
  readonly path: string;
  readonly open: Effect.Effect<
    void,
    WebReportError | ExecutionPolicyError,
    ProcessRunner | PrivateFileAccessService
  >;
  readonly replace: (html: string) => Effect.Effect<void, WebReportError, PrivateFileAccessService>;
};

const storageError = () =>
  new WebReportError({
    message: "Could not safely store the private web report.",
    remediation:
      "Check that your Lando cache and the directories above it are owned by you or root, are not writable by a shared group or by others (chmod g-w,o-w the offending directory), and are free of redirected report paths.",
  });

const refusalError = (refusal: WebReportRefusal): WebReportError =>
  new WebReportError({ ...webReportRefusalText(refusal), refusal });

const storageErrorFrom = (cause: unknown): WebReportError => {
  if (cause instanceof WebReportError) return cause;
  if (cause instanceof PrivateFileAccessError)
    return refusalError({ reason: "acl-unverified", path: cause.path });
  return storageError();
};

const windows = process.platform === "win32";
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const reportName = new RegExp(`^lando-${uuid}\\.html$`, "u");
// writeFileAtomicScoped stages at `<report>.tmp-<uuid>`; a crash can leave one, alone or linked to its report.
const stageName = new RegExp(`^(lando-${uuid}\\.html)\\.tmp-${uuid}$`, "u");
const retentionMs = 24 * 60 * 60 * 1_000;

const prepareDirectory = async (cache: string, access: PrivateFileAccess) => {
  const preflight = await evaluateWebReportStorage(cache);
  if (!preflight.ok) throw refusalError(preflight.refusal);
  if (windows) {
    const root = resolve(cache);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const canonical = await realpath(root);
    const rootCheck = await evaluateWebReportStorage(canonical);
    if (!rootCheck.ok) throw refusalError(rootCheck.refusal);
    const path = join(canonical, "web-reports");
    const created = await mkdir(path, { mode: 0o700 }).then(
      () => true,
      (cause: unknown) => {
        if (isErrnoCode(cause, "EEXIST")) return false;
        throw cause;
      },
    );
    const afterCreate = await evaluateWebReportStorage(canonical);
    if (!afterCreate.ok) throw refusalError(afterCreate.refusal);
    if (!afterCreate.reportExists || afterCreate.identity === undefined)
      throw refusalError({ reason: "redirected", path });
    if (created) await access.enforce(path, "directory");
    const identity = afterCreate.identity;
    const check = async (access: PrivateFileAccess) => {
      const current = await evaluateWebReportStorage(canonical, { expectedReport: identity });
      if (!current.ok) throw refusalError(current.refusal);
      try {
        await access.verify(path, "directory");
      } catch (cause) {
        throw storageErrorFrom(cause);
      }
    };
    await check(access);
    return { path, check };
  }
  const euid = process.geteuid?.();
  const frozen = freezePrivateWritePath(cache);
  if (euid === undefined) throw refusalError({ reason: "owner-unknown", path: frozen });
  const provenRoot = await ensurePrivateDirectoryChain(frozen, {
    user: euid,
    lstat,
    mode: 0o700,
  });
  if (typeof provenRoot !== "string") throw refusalError(webReportRefusalFromPrivate(provenRoot));
  const rootCheck = await evaluateWebReportStorage(provenRoot);
  if (!rootCheck.ok) throw refusalError(rootCheck.refusal);
  const reportPath = rootCheck.path;
  const created = !rootCheck.reportExists;
  const provenReport = await ensurePrivateDirectoryChain(reportPath, {
    user: euid,
    lstat,
    mode: 0o700,
    finalMode: 0o700,
  });
  if (typeof provenReport !== "string") throw refusalError(webReportRefusalFromPrivate(provenReport));
  const afterCreate = await evaluateWebReportStorage(provenRoot);
  if (!afterCreate.ok) throw refusalError(afterCreate.refusal);
  if (!afterCreate.reportExists || afterCreate.identity === undefined)
    throw refusalError({ reason: "redirected", path: reportPath });
  if (created) await access.enforce(reportPath, "directory");
  const identity = afterCreate.identity;
  const check = async (access: PrivateFileAccess) => {
    const current = await evaluateWebReportStorage(provenRoot, { expectedReport: identity });
    if (!current.ok) throw refusalError(current.refusal);
    try {
      await access.verify(reportPath, "directory");
    } catch (cause) {
      throw storageErrorFrom(cause);
    }
  };
  await check(access);
  return { path: reportPath, check };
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
  const path = appendChildPath(directory.path, name, process.platform);
  const file = await lstat(path);
  // An interrupted create-only publish leaves the stage hard-linked to its report and nothing else.
  const links = expiry !== undefined && expiry.report !== name && file.nlink === 2 ? 2 : 1;
  if (links === 2 && expiry !== undefined) {
    const report = await lstat(appendChildPath(directory.path, expiry.report, process.platform));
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
              await unlink(appendChildPath(dir.path, name, process.platform));
          } catch (cause) {
            // Another invocation may have expired this file, or its ACL may belong to someone else.
            if (!isErrnoCode(cause, "ENOENT") && !(cause instanceof PrivateFileAccessError)) throw cause;
          }
        }
        return dir;
      },
      catch: storageErrorFrom,
    }),
  );
  const name = `lando-${randomUUID()}.html`;
  const path = appendChildPath(directory.path, name, process.platform);
  let expected: string | undefined;
  const checkReport = async (access: PrivateFileAccess) => {
    if (expected === undefined || (await ownedReport(directory, name, { access })) !== expected)
      throw storageError();
  };
  const publish = Effect.fnUntraced(function* (body: string, createOnly: boolean) {
    const access = yield* PrivateFileAccessService;
    const content = `${body}\n${footer(name, body)}`;
    const check = () => (createOnly ? directory.check(access) : checkReport(access));
    yield* Effect.tryPromise({ try: check, catch: storageErrorFrom });
    yield* writeFileAtomicScoped(path, content, {
      mode: 0o600,
      createOnly,
      privateFileAccess: async (stage) => {
        await directory.check(access);
        if (!privateFile(await lstat(stage))) throw storageError();
        await access.enforce(stage);
      },
      beforeCommit: check,
    }).pipe(mapFailures(storageErrorFrom));
    expected = sha256Hex(content);
  });
  yield* publish(html, true);
  return {
    path,
    replace: (body) => publish(body, false),
    open: requireUnmanagedHostOpen.pipe(
      Effect.andThen(
        PrivateFileAccessService.use((access) =>
          Effect.tryPromise({ try: () => checkReport(access), catch: storageErrorFrom }),
        ),
      ),
      Effect.andThen(
        openHostTarget(pathToFileURL(path).href).pipe(
          mapFailures((error) =>
            error instanceof ExecutionPolicyError
              ? error
              : new WebReportError({
                  message: "Could not open the private web report.",
                  remediation: error.remediation,
                }),
          ),
        ),
      ),
    ),
  };
});
