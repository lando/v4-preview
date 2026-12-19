#!/usr/bin/env bun
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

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

const run = (
  cmd: readonly string[],
  options: { readonly env?: Record<string, string | undefined>; readonly allowFail?: boolean } = {},
) => {
  const proc = Bun.spawnSync([...cmd], {
    env: options.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  if (proc.exitCode !== 0 && !options.allowFail) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`);
  }
  return { exitCode: proc.exitCode, stdout, stderr };
};

const runBash = (script: string, extraEnv: Record<string, string>): void => {
  if (!script.trim()) return;
  const proc = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", script], {
    env: { ...process.env, ...extraEnv },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) process.exit(proc.exitCode);
};

const writeOutput = async (entries: Readonly<Record<string, string>>): Promise<void> => {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(entries)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
  await appendFile(outputPath, lines, "utf8");
};

const requireEnv = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const statePaths = (): {
  readonly dir: string;
  readonly skipFile: string;
  readonly titleFile: string;
  readonly bodyFile: string;
} => {
  const dir = join(process.env.RUNNER_TEMP ?? "/tmp", "maintenance-state");
  return {
    dir,
    skipFile: join(dir, ".skip"),
    titleFile: join(dir, "title.txt"),
    bodyFile: join(dir, "body.md"),
  };
};

const hasOwnedChanges = (ownedPaths: readonly string[]): boolean => {
  const porcelain = run([
    "git",
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--",
    ...ownedPaths,
  ]).stdout;
  if (porcelain.trim().length > 0) return true;
  return (
    run(["git", "diff", "--quiet", "origin/main...HEAD", "--", ...ownedPaths], { allowFail: true })
      .exitCode !== 0
  );
};

const prepare = async (): Promise<void> => {
  const branch = requireEnv("MAINT_BRANCH");
  const ownedPaths = requireEnv("MAINT_OWNED_PATHS").split(/\s+/u).filter(Boolean);
  const freshSnapshot = process.env.MAINT_FRESH_SNAPSHOT === "true";
  const state = statePaths();
  await mkdir(state.dir, { recursive: true });

  run(["git", "config", "user.name", "github-actions[bot]"]);
  run(["git", "config", "user.email", "github-actions[bot]@users.noreply.github.com"]);
  run(["gh", "auth", "setup-git"]);
  run(["git", "fetch", "origin", "main:refs/remotes/origin/main"]);

  const baseRevision = run(["git", "rev-parse", "origin/main"]).stdout.trim();
  const baseEnv = {
    BASE_REVISION: baseRevision,
    BRANCH: branch,
    MAINT_STATE_DIR: state.dir,
    MAINT_SKIP_FILE: state.skipFile,
  };

  if (freshSnapshot) {
    const headRevision = run(["git", "rev-parse", "HEAD"]).stdout.trim();
    if (headRevision !== baseRevision) {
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

  const branchExists =
    run(["git", "ls-remote", "--exit-code", "--heads", "origin", branch], { allowFail: true }).exitCode === 0;
  if (branchExists) {
    run(["git", "fetch", "origin", `${branch}:refs/remotes/origin/${branch}`]);
    if (freshSnapshot) {
      const excludes = ownedPaths.map((path) => `:(exclude,literal)${path}`);
      const outsideDiff = run(
        ["git", "diff", "--quiet", `origin/main...origin/${branch}`, "--", ".", ...excludes],
        { allowFail: true },
      );
      if (outsideDiff.exitCode !== 0) {
        console.log("::error::The rolling branch has changes outside the owned paths; refusing to publish.");
        process.exit(1);
      }
      run(["git", "checkout", "-B", branch, `origin/${branch}`]);
      run(["git", "merge", "--no-edit", "-X", "theirs", "origin/main"]);
    } else {
      run(["git", "checkout", "-B", branch, `origin/${branch}`]);
      run(["git", "merge", "--no-edit", "origin/main"]);
    }
  } else {
    run(["git", "checkout", "-b", branch]);
  }

  runBash(process.env.MAINT_PREPARE ?? "", {
    ...baseEnv,
    BRANCH_EXISTS: branchExists ? "true" : "false",
  });

  if ((await Bun.file(state.skipFile).exists()) || !hasOwnedChanges(ownedPaths)) {
    await writeOutput({ changed: "false" });
    return;
  }

  await writeOutput({ changed: "true", "base-revision": baseRevision });
};

const readProposal = async (
  state: ReturnType<typeof statePaths>,
): Promise<{ readonly title: string; readonly report: string }> => {
  const title = (await Bun.file(state.titleFile).text()).trim();
  if (!title) throw new Error("Maintenance check-and-report produced an empty PR title.");
  return { title, report: (await Bun.file(state.bodyFile).text()).replace(/\n$/u, "") };
};

// Runs the caller's hook in its own step, so the publishing token is never in the hook's environment.
const check = async (): Promise<void> => {
  const state = statePaths();
  runBash(process.env.MAINT_CHECK_AND_REPORT ?? "", {
    BRANCH: requireEnv("MAINT_BRANCH"),
    MAINT_STATE_DIR: state.dir,
    MAINT_TITLE_FILE: state.titleFile,
    MAINT_BODY_FILE: state.bodyFile,
  });
  await readProposal(state);
};

const publish = async (): Promise<void> => {
  const branch = requireEnv("MAINT_BRANCH");
  const ownedPaths = requireEnv("MAINT_OWNED_PATHS").split(/\s+/u).filter(Boolean);
  const freshSnapshot = process.env.MAINT_FRESH_SNAPSHOT === "true";
  const baseRevision = process.env.MAINT_BASE_REVISION ?? "";
  const state = statePaths();
  const { title, report } = await readProposal(state);

  const porcelain = run([
    "git",
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--",
    ...ownedPaths,
  ]).stdout;
  if (porcelain.trim().length > 0) {
    run(["git", "add", "--", ...ownedPaths]);
    run(["git", "commit", "-m", title, "--only", "--", ...ownedPaths]);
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

  run(["git", "push", "origin", `HEAD:${branch}`]);

  const listArgs = freshSnapshot
    ? [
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
      ]
    : ["gh", "pr", "list", "--state", "open", "--head", branch, "--json", "number", "--jq", ".[].number"];
  const prNumber = run(listArgs).stdout.trim().split(/\r?\n/u)[0] ?? "";
  const reportSection = `${REPORT_START}\n${report}\n${REPORT_END}`;
  const prBodyFile = join(state.dir, "maintenance-pr-body.md");

  if (!prNumber) {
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
  } else {
    const currentBody = run(["gh", "pr", "view", prNumber, "--json", "body", "--jq", ".body"]).stdout.replace(
      /\n$/u,
      "",
    );
    const mergedBody = mergeReportSection(currentBody, reportSection);
    await Bun.write(prBodyFile, `${mergedBody}\n`);
    if (freshSnapshot && mergedBody === currentBody) return;
    run(["gh", "pr", "edit", freshSnapshot ? prNumber : branch, "--title", title, "--body-file", prBodyFile]);
  }
};

const main = async (): Promise<void> => {
  const mode = process.argv[2];
  if (mode === "prepare") {
    await prepare();
  } else if (mode === "check") {
    await check();
  } else if (mode === "publish") {
    await publish();
  } else {
    throw new Error(
      `Usage: bun run scripts/ci-maintenance-pr.ts <prepare|check|publish> (got: ${mode ?? "<none>"})`,
    );
  }
};

if (import.meta.main) await main();
