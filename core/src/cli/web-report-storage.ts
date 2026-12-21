import { lstat as fsLstat, realpath as fsRealpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import {
  PRIVATE_WRITE_REFUSAL_REASONS,
  type PrivateWriteRefusal,
  displayablePath,
  formatPermissionMode,
  freezePrivateWritePath,
  permissionBits,
  privateWriteRemedy,
  walkPrivateAncestry,
  writeAccessVerdict,
} from "@lando/paths/private-write";
import { quoteShellPath } from "@lando/paths/shell-quote";
import { isErrnoCode } from "@lando/sdk/errors";
import { Schema } from "effect";

export const WEB_REPORT_REFUSAL_REASONS = [
  ...PRIVATE_WRITE_REFUSAL_REASONS,
  "relative-path",
  "unsafe-path",
  "redirected",
  "owner-unknown",
  "acl-unverified",
] as const;
export type WebReportRefusalReason = (typeof WEB_REPORT_REFUSAL_REASONS)[number];

export const WebReportRefusal = Schema.Struct({
  reason: Schema.Literals(WEB_REPORT_REFUSAL_REASONS),
  path: Schema.String,
  mode: Schema.optionalKey(Schema.String),
});
export type WebReportRefusal = typeof WebReportRefusal.Type;

export interface WebReportReportIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface WebReportStorageOptions {
  readonly platform?: NodeJS.Platform;
  readonly euid?: number;
  readonly host?: PrivateGroupHost;
  readonly expectedReport?: WebReportReportIdentity;
}

export type WebReportStorageOutcome =
  | {
      readonly ok: true;
      readonly path: string;
      readonly reportExists: boolean;
      readonly identity?: WebReportReportIdentity;
      readonly mode?: string;
    }
  | { readonly ok: false; readonly refusal: WebReportRefusal };

interface WebReportStat {
  readonly mode: number | bigint;
  readonly uid: number | bigint;
  readonly gid: number | bigint;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly isDirectory: () => boolean;
  readonly isSymbolicLink: () => boolean;
}

const lstat = (path: string): Promise<WebReportStat> => fsLstat(path, { bigint: true });
const bigintOf = (value: number | bigint): bigint => (typeof value === "bigint" ? value : BigInt(value));

const fail = (reason: WebReportRefusalReason, path: string, mode?: number): WebReportStorageOutcome => ({
  ok: false,
  refusal: { reason, path, ...(mode === undefined ? {} : { mode: formatPermissionMode(mode) }) },
});

export const webReportRefusalFromPrivate = (refusal: PrivateWriteRefusal): WebReportRefusal => ({
  reason: refusal.reason,
  path: refusal.path,
  ...(refusal.mode === undefined ? {} : { mode: formatPermissionMode(refusal.mode) }),
});

/** The human fix for a web-report storage refusal, shared by the writer and doctor. */
export const webReportRemedy = ({ reason, path }: Pick<WebReportRefusal, "reason" | "path">): string => {
  const quoted = displayablePath(path) ? quoteShellPath(path) : undefined;
  const where = quoted ?? "the reported path";
  switch (reason) {
    case "world-writable":
    case "shared-group-writable":
    case "group-unproven":
    case "foreign-owner":
    case "not-directory":
    case "symlink":
    case "unreadable":
      return privateWriteRemedy({ reason, path });
    case "relative-path":
      return quoted === undefined
        ? "Configure an absolute Lando cache path."
        : `Configure an absolute Lando cache path; ${quoted} is relative.`;
    case "unsafe-path":
      return `Use a local absolute cache path without control characters or UNC host names; ${where} cannot be used safely.`;
    case "redirected":
      return `Replace ${where} with a real directory that only you own; Lando will not use a redirected or replaced report directory.`;
    case "insecure-mode":
      return quoted === undefined
        ? "Make the reported path an owner-only directory (mode 0700)."
        : `Make ${quoted} an owner-only directory with \`chmod 700 ${quoted}\`.`;
    case "owner-unknown":
      return "Lando could not determine your user account to verify ownership of the cache; run Lando as your normal user.";
    case "acl-unverified":
      return `Lando could not verify that ${where} has an owner-only ACL; restrict its permissions to your user account.`;
    default:
      return reason satisfies never;
  }
};

/** The refusal message and remedy for one refusal, built from the path it is given. */
export const webReportRefusalText = (refusal: Pick<WebReportRefusal, "reason" | "path">) => ({
  message: `Could not safely store the private web report: ${refusal.path} is refused (${refusal.reason}).`,
  remediation: webReportRemedy(refusal),
});

type NearestExistingStorage =
  | { readonly found: true; readonly nearest: string; readonly resolved: string }
  | { readonly found: false; readonly outcome: WebReportStorageOutcome };

const resolveNearestExisting = async (root: string): Promise<NearestExistingStorage> => {
  let nearest = root;
  while (true) {
    try {
      await lstat(nearest);
      break;
    } catch (cause) {
      if (!isErrnoCode(cause, "ENOENT") || dirname(nearest) === nearest) {
        return { found: false, outcome: fail("unreadable", nearest) };
      }
      nearest = dirname(nearest);
    }
  }
  try {
    return { found: true, nearest, resolved: await fsRealpath(nearest) };
  } catch (cause) {
    let reason: WebReportRefusalReason = "unreadable";
    if (isErrnoCode(cause, "ENOENT")) {
      try {
        const info = await lstat(nearest);
        if (info.isSymbolicLink()) reason = "symlink";
      } catch {
        // Keep the unreadable refusal when the component also vanished.
      }
    }
    return { found: false, outcome: fail(reason, nearest) };
  }
};

/** Appends a child path component without lexically collapsing `.` or `..` on POSIX. */
export const appendChildPath = (parent: string, child: string, platform: NodeJS.Platform): string => {
  if (platform === "win32") return join(parent, child);
  const trimmed = parent.replace(/\/+$/u, "");
  return trimmed.length === 0 ? `/${child}` : `${trimmed}/${child}`;
};

/** Physical report directory seen when an identity was recorded, used to detect redirection. */
const physicalReportPaths = new WeakMap<WebReportReportIdentity, string>();

const evaluatePosixStorage = async (
  cache: string,
  options: WebReportStorageOptions,
  euid: number | undefined,
): Promise<WebReportStorageOutcome> => {
  if (!isAbsolute(cache)) return fail("relative-path", cache);
  const root = freezePrivateWritePath(cache);
  if (euid === undefined) return fail("owner-unknown", root);
  const walked = await walkPrivateAncestry(root, {
    user: euid,
    lstat,
    ...(options.host === undefined ? {} : { host: options.host }),
  });
  if (walked.status === "refused") return { ok: false, refusal: webReportRefusalFromPrivate(walked.refusal) };
  const reportPath = appendChildPath(root, "web-reports", "linux");
  if (walked.status === "absent") return { ok: true, path: reportPath, reportExists: false };
  if (pathToFileURL(walked.path).hostname !== "") return fail("unsafe-path", walked.path);
  let parent: WebReportStat;
  try {
    parent = await lstat(walked.path);
  } catch {
    return fail("unreadable", walked.path);
  }
  const parentMode = permissionBits(parent.mode);
  if (parent.isSymbolicLink()) return fail("symlink", walked.path);
  if (!parent.isDirectory()) return fail("not-directory", walked.path, parentMode);
  if (Number(parent.uid) !== euid) return fail("foreign-owner", walked.path, parentMode);
  const verdict = writeAccessVerdict(parent.mode, [euid], parent.gid, options.host);
  if (!verdict.private) return fail(verdict.reason, walked.path, parentMode);
  const expected = options.expectedReport;
  if (expected !== undefined && expected.path !== reportPath) return fail("redirected", expected.path);
  const childPath = expected?.path ?? reportPath;
  let child: WebReportStat;
  try {
    child = await lstat(childPath);
  } catch (cause) {
    if (!isErrnoCode(cause, "ENOENT")) return fail("unreadable", childPath);
    if (expected !== undefined) return fail("redirected", expected.path);
    return { ok: true, path: childPath, reportExists: false };
  }
  const childMode = permissionBits(child.mode);
  if (child.isSymbolicLink()) return fail("symlink", childPath);
  if (!child.isDirectory()) return fail("not-directory", childPath, childMode);
  let realChild: string;
  try {
    realChild = await fsRealpath(childPath);
  } catch {
    return fail("unreadable", childPath, childMode);
  }
  if (expected !== undefined) {
    const expectedPhysical = physicalReportPaths.get(expected);
    if (expectedPhysical === undefined ? realChild !== childPath : realChild !== expectedPhysical)
      return fail("redirected", childPath, childMode);
  }
  if (Number(child.uid) !== euid) return fail("foreign-owner", childPath, childMode);
  if ((childMode & 0o777) !== 0o700) return fail("insecure-mode", childPath, childMode);
  const identity: WebReportReportIdentity = {
    path: childPath,
    dev: bigintOf(child.dev),
    ino: bigintOf(child.ino),
  };
  if (identity.ino === 0n) return fail("unreadable", childPath, childMode);
  if (
    expected !== undefined &&
    (identity.path !== expected.path || identity.dev !== expected.dev || identity.ino !== expected.ino)
  )
    return fail("redirected", childPath, childMode);
  physicalReportPaths.set(identity, realChild);
  return {
    ok: true,
    path: childPath,
    reportExists: true,
    identity,
    mode: formatPermissionMode(childMode),
  };
};

const evaluateWindowsStorage = async (
  cache: string,
  options: WebReportStorageOptions,
): Promise<WebReportStorageOutcome> => {
  if (!isAbsolute(cache)) return fail("relative-path", cache);
  const root = resolve(cache);
  const nearestResult = await resolveNearestExisting(root);
  if (!nearestResult.found) return nearestResult.outcome;
  const { nearest, resolved: canonical } = nearestResult;
  if (nearest !== root) {
    if (options.expectedReport !== undefined) return fail("redirected", options.expectedReport.path);
    return { ok: true, path: join(root, "web-reports"), reportExists: false };
  }
  let parent: WebReportStat;
  try {
    parent = await lstat(canonical);
  } catch {
    return fail("unreadable", canonical);
  }
  if (pathToFileURL(canonical).hostname !== "") return fail("unsafe-path", canonical);
  const parentMode = permissionBits(parent.mode);
  if (parent.isSymbolicLink()) return fail("symlink", canonical);
  if (!parent.isDirectory()) return fail("not-directory", canonical, parentMode);
  const expected = options.expectedReport;
  const childPath = expected?.path ?? join(canonical, "web-reports");
  let child: WebReportStat;
  try {
    child = await lstat(childPath);
  } catch (cause) {
    if (!isErrnoCode(cause, "ENOENT")) return fail("unreadable", childPath);
    if (expected !== undefined) return fail("redirected", expected.path);
    return { ok: true, path: childPath, reportExists: false };
  }
  const childMode = permissionBits(child.mode);
  if (child.isSymbolicLink()) return fail("symlink", childPath);
  if (!child.isDirectory()) return fail("not-directory", childPath, childMode);
  let realChild: string;
  try {
    realChild = await fsRealpath(childPath);
  } catch {
    return fail("unreadable", childPath, childMode);
  }
  if (realChild !== childPath) return fail("redirected", childPath, childMode);
  const identity: WebReportReportIdentity = {
    path: childPath,
    dev: bigintOf(child.dev),
    ino: bigintOf(child.ino),
  };
  if (identity.ino === 0n) return fail("unreadable", childPath, childMode);
  if (
    expected !== undefined &&
    (identity.path !== expected.path || identity.dev !== expected.dev || identity.ino !== expected.ino)
  )
    return fail("redirected", childPath, childMode);
  return {
    ok: true,
    path: childPath,
    reportExists: true,
    identity,
    mode: formatPermissionMode(childMode),
  };
};

/**
 * The read-only storage check shared by the web-report writer and doctor. It walks the same
 * frozen configured spelling, cache root, and existing report directory the writer does, without
 * creating anything: a missing cache root or report directory is safe.
 */
export const evaluateWebReportStorage = async (
  cache: string,
  options: WebReportStorageOptions = {},
): Promise<WebReportStorageOutcome> => {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  if (windows) return evaluateWindowsStorage(cache, options);
  const euid = options.euid ?? process.geteuid?.();
  return evaluatePosixStorage(cache, options, euid);
};
