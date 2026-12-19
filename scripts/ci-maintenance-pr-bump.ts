import { mkdir } from "node:fs/promises";
import {
  openPullRequest,
  ownedDiffers,
  ownedPathsFromEnv,
  proposalFiles,
  readProposal,
  reconcile,
  remoteBranchHead,
  requireEnv,
  run,
  statePaths,
  writeOutput,
} from "./ci-maintenance-pr-branch.ts";

// The bump job: runs the caller's hooks with no write credentials and leaves the proposal as data.

const runBash = (script: string, extraEnv: Record<string, string>): void => {
  if (!script.trim()) return;
  const proc = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", script], {
    env: { ...process.env, ...extraEnv },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) process.exit(proc.exitCode);
};

export const prepare = async (): Promise<void> => {
  const branch = requireEnv("MAINT_BRANCH");
  const ownedPaths = ownedPathsFromEnv();
  const freshSnapshot = process.env.MAINT_FRESH_SNAPSHOT === "true";
  const state = statePaths();
  await mkdir(state.dir, { recursive: true });

  run(["git", "config", "user.name", "github-actions[bot]"]);
  run(["git", "config", "user.email", "github-actions[bot]@users.noreply.github.com"]);
  run(["gh", "auth", "setup-git"]);
  run(["git", "fetch", "origin", "main:refs/remotes/origin/main"]);

  const baseRevision = run(["git", "rev-parse", "origin/main"]).stdout.trim();
  const startRevision = run(["git", "rev-parse", "HEAD"]).stdout.trim();
  const baseEnv = {
    BASE_REVISION: baseRevision,
    BRANCH: branch,
    MAINT_STATE_DIR: state.dir,
    MAINT_SKIP_FILE: state.skipFile,
  };

  if (freshSnapshot) {
    if (startRevision !== baseRevision) {
      console.log("::notice::main advanced since this workflow was queued; skipping the proposal.");
      await writeOutput({ changed: "false" });
      return;
    }
    runBash(process.env.MAINT_PREPARE_FROM_MAIN ?? "", baseEnv);
    if (await Bun.file(state.skipFile).exists()) {
      await writeOutput({ changed: "false" });
      return;
    }
  }

  const branchHead = remoteBranchHead(branch);
  if (branchHead !== undefined) {
    run(["git", "fetch", "origin", `${branch}:refs/remotes/origin/${branch}`]);
    if (freshSnapshot) {
      const excludes = ownedPaths.map((path) => `:(exclude,literal)${path}`);
      const outsideDiff = run(
        ["git", "diff", "--quiet", `${baseRevision}...${branchHead}`, "--", ".", ...excludes],
        { allowFail: true },
      );
      if (outsideDiff.exitCode !== 0) {
        console.log("::error::The rolling branch has changes outside the owned paths; refusing to publish.");
        process.exit(1);
      }
    }
  }
  reconcile(branch, { base: baseRevision, start: startRevision, branchHead }, freshSnapshot);

  runBash(process.env.MAINT_PREPARE ?? "", {
    ...baseEnv,
    BRANCH_EXISTS: branchHead === undefined ? "false" : "true",
  });
  if (await Bun.file(state.skipFile).exists()) {
    await writeOutput({ changed: "false" });
    return;
  }

  // Merging main alone leaves the proposal as published, so it neither pushes nor restarts the PR's CI.
  run(["git", "add", "-A", "--", ...ownedPaths]);
  const changed =
    ownedDiffers(ownedPaths, branchHead ?? startRevision) ||
    // A published proposal without an open PR, for example after `gh pr create` failed, still needs one.
    (branchHead !== undefined &&
      ownedDiffers(ownedPaths, baseRevision) &&
      openPullRequest(branch) === undefined);
  if (!changed) {
    await writeOutput({ changed: "false" });
    return;
  }

  await writeOutput({
    changed: "true",
    "base-revision": baseRevision,
    "start-revision": startRevision,
    "branch-head": branchHead ?? "",
  });
};

export const check = async (): Promise<void> => {
  const ownedPaths = ownedPathsFromEnv();
  const state = statePaths();
  runBash(process.env.MAINT_CHECK_AND_REPORT ?? "", {
    BRANCH: requireEnv("MAINT_BRANCH"),
    MAINT_STATE_DIR: state.dir,
    MAINT_TITLE_FILE: state.titleFile,
    MAINT_BODY_FILE: state.bodyFile,
  });
  const { title, report } = await readProposal({ title: state.titleFile, report: state.bodyFile });

  // The publish job gets the title, the report, and the owned paths' full content.
  const files = proposalFiles(state.proposalDir);
  await mkdir(state.proposalDir, { recursive: true });
  run(["git", "add", "-A", "--", ...ownedPaths]);
  const emptyTree = run(["git", "hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
  await Bun.write(files.title, `${title}\n`);
  await Bun.write(files.report, `${report}\n`);
  // Git writes the patch itself, so owned files that are not UTF-8 keep their bytes.
  run(["git", "diff", "--cached", "--binary", `--output=${files.patch}`, emptyTree, "--", ...ownedPaths]);
};
