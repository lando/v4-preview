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

// The publish job: holds the App token and treats the bump job's proposal as data it must check.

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

  const botName = `${appSlug}[bot]`;
  const botId = run(["gh", "api", `users/${botName}`, "--jq", ".id"]).stdout.trim();
  run(["git", "config", "user.name", botName]);
  run(["git", "config", "user.email", `${botId}+${botName}@users.noreply.github.com`]);
  run(["gh", "auth", "setup-git"]);
  run(["git", "fetch", "origin", "main:refs/remotes/origin/main"]);

  const currentHead = remoteBranchHead(branch);
  if (currentHead !== branchHead) {
    console.log(
      `::notice::${branch} changed while this run prepared its proposal; the next run reconciles it.`,
    );
    return;
  }
  if (branchHead !== undefined) run(["git", "fetch", "origin", `${branch}:refs/remotes/origin/${branch}`]);
  reconcile(branch, { base: baseRevision, start: startRevision, branchHead }, freshSnapshot);

  run(["git", "rm", "-r", "-q", "--ignore-unmatch", "--", ...ownedPaths]);
  if ((await Bun.file(files.patch).size) > 0) run(["git", "apply", "--index", files.patch]);
  const staged = run(["git", "diff", "--cached", "--name-only", "--no-renames", "HEAD"])
    .stdout.split("\n")
    .filter(Boolean);
  const outside = staged.filter((path) => !isOwned(path, ownedPaths));
  if (outside.length > 0)
    throw new Error(`The proposal changes paths it does not own: ${outside.join(", ")}`);
  if (staged.length > 0) run(["git", "commit", "-q", "-m", title]);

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
  if (branchHead === undefined ? head !== startRevision : ownedDiffers(ownedPaths, branchHead, head)) {
    run(["git", "push", "origin", `HEAD:refs/heads/${branch}`]);
  } else if (branchHead === undefined) {
    console.log("::notice::The proposal matches main; nothing to publish.");
    return;
  }

  const prNumber = openPullRequest(branch);
  const reportSection = `${REPORT_START}\n${report}\n${REPORT_END}`;
  const prBodyFile = join(state.dir, "maintenance-pr-body.md");
  await mkdir(state.dir, { recursive: true });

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
