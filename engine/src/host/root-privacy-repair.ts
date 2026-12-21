/**
 * The argv protocol and descriptor-bound repair of `__internal:repair-root-privacy`: setup and
 * `lando doctor --fix` plan permission tightening on Lando's own directories, and this command
 * re-opens each planned directory without following symlinks, checks that the opened inode is
 * still the planned owner, device, and inode, and changes only that descriptor's mode. It runs
 * as the invoking user, never elevated. Exit 0 is done, 2 a refusal before any change (or with
 * none made), and 3 a partial repair where some targets changed and others refused.
 */
import * as fs from "node:fs";
import { makeLandoPaths } from "@lando/paths";

export const ROOT_PRIVACY_POLICIES = ["go-w", "0700"] as const;
export type RootPrivacyPolicy = (typeof ROOT_PRIVACY_POLICIES)[number];

export interface RootPrivacyTarget {
  readonly policy: RootPrivacyPolicy;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly path: string;
}

export interface RootPrivacyRequest {
  readonly uid: number;
  readonly targets: readonly RootPrivacyTarget[];
}

export type Refusal = { readonly refused: string };

export interface RootPrivacyRefusalDetail {
  readonly path: string;
  readonly reason: string;
}

export type RootPrivacyReport =
  | Refusal
  | {
      readonly changed: number;
      readonly refused: readonly RootPrivacyRefusalDetail[];
    };

export interface RootPrivacyHost {
  readonly openSync: (path: string, flags: number) => number;
  readonly closeSync: (fd: number) => void;
  readonly fstatSync: (fd: number) => fs.BigIntStats;
  readonly fchmodSync: (fd: number, mode: number) => void;
  /** Optional read-only classification after a failed open; never used to make a change. */
  readonly lstatSync?: (path: string) => fs.Stats | fs.BigIntStats;
}

const COMMAND = "__internal:repair-root-privacy";
const OPEN_FLAGS =
  fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/** Write-policy refusal reasons the root directory repair acts on. */
export const ROOT_PRIVACY_WRITE_REASONS = [
  "world-writable",
  "shared-group-writable",
  "group-unproven",
] as const;

/** The one sentence runtime warnings append when they name a repairable Lando directory. */
export const ROOT_PRIVACY_REPAIR_ADVICE = "Or run `lando doctor --section lando-roots --fix`.";

export interface RootPrivacyDefaultRoots {
  readonly userDataRoot: string;
  readonly userCacheRoot: string;
  readonly userConfRoot: string;
}

/** Platform-default roots for the invocation environment, ignoring root env/config overrides. */
export const rootPrivacyDefaultRoots = (input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
}): RootPrivacyDefaultRoots => {
  const roots = makeLandoPaths({
    env: input.env,
    platform: input.platform,
    sources: { user: false, env: false },
  }).roots;
  return {
    userDataRoot: roots.userDataRoot,
    userCacheRoot: roots.userCacheRoot,
    userConfRoot: roots.userConfRoot,
  };
};

export const rootPrivacyWebReportsPath = (cacheRoot: string, platform: string): string =>
  platform === "win32"
    ? `${cacheRoot.replace(/[\\/]+$/u, "")}\\web-reports`
    : `${cacheRoot.replace(/\/+$/u, "")}/web-reports`;

/** Whether a refusal reason is one the policy may repair (`go-w` root, exact `0700` reports). */
export const rootPrivacyReasonMatchesPolicy = (policy: RootPrivacyPolicy, reason: string): boolean =>
  policy === "0700"
    ? reason === "insecure-mode"
    : (ROOT_PRIVACY_WRITE_REASONS as readonly string[]).includes(reason);

export interface RootPrivacyEligibilityInput {
  readonly policy: RootPrivacyPolicy;
  readonly platform: string;
  readonly path: string;
  /** The resolved root the invocation uses. */
  readonly configuredRoot: string;
  /** The platform-default root for the same environment, when known. */
  readonly defaultRoot: string | undefined;
  readonly reason: string;
}

/**
 * The shared eligibility predicate for repair targets and runtime repair advice: default location,
 * canonical spelling, the policy's own path shape, and a reason that policy can fix. Callers also
 * prove the filesystem facts (real user-owned directory, private parent) before acting.
 */
export const rootPrivacyRefusalIsEligible = (input: RootPrivacyEligibilityInput): boolean => {
  if (input.platform === "win32" || input.defaultRoot === undefined) return false;
  if (input.configuredRoot !== input.defaultRoot) return false;
  if (!canonicalPath(input.configuredRoot)) return false;
  if (!rootPrivacyReasonMatchesPolicy(input.policy, input.reason)) return false;
  if (input.policy === "go-w") return input.path === input.configuredRoot;
  const reports = rootPrivacyWebReportsPath(input.configuredRoot, input.platform);
  return canonicalPath(reports) && input.path === reports;
};

const systemHost = (): RootPrivacyHost => ({
  openSync: (path, flags) => fs.openSync(path, flags),
  closeSync: (fd) => fs.closeSync(fd),
  fstatSync: (fd) => fs.fstatSync(fd, { bigint: true }),
  fchmodSync: (fd, mode) => fs.fchmodSync(fd, mode),
  lstatSync: (path) => fs.lstatSync(path),
});

export const refused = (reason: string): Refusal => ({ refused: reason });

export const validUid = (uid: number): boolean => Number.isInteger(uid) && uid >= 0 && uid < 0xffffffff;

const parseUid = (text: string | undefined): number =>
  text !== undefined && /^\d+$/u.test(text) ? Number(text) : Number.NaN;

export const canonicalPath = (path: string): boolean =>
  path.length > 1 &&
  path.startsWith("/") &&
  !path.includes("\0") &&
  path
    .slice(1)
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");

const parseTarget = (text: string): RootPrivacyTarget | undefined => {
  const match = /^(go-w|0700):(\d+):(\d+):(.+)$/u.exec(text);
  if (match === null) return undefined;
  const [, policy, dev, ino, path] = match;
  if (
    policy === undefined ||
    dev === undefined ||
    ino === undefined ||
    path === undefined ||
    !canonicalPath(path)
  )
    return undefined;
  return {
    policy: policy as RootPrivacyPolicy,
    dev: BigInt(dev),
    ino: BigInt(ino),
    path,
  };
};

const formatTarget = (target: RootPrivacyTarget): string =>
  `${target.policy}:${String(target.dev)}:${String(target.ino)}:${target.path}`;

export const parseRootPrivacyArgs = (argv: readonly string[]): RootPrivacyRequest | Refusal => {
  const options = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag !== "--uid" && flag !== "--target") return refused("unknown-flag");
    if (value === undefined || value.length === 0 || value.startsWith("--")) return refused("missing-value");
    const values = options.get(flag);
    if (values === undefined) options.set(flag, [value]);
    else if (flag === "--target" && !values.includes(value)) values.push(value);
    else return refused("duplicate-flag");
  }
  const uid = parseUid(options.get("--uid")?.[0]);
  const rawTargets = options.get("--target");
  if (!options.has("--uid") || rawTargets === undefined) return refused("missing-flag");
  if (!validUid(uid)) return refused("invalid-id");
  const targets: RootPrivacyTarget[] = [];
  for (const raw of rawTargets) {
    const target = parseTarget(raw);
    if (target === undefined) return refused("invalid-target");
    targets.push(target);
  }
  return { uid, targets };
};

export const rootPrivacyArgv = (
  request: RootPrivacyRequest & { readonly invocation: readonly string[] },
): [string, ...string[]] => {
  const args = [
    ...request.invocation,
    COMMAND,
    "--uid",
    String(request.uid),
    ...request.targets.flatMap((target) => ["--target", formatTarget(target)]),
  ];
  const [program = COMMAND, ...rest] = args;
  return [program, ...rest];
};

const errno = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;

const openRefusal = (error: unknown): string => {
  switch (errno(error)) {
    case "ELOOP":
      return "symlink";
    case "ENOENT":
    case "ENOTDIR":
      return "changed-during-repair";
    default:
      return "unreadable";
  }
};

const applyTarget = (
  target: RootPrivacyTarget,
  uid: bigint,
  host: RootPrivacyHost,
): { readonly changed: boolean; readonly reason?: string } => {
  let fd: number;
  try {
    fd = host.openSync(target.path, OPEN_FLAGS);
  } catch (error) {
    let reason = openRefusal(error);
    if (reason === "changed-during-repair" && errno(error) === "ENOTDIR") {
      try {
        if (host.lstatSync?.(target.path).isSymbolicLink()) reason = "symlink";
      } catch {
        // Keep the changed-during-repair refusal when the entry vanished meanwhile.
      }
    }
    return { changed: false, reason };
  }
  try {
    let stat: fs.BigIntStats;
    try {
      stat = host.fstatSync(fd);
    } catch {
      return { changed: false, reason: "unreadable" };
    }
    if (!stat.isDirectory()) return { changed: false, reason: "not-directory" };
    if (stat.uid !== uid) return { changed: false, reason: "foreign-owner" };
    if (stat.dev !== target.dev || stat.ino !== target.ino)
      return { changed: false, reason: "changed-during-repair" };
    const bits = Number(stat.mode & 0o7777n);
    const next = target.policy === "0700" ? 0o700 : bits & ~0o022;
    if (next === bits) return { changed: false };
    try {
      host.fchmodSync(fd, next);
    } catch {
      return { changed: false, reason: "chmod-failed" };
    }
    let verified: fs.BigIntStats;
    try {
      verified = host.fstatSync(fd);
    } catch {
      return { changed: true, reason: "verification-failed" };
    }
    const verifiedBits = Number(verified.mode & 0o7777n);
    const satisfied =
      target.policy === "0700" ? (verifiedBits & 0o7777) === 0o700 : (verifiedBits & 0o022) === 0;
    if (!satisfied) return { changed: true, reason: "verification-failed" };
    return { changed: true };
  } finally {
    host.closeSync(fd);
  }
};

export const repairRootPrivacy = (
  request: RootPrivacyRequest,
  host: RootPrivacyHost = systemHost(),
): RootPrivacyReport => {
  let changed = 0;
  const refusedTargets: RootPrivacyRefusalDetail[] = [];
  for (const target of request.targets) {
    const result = applyTarget(target, BigInt(request.uid), host);
    if (result.changed) changed += 1;
    if (result.reason !== undefined) refusedTargets.push({ path: target.path, reason: result.reason });
  }
  if (refusedTargets.length === 0) return { changed, refused: [] };
  if (changed === 0) return refused(refusedTargets[0]?.reason ?? "unreadable");
  return { changed, refused: refusedTargets };
};

export const runRootPrivacyCli = (
  argv: readonly string[],
  write: (line: string) => void,
  host: RootPrivacyHost = systemHost(),
): number => {
  const parsed = parseRootPrivacyArgs(argv);
  const report = "refused" in parsed ? parsed : repairRootPrivacy(parsed, host);
  write(`${JSON.stringify(report)}\n`);
  if (!("changed" in report)) return 2;
  return report.refused.length > 0 ? 3 : 0;
};
