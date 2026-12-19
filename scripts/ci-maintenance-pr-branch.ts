import { appendFile } from "node:fs/promises";
import { join } from "node:path";

// Shared by both maintenance jobs. The publish job installs no dependencies, so this imports only builtins.

export const run = (
  cmd: readonly string[],
  options: { readonly env?: Record<string, string | undefined>; readonly allowFail?: boolean } = {},
) => {
  const proc = Bun.spawnSync([...cmd], { env: options.env ?? process.env, stdout: "pipe", stderr: "pipe" });
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  if (proc.exitCode !== 0 && !options.allowFail) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`);
  }
  return { exitCode: proc.exitCode, stdout, stderr };
};

export const writeOutput = async (entries: Readonly<Record<string, string>>): Promise<void> => {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(entries)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
  await appendFile(outputPath, lines, "utf8");
};

export const requireEnv = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const REVISION = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

// The publish job receives revisions from the bump job, so it accepts nothing but object names.
export const revisionFromEnv = (name: string): string => {
  const value = requireEnv(name);
  if (!REVISION.test(value)) throw new Error(`${name} is not a commit id: ${value}`);
  return value;
};

export const ownedPathsFromEnv = (): readonly string[] =>
  requireEnv("MAINT_OWNED_PATHS").split(/\s+/u).filter(Boolean);

export const isOwned = (path: string, ownedPaths: readonly string[]): boolean =>
  ownedPaths.some((owned) => path === owned || path.startsWith(`${owned}/`));

export const statePaths = (): {
  readonly dir: string;
  readonly skipFile: string;
  readonly titleFile: string;
  readonly bodyFile: string;
  readonly proposalDir: string;
} => {
  const temp = process.env.RUNNER_TEMP ?? "/tmp";
  const dir = join(temp, "maintenance-state");
  return {
    dir,
    skipFile: join(dir, ".skip"),
    titleFile: join(dir, "title.txt"),
    bodyFile: join(dir, "body.md"),
    proposalDir: join(temp, "maintenance-proposal"),
  };
};

// The proposal artifact the bump job uploads and the publish job downloads.
export const proposalFiles = (dir: string) => ({
  title: join(dir, "title.txt"),
  report: join(dir, "report.md"),
  patch: join(dir, "owned.patch"),
});

export const readProposal = async (files: {
  readonly title: string;
  readonly report: string;
}): Promise<{ readonly title: string; readonly report: string }> => {
  const title = (await Bun.file(files.title).text()).trim();
  if (!title) throw new Error("Maintenance check-and-report produced an empty PR title.");
  return { title, report: (await Bun.file(files.report).text()).replace(/\n$/u, "") };
};

export const ownedDiffers = (ownedPaths: readonly string[], from: string, to?: string): boolean =>
  run(
    ["git", "diff", "--quiet", ...(to === undefined ? ["--cached", from] : [from, to]), "--", ...ownedPaths],
    {
      allowFail: true,
    },
  ).exitCode !== 0;

export const remoteBranchHead = (branch: string): string | undefined =>
  run(["git", "ls-remote", "--heads", "origin", `refs/heads/${branch}`]).stdout.split(/\s+/u)[0] || undefined;

// Same-named branches in forks are not ours to edit.
export const openPullRequest = (branch: string): string | undefined =>
  run([
    "gh",
    "pr",
    "list",
    "--state",
    "open",
    "--base",
    "main",
    "--head",
    branch,
    "--json",
    "number,isCrossRepository",
    "--jq",
    ".[] | select(.isCrossRepository == false) | .number",
  ])
    .stdout.trim()
    .split(/\r?\n/u)[0] || undefined;

export type Revisions = {
  readonly base: string;
  readonly start: string;
  readonly branchHead: string | undefined;
};

// Both jobs build the same branch: the bump job to run the hooks on, the publish job to commit on.
export const reconcile = (branch: string, revisions: Revisions, freshSnapshot: boolean): void => {
  run(["git", "checkout", "-q", "-B", branch, revisions.branchHead ?? revisions.start]);
  if (revisions.branchHead === undefined) return;
  const strategy = freshSnapshot ? ["-X", "theirs"] : [];
  run(["git", "merge", "--no-edit", ...strategy, "-m", `Merge main into ${branch}`, revisions.base]);
};
