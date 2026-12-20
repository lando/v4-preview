/**
 * Tightening Lando's own directory permissions as a planned host change. Targets are only the
 * platform-default data, cache, and config roots when each is a user-owned real directory with a
 * private physical parent that fails the write-privacy rule (`go-w`), and the existing
 * `<userCacheRoot>/web-reports` when it is user-owned and not exact `0700` (`0700`). Overridden
 * roots, ancestors, symlinks, the runtime base, Git files, and seed material are never targets.
 *
 * Apply opens each planned path without following symlinks, verifies the opened device, inode,
 * owner, and type against the plan, and changes only that descriptor's mode.
 */
import { lstat as fsLstat } from "node:fs/promises";
import { posix } from "node:path";
import {
  type RootPrivacyTarget,
  canonicalPath,
  rootPrivacyArgv,
  rootPrivacyDefaultRoots,
  rootPrivacyRefusalIsEligible,
  rootPrivacyWebReportsPath,
} from "@lando/engine/host/root-privacy-repair";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { ancestryWriteRefusal, writeAccessVerdict } from "@lando/paths/private-write";
import { quoteShellPath } from "@lando/paths/shell-quote";
import { HostChangeFailedError } from "@lando/sdk/errors";
import { type HostChange, HostChangeId } from "@lando/sdk/schema";
import { FileSystem, type HostChangeProposal, type LandoPaths } from "@lando/sdk/services";
import { type Context, Effect, Schema } from "effect";

export const REPAIR_ROOT_PRIVACY = HostChangeId.make("core:repair-root-privacy");
const REPAIR_STEP = "repair";

export interface RootPrivacyStat {
  readonly mode: number | bigint;
  readonly uid: number | bigint;
  readonly gid: number | bigint;
  readonly dev?: number | bigint | undefined;
  readonly ino?: number | bigint | undefined;
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
}

export type RootPrivacyLstat = (path: string) => Promise<RootPrivacyStat>;

export interface RootPrivacyRepairInput {
  readonly paths: Pick<LandoPaths, "roots" | "platform">;
  readonly uid: number;
  /** The invocation's captured environment, used only to resolve the platform-default roots. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly invocation: ReadonlyArray<string>;
  readonly host?: PrivateGroupHost | undefined;
  /** Test seam; production reads the host filesystem without following the final component. */
  readonly lstat?: RootPrivacyLstat | undefined;
  /** Doctor re-checks a single refusal path; setup plans every eligible target. */
  readonly targetPaths?: ReadonlyArray<string> | undefined;
  /**
   * Root-owned paths this run's ownership repair gives back before privacy applies. These
   * targets are planned with the invoking user as their expected owner; `chown` preserves the
   * device and inode identity recorded here.
   */
  readonly rootOwnershipRepair?:
    | {
        readonly paths: ReadonlyArray<string>;
        /** The group the ownership repair assigns. */
        readonly gid?: number | undefined;
      }
    | undefined;
}

export interface RootPrivacyRepairPlan {
  readonly targets: ReadonlyArray<RootPrivacyTarget>;
  /** Present when Lando can tighten at least one eligible target. */
  readonly proposal?: HostChangeProposal;
  /** What a fresh evaluation still finds eligible after an attempted repair. */
  readonly remaining: Effect.Effect<ReadonlyArray<RootPrivacyTarget>, never>;
}

const defaultLstat: RootPrivacyLstat = (path) => fsLstat(path, { bigint: true });

/** FileSystem reports numbers; re-read bigint identity when a value exceeds JavaScript's exact range. */
const fileSystemLstat =
  (fs: Context.Service.Shape<typeof FileSystem>): RootPrivacyLstat =>
  async (path) => {
    const stat = await Effect.runPromise(fs.lstat(path));
    if (
      stat.dev !== undefined &&
      stat.ino !== undefined &&
      (!Number.isSafeInteger(stat.dev) || !Number.isSafeInteger(stat.ino))
    ) {
      return defaultLstat(path);
    }
    return {
      mode: stat.mode ?? 0,
      uid: stat.uid ?? -1,
      gid: stat.gid ?? -1,
      ...(stat.dev === undefined ? {} : { dev: stat.dev }),
      ...(stat.ino === undefined ? {} : { ino: stat.ino }),
      isDirectory: () => stat.isDirectory,
      isSymbolicLink: () => stat.isSymbolicLink === true,
    };
  };

const toBigint = (value: number | bigint): bigint => (typeof value === "bigint" ? value : BigInt(value));

const safeLstat = async (lstat: RootPrivacyLstat, path: string) => {
  try {
    return await lstat(path);
  } catch {
    return undefined;
  }
};

const identityOf = (stat: RootPrivacyStat): { readonly dev: bigint; readonly ino: bigint } | undefined => {
  if (stat.dev === undefined || stat.ino === undefined) return undefined;
  const dev = toBigint(stat.dev);
  const ino = toBigint(stat.ino);
  if (dev < 0n || ino <= 0n) return undefined;
  return { dev, ino };
};

const verdictFor = (stat: RootPrivacyStat, uid: number, host: PrivateGroupHost | undefined) =>
  host === undefined
    ? writeAccessVerdict(stat.mode, [uid], stat.gid)
    : writeAccessVerdict(stat.mode, [uid], stat.gid, host);

const collectTargets = async (
  input: RootPrivacyRepairInput,
  lstat: RootPrivacyLstat,
): Promise<ReadonlyArray<RootPrivacyTarget>> => {
  const platform = input.paths.platform;
  if (platform === "win32") return [];
  const defaults = rootPrivacyDefaultRoots({ env: input.env, platform });
  const ownershipRepaired = input.rootOwnershipRepair?.paths ?? [];
  const repairGid = input.rootOwnershipRepair?.gid;
  const ownershipRepairCovers = (path: string): boolean =>
    ownershipRepaired.some((repaired) => path === repaired || path.startsWith(`${repaired}/`));
  const ownedByUser = (path: string, stat: RootPrivacyStat): boolean =>
    Number(stat.uid) === input.uid || (Number(stat.uid) === 0 && ownershipRepairCovers(path));
  const privacyStat = (path: string, stat: RootPrivacyStat): RootPrivacyStat =>
    Number(stat.uid) !== 0 || !ownershipRepairCovers(path)
      ? stat
      : {
          ...stat,
          uid: input.uid,
          ...(repairGid === undefined ? {} : { gid: repairGid }),
        };
  const allowed = input.targetPaths === undefined ? undefined : new Set(input.targetPaths);
  const within = (path: string): boolean => allowed === undefined || allowed.has(path);
  const ancestryPrivate = async (path: string): Promise<boolean> => {
    try {
      const refusal = await ancestryWriteRefusal(path, {
        user: input.uid,
        lstat,
        ...(input.host === undefined ? {} : { host: input.host }),
      });
      return refusal === undefined;
    } catch {
      return false;
    }
  };

  const targets: RootPrivacyTarget[] = [];
  const seen = new Set<string>();
  const add = (target: RootPrivacyTarget): void => {
    targets.push(target);
    seen.add(target.path);
  };

  const rootOrder = [
    ["userDataRoot", input.paths.roots.userDataRoot],
    ["userCacheRoot", input.paths.roots.userCacheRoot],
    ["userConfRoot", input.paths.roots.userConfRoot],
  ] as const;
  for (const [key, path] of rootOrder) {
    if (seen.has(path) || !within(path)) continue;
    const stat = await safeLstat(lstat, path);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (!ownedByUser(path, stat)) continue;
    const verdict = verdictFor(privacyStat(path, stat), input.uid, input.host);
    if (verdict.private) continue;
    if (
      !rootPrivacyRefusalIsEligible({
        policy: "go-w",
        platform,
        path,
        configuredRoot: path,
        defaultRoot: defaults[key],
        reason: verdict.reason,
      })
    )
      continue;
    const identity = identityOf(stat);
    if (identity === undefined) continue;
    if (!(await ancestryPrivate(posix.dirname(path)))) continue;
    add({ policy: "go-w", ...identity, path });
  }

  const cacheRoot = input.paths.roots.userCacheRoot;
  if (canonicalPath(cacheRoot)) {
    const reportPath = rootPrivacyWebReportsPath(cacheRoot, platform);
    if (within(reportPath) && !seen.has(reportPath) && canonicalPath(reportPath)) {
      const cacheStat = await safeLstat(lstat, cacheRoot);
      const cacheUsable =
        cacheStat !== undefined &&
        !cacheStat.isSymbolicLink() &&
        cacheStat.isDirectory() &&
        ownedByUser(cacheRoot, cacheStat) &&
        (await ancestryPrivate(posix.dirname(cacheRoot)));
      if (cacheUsable && cacheStat !== undefined) {
        const reportStat = await safeLstat(lstat, reportPath);
        if (
          reportStat !== undefined &&
          !reportStat.isSymbolicLink() &&
          reportStat.isDirectory() &&
          ownedByUser(reportPath, reportStat) &&
          (Number(reportStat.mode) & 0o777) !== 0o700 &&
          rootPrivacyRefusalIsEligible({
            policy: "0700",
            platform,
            path: reportPath,
            configuredRoot: cacheRoot,
            defaultRoot: defaults.userCacheRoot,
            reason: "insecure-mode",
          })
        ) {
          const identity = identityOf(reportStat);
          const cacheBecomesPrivate =
            verdictFor(privacyStat(cacheRoot, cacheStat), input.uid, input.host).private ||
            targets.some((target) => target.path === cacheRoot && target.policy === "go-w");
          if (identity !== undefined && cacheBecomesPrivate)
            add({ policy: "0700", ...identity, path: reportPath });
        }
      }
    }
  }
  return targets;
};

const manualCommand = (target: RootPrivacyTarget): string =>
  target.policy === "0700"
    ? `chmod 0700 ${quoteShellPath(target.path)}`
    : `chmod go-w ${quoteShellPath(target.path)}`;

export const rootPrivacyManualCommands = (targets: ReadonlyArray<RootPrivacyTarget>): string =>
  targets.map(manualCommand).join(" && ");

const failure = (
  message: string,
  remediation: string,
  extra: { readonly exitCode?: number; readonly stderr?: string } = {},
) =>
  new HostChangeFailedError({
    changeId: REPAIR_ROOT_PRIVACY,
    stepId: REPAIR_STEP,
    message,
    remediation,
    ...extra,
  });

const ProposalReport = Schema.Union([
  Schema.Struct({ refused: Schema.String }),
  Schema.Struct({
    changed: Schema.Number,
    refused: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  }),
]);
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(ProposalReport));

const proposalFor = (
  input: RootPrivacyRepairInput,
  targets: ReadonlyArray<RootPrivacyTarget>,
): HostChangeProposal | undefined => {
  if (targets.length === 0) return undefined;
  const argv = rootPrivacyArgv({ invocation: input.invocation, uid: input.uid, targets });
  const [program, ...rest] = argv;
  const count = targets.length;
  const manual = rootPrivacyManualCommands(targets);
  const change: HostChange = {
    id: REPAIR_ROOT_PRIVACY,
    owner: "@lando/core",
    stage: "lando-roots",
    summary: `Make ${count} Lando director${count === 1 ? "y" : "ies"} private`,
    reason:
      "Lando removes write access for other users from each listed directory itself (not its contents), as you, without administrator access, and leaves a directory alone if it changed since this plan.",
    consent: "standard",
    persistent: false,
    requirement: "recommended",
    details: { paths: targets.map(({ path }) => path).join("\n") },
    steps: [
      {
        id: REPAIR_STEP,
        summary: "Tighten the listed directories' permissions",
        argv: [program, ...rest],
        privileged: false,
        when: "always",
      },
    ],
    manual,
    undo: {
      _tag: "none",
      detail: "Lando never widens permissions back; restore the old modes yourself if you need them.",
    },
  };
  const manualRemediation = `Run these commands yourself:\n${manual}`;
  return {
    change,
    apply: Effect.fnUntraced(function* (steps) {
      const result = yield* steps.run(REPAIR_STEP);
      const report = decodeReport(result.stdout.split("\n")[0] ?? "");
      if (report._tag === "None") {
        return yield* Effect.fail(
          failure(
            `Lando's permission repair exited ${result.exitCode} without a report${result.stderr.trim().length === 0 ? "" : `: ${result.stderr.trim()}`}.`,
            manualRemediation,
            { exitCode: result.exitCode, stderr: result.stderr },
          ),
        );
      }
      const value = report.value;
      if (!("changed" in value)) {
        return yield* Effect.fail(
          failure(
            `Lando's permission repair refused to change anything (${value.refused}).`,
            manualRemediation,
            {
              exitCode: result.exitCode,
            },
          ),
        );
      }
      if (value.refused.length > 0) {
        const detail = value.refused.map(({ path, reason }) => `${path} (${reason})`).join(", ");
        return yield* Effect.fail(
          failure(`Lando could not finish tightening permissions: ${detail}.`, manualRemediation, {
            exitCode: result.exitCode,
          }),
        );
      }
      return value.changed > 0
        ? { changed: true, facts: { changed: String(value.changed) } }
        : { changed: false };
    }),
  };
};

export const planRootPrivacyRepair = Effect.fn("RootPrivacy.planRepair")(function* (
  input: RootPrivacyRepairInput,
) {
  const fileSystem = yield* Effect.serviceOption(FileSystem);
  const lstat =
    input.lstat ?? (fileSystem._tag === "Some" ? fileSystemLstat(fileSystem.value) : defaultLstat);
  const targets = yield* Effect.promise(() => collectTargets(input, lstat));
  const proposal = proposalFor(input, targets);
  const remaining = Effect.promise(() => collectTargets(input, lstat)).pipe(
    Effect.catchCause(() => Effect.succeed([])),
  );
  return {
    targets,
    ...(proposal === undefined ? {} : { proposal }),
    remaining,
  } satisfies RootPrivacyRepairPlan;
});
