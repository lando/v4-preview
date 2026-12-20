import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, posix, win32 } from "node:path";
import { databaseAdminSeedPath, normalizeHostPlatform } from "@lando/paths";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import {
  PRIVATE_WRITE_REFUSAL_REASONS,
  type PrivateWriteRefusal,
  ancestryWriteRefusal,
  displayablePath,
  permissionBits,
  privateWriteRemedy,
  writeAccessVerdict,
} from "@lando/paths/private-write";
import { quoteShellPath } from "@lando/paths/shell-quote";
import { isErrnoCode } from "@lando/sdk/errors";
import type { PrivateFileAccess } from "./private-file-access.ts";

export const DATABASE_ADMIN_SEED_REFUSAL_REASONS = [
  ...PRIVATE_WRITE_REFUSAL_REASONS,
  "not-regular-file",
  "acl-unverified",
] as const;
export type DatabaseAdminSeedRefusalReason = (typeof DATABASE_ADMIN_SEED_REFUSAL_REASONS)[number];

export interface DatabaseAdminSeedRefusal {
  readonly _tag: "DatabaseAdminSeedRefusal";
  readonly reason: DatabaseAdminSeedRefusalReason;
  readonly path: string;
  readonly mode?: number;
  readonly seedExists?: boolean;
}

export interface DatabaseAdminSeedMissing {
  readonly _tag: "DatabaseAdminSeedMissing";
  readonly path: string;
  readonly seedExists?: boolean;
}

export interface DatabaseAdminSeedUnavailable {
  readonly _tag: "DatabaseAdminSeedUnavailable";
  readonly path: string;
  readonly seedExists?: boolean;
}

export type DatabaseAdminSeedFailure =
  | DatabaseAdminSeedRefusal
  | DatabaseAdminSeedMissing
  | DatabaseAdminSeedUnavailable;

const isDatabaseAdminSeedRefusal = (value: unknown): value is DatabaseAdminSeedRefusal => {
  if (typeof value !== "object" || value === null) return false;
  if (!("_tag" in value) || value._tag !== "DatabaseAdminSeedRefusal") return false;
  if (!("reason" in value) || !("path" in value)) return false;
  if (!DATABASE_ADMIN_SEED_REFUSAL_REASONS.some((reason) => reason === value.reason)) return false;
  if (typeof value.path !== "string") return false;
  if ("seedExists" in value && value.seedExists !== undefined && typeof value.seedExists !== "boolean")
    return false;
  return !("mode" in value) || value.mode === undefined || typeof value.mode === "number";
};

const isDatabaseAdminSeedMissing = (value: unknown): value is DatabaseAdminSeedMissing =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  value._tag === "DatabaseAdminSeedMissing" &&
  "path" in value &&
  typeof value.path === "string" &&
  (!("seedExists" in value) || value.seedExists === undefined || typeof value.seedExists === "boolean");

const isDatabaseAdminSeedUnavailable = (value: unknown): value is DatabaseAdminSeedUnavailable =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  value._tag === "DatabaseAdminSeedUnavailable" &&
  "path" in value &&
  typeof value.path === "string" &&
  (!("seedExists" in value) || value.seedExists === undefined || typeof value.seedExists === "boolean");

/** The structured seed failure carried as the `cause` of a seed `StateStoreError`. */
export const databaseAdminSeedFailureOf = (error: unknown): DatabaseAdminSeedFailure | undefined => {
  if (isDatabaseAdminSeedRefusal(error)) return error;
  if (isDatabaseAdminSeedMissing(error)) return error;
  if (isDatabaseAdminSeedUnavailable(error)) return error;
  if (typeof error !== "object" || error === null || !("cause" in error)) return undefined;
  const cause = error.cause;
  if (isDatabaseAdminSeedRefusal(cause)) return cause;
  if (isDatabaseAdminSeedMissing(cause)) return cause;
  if (isDatabaseAdminSeedUnavailable(cause)) return cause;
  return undefined;
};

export const seedRefusalOf = (found: PrivateWriteRefusal): DatabaseAdminSeedRefusal => ({
  _tag: "DatabaseAdminSeedRefusal",
  reason: found.reason,
  path: found.path,
  ...(found.mode === undefined ? {} : { mode: found.mode }),
});

export const seedRefusal = (
  reason: DatabaseAdminSeedRefusalReason,
  path: string,
  mode?: number,
): DatabaseAdminSeedRefusal => ({
  _tag: "DatabaseAdminSeedRefusal",
  reason,
  path,
  ...(mode === undefined ? {} : { mode }),
});

export interface DatabaseAdminSeedLocation {
  readonly root: string;
  readonly file: string;
  readonly directory: string;
}

/**
 * One absolute root spelling for the seed checks, lock, directory, and publication. On POSIX
 * `.` and `..` are left for the kernel and physical walker (so `link/../data` follows `link`
 * before backing up) and a relative root is joined to the current directory without normalization;
 * Windows keeps `win32.resolve`. The path joined by `databaseAdminSeedPath` defines the root
 * actually written (`dirname(directory)`), so a trailing separator stripped by the platform
 * joiner can never make checks and writes disagree.
 */
export const resolveDatabaseAdminSeedLocation = (
  userDataRoot: string,
  platform: NodeJS.Platform = process.platform,
): DatabaseAdminSeedLocation => {
  const paths = platform === "win32" ? win32 : posix;
  const absoluteRoot =
    platform === "win32"
      ? win32.resolve(userDataRoot)
      : posix.isAbsolute(userDataRoot)
        ? userDataRoot
        : `${process.cwd()}/${userDataRoot}`;
  const file = databaseAdminSeedPath(absoluteRoot, normalizeHostPlatform({ platform }));
  const directory = paths.dirname(file);
  return { root: paths.dirname(directory), file, directory };
};

const seedPathKind = (path: string): "directory" | "file" =>
  /(?:^|[\\/])db-admin[\\/]key\.v1$/u.test(path) ? "file" : "directory";

/** The human fix for a seed storage refusal, shared by the writer and doctor. */
export const databaseAdminSeedRemedy = ({
  reason,
  path,
}: Pick<DatabaseAdminSeedRefusal, "reason" | "path">): string => {
  const quoted = displayablePath(path) ? quoteShellPath(path) : undefined;
  const where = quoted ?? "the reported seed path";
  const kind = seedPathKind(path);
  switch (reason) {
    case "world-writable":
    case "shared-group-writable":
    case "group-unproven":
    case "foreign-owner":
    case "not-directory":
    case "symlink":
    case "unreadable":
      return privateWriteRemedy({ reason, path, kind });
    case "insecure-mode": {
      if (quoted === undefined)
        return "Restrict the reported seed storage to owner-only permissions (0700 directory, 0600 seed file).";
      const seedDirectory = path.endsWith("/db-admin") || path.endsWith("\\db-admin");
      return seedDirectory
        ? `Make ${quoted} owner-only with \`chmod 700 ${quoted}\`.`
        : `Make ${quoted} owner-only with \`chmod 600 ${quoted}\`.`;
    }
    case "not-regular-file":
      return quoted === undefined
        ? "Replace the reported seed path with a regular file."
        : `Replace ${quoted} with a regular seed file; it is not a regular file.`;
    case "acl-unverified":
      return `Lando could not verify that ${where} has an owner-only ACL; restrict its permissions to your user account.`;
    default:
      return reason satisfies never;
  }
};

export const privateDirectoryRefusal = (
  stat: Stats,
  path: string,
  platform: NodeJS.Platform,
  user: number | undefined,
): DatabaseAdminSeedRefusal | undefined => {
  const mode = permissionBits(stat.mode);
  if (stat.isSymbolicLink()) return seedRefusal("symlink", path);
  if (!stat.isDirectory()) return seedRefusal("not-directory", path, mode);
  if (platform === "win32") return undefined;
  if (user === undefined) return seedRefusal("unreadable", path, mode);
  if (Number(stat.uid) !== user) return seedRefusal("foreign-owner", path, mode);
  if ((Number(stat.mode) & 0o777) !== 0o700) return seedRefusal("insecure-mode", path, mode);
  return undefined;
};

export const privateFileRefusal = (
  stat: Stats,
  path: string,
  platform: NodeJS.Platform,
  user: number | undefined,
): DatabaseAdminSeedRefusal | undefined => {
  const mode = permissionBits(stat.mode);
  if (stat.isSymbolicLink()) return seedRefusal("symlink", path);
  if (!stat.isFile()) return seedRefusal("not-regular-file", path, mode);
  if (platform === "win32") return undefined;
  if (user === undefined) return seedRefusal("unreadable", path, mode);
  if (Number(stat.uid) !== user) return seedRefusal("foreign-owner", path, mode);
  if ((Number(stat.mode) & 0o777) !== 0o600) return seedRefusal("insecure-mode", path, mode);
  return undefined;
};

const rootRefusal = async (
  root: string,
  platform: NodeJS.Platform,
  user: number | undefined,
  host: PrivateGroupHost | undefined,
  requireRoot: boolean,
): Promise<DatabaseAdminSeedRefusal | undefined> => {
  let stat: Stats;
  try {
    stat = await lstat(root);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return requireRoot ? seedRefusal("not-directory", root) : undefined;
    return seedRefusal("unreadable", root);
  }
  let effectiveRoot = root;
  if (stat.isSymbolicLink()) {
    if (platform === "win32") return seedRefusal("symlink", root);
    if (user === undefined) return seedRefusal("unreadable", root);
    const symlinkUid = Number(stat.uid);
    if (symlinkUid !== 0 && symlinkUid !== user) return seedRefusal("foreign-owner", root);
    try {
      effectiveRoot = await realpath(root);
    } catch {
      return seedRefusal("symlink", root);
    }
    try {
      stat = await lstat(effectiveRoot);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return seedRefusal("symlink", root);
      return seedRefusal("unreadable", effectiveRoot);
    }
    if (stat.isSymbolicLink()) return seedRefusal("symlink", root);
  }
  const mode = permissionBits(stat.mode);
  if (!stat.isDirectory()) return seedRefusal("not-directory", effectiveRoot, mode);
  // Windows keeps its owner-only ACL path; the mode-bit proof below is POSIX-only.
  if (platform === "win32") return undefined;
  if (user === undefined) return seedRefusal("unreadable", effectiveRoot, mode);
  const uid = Number(stat.uid);
  if (uid !== user) return seedRefusal("foreign-owner", effectiveRoot, mode);
  const verdict = writeAccessVerdict(stat.mode, [uid], stat.gid, host);
  if (!verdict.private) return seedRefusal(verdict.reason, effectiveRoot, mode);
  return undefined;
};

const ancestryRefusal = async (
  root: string,
  user: number | undefined,
  host: PrivateGroupHost | undefined,
): Promise<DatabaseAdminSeedRefusal | undefined> => {
  if (user === undefined) return seedRefusal("unreadable", root);
  const found = await ancestryWriteRefusal(root, {
    user,
    lstat,
    ...(host === undefined ? {} : { host }),
  });
  return found === undefined ? undefined : seedRefusalOf(found);
};

const nearestExistingAncestor = async (
  path: string,
): Promise<{ readonly path?: string; readonly refusal?: DatabaseAdminSeedRefusal }> => {
  let candidate = path;
  while (true) {
    try {
      await lstat(candidate);
      return { path: candidate };
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) return { refusal: seedRefusal("unreadable", candidate) };
      const parent = dirname(candidate);
      if (parent === candidate) return { path: candidate };
      candidate = parent;
    }
  }
};

/**
 * Read-only pre-create check of the data root's nearest existing ancestor's ancestry, run
 * before a create makes any directory. Windows has no POSIX ancestry walk.
 */
export const evaluateDatabaseAdminSeedAncestry = async (
  input: Pick<DatabaseAdminSeedRootEvaluation, "userDataRoot" | "platform" | "user" | "host">,
): Promise<DatabaseAdminSeedRefusal | undefined> => {
  const platform = input.platform ?? process.platform;
  if (platform === "win32") return undefined;
  const user = input.user ?? process.geteuid?.();
  if (user === undefined) return seedRefusal("unreadable", input.userDataRoot);
  const { root } = resolveDatabaseAdminSeedLocation(input.userDataRoot, platform);
  const nearest = await nearestExistingAncestor(root);
  if (nearest.refusal !== undefined) return nearest.refusal;
  if (nearest.path === undefined) return undefined;
  return ancestryRefusal(nearest.path, user, input.host);
};

const lstatOptional = async (
  path: string,
): Promise<{ readonly stat: Stats | undefined; readonly refusal?: DatabaseAdminSeedRefusal }> => {
  try {
    return { stat: await lstat(path) };
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return { stat: undefined };
    return { stat: undefined, refusal: seedRefusal("unreadable", path) };
  }
};

export type DatabaseAdminSeedRootMode = "read" | "create" | "auto" | "adopt";

export interface DatabaseAdminSeedRootEvaluation {
  readonly userDataRoot: string;
  /** `read` checks the root only; `create` also checks the real root's ancestry; `auto` picks by seed presence. */
  readonly mode?: DatabaseAdminSeedRootMode;
  readonly platform?: NodeJS.Platform;
  readonly user?: number;
  readonly host?: PrivateGroupHost;
  readonly access?: Pick<PrivateFileAccess, "verify">;
}

/**
 * Read-only evaluation of the database administrator seed's data-root rule, shared by the writer
 * and the doctor preflight. It never creates directories, takes locks, or reads seed bytes.
 */
export const evaluateDatabaseAdminSeedRoot = async (
  input: DatabaseAdminSeedRootEvaluation,
): Promise<DatabaseAdminSeedRefusal | undefined> => {
  const platform = input.platform ?? process.platform;
  const user = input.user ?? process.geteuid?.();
  const mode = input.mode ?? "auto";
  const { root, file, directory } = resolveDatabaseAdminSeedLocation(input.userDataRoot, platform);
  const fileProbe = await lstatOptional(file);
  const seedExists = fileProbe.stat !== undefined;
  const withPresence = (
    refusal: DatabaseAdminSeedRefusal | undefined,
  ): DatabaseAdminSeedRefusal | undefined => (refusal === undefined ? undefined : { ...refusal, seedExists });

  const checkDirectoryAndFile = async (): Promise<DatabaseAdminSeedRefusal | undefined> => {
    const directoryProbe = await lstatOptional(directory);
    if (directoryProbe.refusal !== undefined) return directoryProbe.refusal;
    if (directoryProbe.stat !== undefined) {
      const directoryFinding = privateDirectoryRefusal(directoryProbe.stat, directory, platform, user);
      if (directoryFinding !== undefined) return directoryFinding;
      if (platform === "win32" && input.access !== undefined) {
        try {
          await input.access.verify(directory);
        } catch {
          return seedRefusal("acl-unverified", directory, permissionBits(directoryProbe.stat.mode));
        }
      }
    }
    if (fileProbe.refusal !== undefined) return fileProbe.refusal;
    if (fileProbe.stat !== undefined) {
      const fileFinding = privateFileRefusal(fileProbe.stat, file, platform, user);
      if (fileFinding !== undefined) return fileFinding;
      if (platform === "win32" && input.access !== undefined) {
        try {
          await input.access.verify(file);
        } catch {
          return seedRefusal("acl-unverified", file, permissionBits(fileProbe.stat.mode));
        }
      }
    }
    return undefined;
  };

  const checkRootAndAncestry = async (
    requireRoot: boolean,
  ): Promise<DatabaseAdminSeedRefusal | undefined> => {
    const rootFinding = await rootRefusal(root, platform, user, input.host, requireRoot);
    if (rootFinding !== undefined) return rootFinding;
    if (platform !== "win32") {
      const ancestry = await ancestryRefusal(root, user, input.host);
      if (ancestry !== undefined) return ancestry;
    }
    return undefined;
  };

  if (mode === "read") {
    const rootFinding = await rootRefusal(root, platform, user, input.host, false);
    if (rootFinding !== undefined) return withPresence(rootFinding);
    return withPresence(await checkDirectoryAndFile());
  }

  if (mode === "adopt" || (mode === "auto" && seedExists)) {
    // Adopting stored seed material is a mutation: prove full physical ancestry first, then
    // perform the lock-free read checks.
    if (platform !== "win32") {
      const ancestry = await ancestryRefusal(root, user, input.host);
      if (ancestry !== undefined) return withPresence(ancestry);
    }
    const rootFinding = await rootRefusal(root, platform, user, input.host, false);
    if (rootFinding !== undefined) return withPresence(rootFinding);
    return withPresence(await checkDirectoryAndFile());
  }

  if (mode === "create") {
    const rootAndAncestry = await checkRootAndAncestry(true);
    if (rootAndAncestry !== undefined) return withPresence(rootAndAncestry);
    return withPresence(await checkDirectoryAndFile());
  }

  // `auto` with no seed follows the create path exactly: nearest existing ancestor ancestry
  // before any mkdir, then root plus full ancestry (a missing root is one the writer creates),
  // then the seed storage checks.
  const preCreate = await evaluateDatabaseAdminSeedAncestry({
    userDataRoot: root,
    platform,
    ...(user === undefined ? {} : { user }),
    ...(input.host === undefined ? {} : { host: input.host }),
  });
  if (preCreate !== undefined) return withPresence(preCreate);
  const rootAndAncestry = await checkRootAndAncestry(false);
  if (rootAndAncestry !== undefined) return withPresence(rootAndAncestry);
  return withPresence(await checkDirectoryAndFile());
};
