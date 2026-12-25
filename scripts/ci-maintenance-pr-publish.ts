import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  isOwned,
  openPullRequest,
  ownedDiffers,
  ownedPathsFromEnv,
  proposalFiles,
  readProposal,
  reconcile,
  remoteBranchHead,
  requireEnv,
  revisionFromEnv,
  run,
  statePaths,
} from "./ci-maintenance-pr-branch.ts";

// The jobs that take the bump job's proposal as data they must check: `apply` for the verify job, and
// `publish`, which holds the App token.

const REPORT_START = "<!-- maintenance-report:start -->";
const REPORT_END = "<!-- maintenance-report:end -->";

export const mergeReportSection = (currentBody: string, reportSection: string): string => {
  const lines = currentBody.split(/\r?\n/u);
  const endIdx = lines.indexOf(REPORT_END);
  if (endIdx <= 0) return reportSection;
  const startIdx = lines.lastIndexOf(REPORT_START, endIdx - 1);
  if (startIdx === -1) return reportSection;
  return [...lines.slice(0, startIdx), reportSection, ...lines.slice(endIdx + 1)].join("\n");
};

// Lists the proposal's paths from a scratch index, so a tampered proposal fails before the checkout changes.
const refuseUnownedPaths = async (
  patch: string,
  indexFile: string,
  ownedPaths: readonly string[],
): Promise<void> => {
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  if ((await Bun.file(patch).size) > 0) run(["git", "apply", "--cached", patch], { env });
  const tree = run(["git", "write-tree"], { env }).stdout.trim();
  const outside = run(["git", "ls-tree", "-r", "-z", "--name-only", tree])
    .stdout.split("\0")
    .filter((path) => path !== "" && !isOwned(path, ownedPaths));
  if (outside.length > 0)
    throw new Error(`The proposal changes paths it does not own: ${outside.join(", ")}`);
};

/** Replaces the owned paths with the proposal's content, in the index and the working tree. */
const applyOwnedPaths = async (patch: string, ownedPaths: readonly string[]): Promise<void> => {
  run(["git", "rm", "-r", "-q", "--ignore-unmatch", "--", ...ownedPaths]);
  if ((await Bun.file(patch).size) > 0) run(["git", "apply", "--index", patch]);
};

/** Puts the bump job's proposal in this checkout, so the verify job can run it. */
export const apply = async (): Promise<void> => {
  const ownedPaths = ownedPathsFromEnv();
  const state = statePaths();
  const { patch } = proposalFiles(state.proposalDir);
  await mkdir(state.dir, { recursive: true });
  await refuseUnownedPaths(patch, join(state.dir, "proposal.index"), ownedPaths);
  await applyOwnedPaths(patch, ownedPaths);
};

const isAncestor = (ancestor: string, descendant: string): boolean =>
  run(["git", "merge-base", "--is-ancestor", ancestor, descendant], { allowFail: true }).exitCode === 0;

const upsertPullRequest = async (
  branch: string,
  title: string,
  report: string,
  dir: string,
): Promise<void> => {
  const prNumber = openPullRequest(branch);
  const reportSection = `${REPORT_START}\n${report}\n${REPORT_END}`;
  const prBodyFile = join(dir, "maintenance-pr-body.md");

  if (prNumber === undefined) {
    await Bun.write(prBodyFile, `${reportSection}\n`);
    run([
      "gh",
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      branch,
      "--title",
      title,
      "--body-file",
      prBodyFile,
    ]);
    return;
  }
  const current = JSON.parse(run(["gh", "pr", "view", prNumber, "--json", "title,body"]).stdout) as {
    readonly title: string;
    readonly body: string;
  };
  const currentBody = current.body.replace(/\n$/u, "");
  const mergedBody = mergeReportSection(currentBody, reportSection);
  if (current.title === title && mergedBody === currentBody) return;
  await Bun.write(prBodyFile, `${mergedBody}\n`);
  run(["gh", "pr", "edit", prNumber, "--title", title, "--body-file", prBodyFile]);
};

export const publish = async (): Promise<void> => {
  const branch = requireEnv("MAINT_BRANCH");
  const ownedPaths = ownedPathsFromEnv();
  const freshSnapshot = process.env.MAINT_FRESH_SNAPSHOT === "true";
  const baseRevision = revisionFromEnv("MAINT_BASE_REVISION");
  const startRevision = revisionFromEnv("MAINT_START_REVISION");
  const branchHead = process.env.MAINT_BRANCH_HEAD ? revisionFromEnv("MAINT_BRANCH_HEAD") : undefined;
  const appSlug = requireEnv("MAINT_APP_SLUG");
  const state = statePaths();
  const files = proposalFiles(state.proposalDir);
  const { title, report } = await readProposal(files);
  await mkdir(state.dir, { recursive: true });
  await refuseUnownedPaths(files.patch, join(state.dir, "proposal.index"), ownedPaths);

  const botName = `${appSlug}[bot]`;
  const botId = run(["gh", "api", `users/${botName}`, "--jq", ".id"]).stdout.trim();
  run(["git", "config", "user.name", botName]);
  run(["git", "config", "user.email", `${botId}+${botName}@users.noreply.github.com`]);
  run(["gh", "auth", "setup-git"]);
  run(["git", "fetch", "origin", "main:refs/remotes/origin/main"]);

  const currentHead = remoteBranchHead(branch);
  if (currentHead !== undefined) run(["git", "fetch", "origin", `${branch}:refs/remotes/origin/${branch}`]);
  // A retried publish may find the commit it pushed before failing. Any other change is left for the next run.
  const earlierPush = currentHead !== branchHead ? currentHead : undefined;
  const moved = `::notice::${branch} changed while this run prepared its proposal; the next run reconciles it.`;
  if (
    currentHead !== branchHead &&
    (earlierPush === undefined || !isAncestor(branchHead ?? startRevision, earlierPush))
  ) {
    console.log(moved);
    return;
  }
  reconcile(branch, { base: baseRevision, start: startRevision, branchHead }, freshSnapshot);

  await applyOwnedPaths(files.patch, ownedPaths);
  if (run(["git", "diff", "--cached", "--quiet", "HEAD"], { allowFail: true }).exitCode !== 0) {
    run(["git", "commit", "-q", "-m", title]);
  }

  if (freshSnapshot) {
    const mainHead = run(["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"]).stdout.split(
      /\s+/u,
    )[0];
    if (mainHead !== baseRevision) {
      console.log("::notice::main advanced while preparing this snapshot; skipping the proposal.");
      return;
    }
  }

  const head = run(["git", "rev-parse", "HEAD"]).stdout.trim();
  if (earlierPush !== undefined) {
    if (run(["git", "diff", "--quiet", head, earlierPush], { allowFail: true }).exitCode !== 0) {
      console.log(moved);
      return;
    }
    await upsertPullRequest(branch, title, report, state.dir);
    return;
  }
  if (branchHead === undefined ? head !== startRevision : ownedDiffers(ownedPaths, branchHead, head)) {
    run(["git", "push", "origin", `HEAD:refs/heads/${branch}`]);
  } else if (branchHead === undefined) {
    console.log("::notice::The proposal matches main; nothing to publish.");
    return;
  }
  await upsertPullRequest(branch, title, report, state.dir);
};
