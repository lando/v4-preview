import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGuideDriftGate } from "../../../scripts/check-guide-drift.ts";
import { GitChangeError } from "../../../scripts/git-changes.ts";
import {
  CONTAINER_COMMAND_BASELINE_PATH,
  addedContainerCommandEntries,
  checkContainerCommandBaselineOnDisk,
} from "../../../scripts/guides/container-command-baseline.ts";
import type { HomeGuideEntry } from "../../../scripts/guides/home-guide-registry.ts";

const homePage = "docs/guides/home.mdx";
const command = "lando exec app -- php -m";
const added = "lando logs -s app";
const base = { [homePage]: [command] };

const homeGuide = `---
id: home
provider: test
---

# Home

<Guide>
  <Scenario id="runs">
    <Step name="run">
      <Run command="version" />
    </Step>
  </Scenario>
</Guide>
`;

const homeEntries: readonly HomeGuideEntry[] = [
  { feature: "home", guide: homePage, sources: ["src/covered.ts"] },
];

test.each([
  {
    name: "rejects an added command",
    current: { [homePage]: [command, added] },
    expected: [{ path: homePage, command: added }],
  },
  {
    name: "rejects a different command even when the entry count stays the same",
    current: { [homePage]: [added] },
    expected: [{ path: homePage, command: added }],
  },
  { name: "accepts a removed command", current: {}, expected: [] },
  { name: "accepts unchanged entries", current: base, expected: [] },
  {
    name: "carries a command from a removed guide",
    current: { "docs/guides/renamed.mdx": [command] },
    removed: [homePage],
    expected: [],
  },
  {
    name: "rejects a new command on a moved guide",
    current: { "docs/guides/renamed.mdx": [command, added] },
    removed: [homePage],
    expected: [{ path: "docs/guides/renamed.mdx", command: added }],
  },
  {
    name: "rejects a copy while the original guide still exists",
    current: { "docs/guides/renamed.mdx": [command] },
    expected: [{ path: "docs/guides/renamed.mdx", command }],
  },
  {
    name: "does not let one moved entry become two",
    current: { "docs/guides/renamed.mdx": [command], "recipes/demo/README.mdx": [command] },
    removed: [homePage],
    expected: [{ path: "recipes/demo/README.mdx", command }],
  },
  {
    name: "does not carry an entry that remains at the old path",
    current: { ...base, "docs/guides/renamed.mdx": [command] },
    removed: [homePage],
    expected: [{ path: "docs/guides/renamed.mdx", command }],
  },
])("$name", ({ current, removed, expected }) => {
  expect(addedContainerCommandEntries(base, current, new Set(removed))).toEqual(expected);
});

const git = (root: string, args: readonly string[]) => {
  const result = Bun.spawnSync({
    cmd: ["git", ...args],
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_MASTER: "1" },
  });
  if (!result.success) throw new Error(result.stderr.toString());
};

const commitBase = (root: string): void => {
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  git(root, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Set up base",
  ]);
};

test.each([
  {
    name: "compares a base without a baseline as an empty baseline",
    onBase: "neither",
    expected: [
      [homePage, command],
      ["docs/guides/added.mdx", added],
    ],
  },
  {
    name: "treats a missing baseline as empty if the base already has the rule",
    onBase: "rule",
    expected: [
      [homePage, command],
      ["docs/guides/added.mdx", added],
    ],
  },
  {
    name: "rejects working-tree growth when a baseline exists",
    onBase: "baseline",
    expected: [["docs/guides/added.mdx", added]],
  },
] as const)("$name", async ({ onBase, expected }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-guide-drift-baseline-"));
  try {
    await mkdir(join(root, "scripts/guides"), { recursive: true });
    await mkdir(join(root, "docs/guides"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await Bun.write(join(root, homePage), homeGuide);
    await Bun.write(join(root, "src/covered.ts"), "export {};\n");
    const baselineFile = join(root, CONTAINER_COMMAND_BASELINE_PATH);
    if (onBase === "baseline") await Bun.write(baselineFile, JSON.stringify(base));
    if (onBase === "rule")
      await Bun.write(join(root, "scripts/guides/container-command-lint.ts"), "export {};\n");
    commitBase(root);
    await Bun.write(baselineFile, JSON.stringify({ ...base, "docs/guides/added.mdx": [added] }));

    const result = await runGuideDriftGate({
      root,
      env: {
        GUIDE_DRIFT_BASE_REF: "HEAD",
        GUIDE_DRIFT_PR_BODY: "Guide-Coverage-Skip: No guide changes are needed for this internal refactor.",
      },
      args: [],
      entries: homeEntries,
    });

    expect(result.stdout).not.toContain("bootstrap");
    for (const [path, argv] of expected) {
      expect(result.stderr).toContain(
        `${CONTAINER_COMMAND_BASELINE_PATH}: guide.container-command.e2e-coverage: ${path}: \`${argv}\``,
      );
    }
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("does not waive");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["working-tree", "commits"] as const)(
  "%s baseline comparison uses the branch point when the base advances",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-guide-drift-baseline-diverged-"));
    try {
      const baselineFile = join(root, CONTAINER_COMMAND_BASELINE_PATH);
      await mkdir(join(root, "scripts/guides"), { recursive: true });
      await mkdir(join(root, "docs/guides"), { recursive: true });
      await mkdir(join(root, "src"), { recursive: true });
      await Bun.write(join(root, homePage), homeGuide);
      await Bun.write(join(root, "src/covered.ts"), "export {};\n");
      await Bun.write(baselineFile, JSON.stringify(base));
      commitBase(root);
      const branchPoint = gitOutput(root, ["rev-parse", "HEAD"]);

      git(root, ["checkout", "-q", "-b", "upstream"]);
      await Bun.write(baselineFile, "{}");
      commitBase(root);
      const upstream = gitOutput(root, ["rev-parse", "HEAD"]);
      git(root, ["checkout", "-q", "-b", "feature", branchPoint]);
      await Bun.write(join(root, "branch.txt"), "Independent branch work\n");
      commitBase(root);
      const head = gitOutput(root, ["rev-parse", "HEAD"]);

      const env =
        mode === "commits"
          ? { GUIDE_DRIFT_BASE_SHA: upstream, GUIDE_DRIFT_HEAD_SHA: head }
          : { GUIDE_DRIFT_BASE_REF: "upstream" };
      if (mode === "commits") {
        // The explicit SHA pair, rather than checkout HEAD, selects the branch point.
        git(root, ["checkout", "-q", "upstream"]);
        await Bun.write(baselineFile, JSON.stringify(base));
      }
      const unchanged = await runGuideDriftGate({ root, env, args: [], entries: homeEntries });
      expect(unchanged.exitCode).toBe(0);
      expect(unchanged.stderr).toBe("");

      // A real addition must still fail, even with a valid guide-coverage skip.
      await Bun.write(baselineFile, JSON.stringify({ [homePage]: [command, added] }));
      const growth = await runGuideDriftGate({
        root,
        env: {
          ...env,
          GUIDE_DRIFT_PR_BODY: "Guide-Coverage-Skip: No guide changes are needed for this internal refactor.",
        },
        args: [],
        entries: homeEntries,
      });
      expect(growth.exitCode).toBe(1);
      expect(growth.stderr).toContain(`${homePage}: \`${added}\``);
      expect(growth.stderr).not.toContain(`${homePage}: \`${command}\``);
      expect(growth.stderr).toContain("does not waive");

      // A clean checkout must still reject an addition committed on the feature branch.
      if (mode === "commits") {
        await Bun.write(baselineFile, "{}");
        git(root, ["checkout", "-q", "feature"]);
        await Bun.write(baselineFile, JSON.stringify({ [homePage]: [command, added] }));
      }
      commitBase(root);
      expect(gitOutput(root, ["status", "--porcelain"])).toBe("");
      const committedGrowth = await runGuideDriftGate({
        root,
        env:
          mode === "commits"
            ? { GUIDE_DRIFT_BASE_SHA: upstream, GUIDE_DRIFT_HEAD_SHA: gitOutput(root, ["rev-parse", "HEAD"]) }
            : env,
        args: [],
        entries: homeEntries,
      });
      expect(committedGrowth.exitCode).toBe(1);
      expect(committedGrowth.stderr).toContain(`${homePage}: \`${added}\``);
      expect(committedGrowth.stderr).not.toContain(`${homePage}: \`${command}\``);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each(["working-tree", "commits"] as const)(
  "%s growth is not excused by an allowance added upstream",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-guide-drift-baseline-upstream-"));
    try {
      const baselineFile = join(root, CONTAINER_COMMAND_BASELINE_PATH);
      await mkdir(join(root, "scripts/guides"), { recursive: true });
      await mkdir(join(root, "docs/guides"), { recursive: true });
      await mkdir(join(root, "src"), { recursive: true });
      await Bun.write(join(root, homePage), homeGuide);
      await Bun.write(join(root, "src/covered.ts"), "export {};\n");
      await Bun.write(baselineFile, JSON.stringify(base));
      commitBase(root);
      const branchPoint = gitOutput(root, ["rev-parse", "HEAD"]);
      git(root, ["checkout", "-q", "-b", "upstream"]);
      await Bun.write(baselineFile, JSON.stringify({ [homePage]: [command, added] }));
      commitBase(root);
      git(root, ["checkout", "-q", "-b", "feature", branchPoint]);
      await Bun.write(baselineFile, JSON.stringify({ [homePage]: [command, added] }));

      const result = await runGuideDriftGate({
        root,
        env:
          mode === "commits"
            ? {
                GUIDE_DRIFT_BASE_SHA: gitOutput(root, ["rev-parse", "upstream"]),
                GUIDE_DRIFT_HEAD_SHA: branchPoint,
              }
            : { GUIDE_DRIFT_BASE_REF: "upstream" },
        args: [],
        entries: homeEntries,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`${homePage}: \`${added}\``);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

const gitOutput = (root: string, args: readonly string[]): string => {
  const result = Bun.spawnSync({
    cmd: ["git", ...args],
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_MASTER: "1" },
  });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

test("an invalid comparison commit rejects the baseline read with a GitChangeError", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-guide-drift-baseline-error-"));
  try {
    await mkdir(join(root, "scripts/guides"), { recursive: true });
    await Bun.write(join(root, "scripts/guides/container-command-lint.ts"), "export {};\n");
    commitBase(root);

    try {
      await checkContainerCommandBaselineOnDisk(root, "0".repeat(40));
    } catch (error) {
      expect(error).toBeInstanceOf(GitChangeError);
      expect((error as GitChangeError)._tag).toBe("GitChangeError");
      expect((error as GitChangeError).remediation.length).toBeGreaterThan(0);
      return;
    }
    throw new Error("expected the baseline read to reject");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed baseline git read fails the gate with a remediation and a failed summary", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-guide-drift-baseline-gitfail-"));
  try {
    await mkdir(join(root, "scripts/guides"), { recursive: true });
    await mkdir(join(root, "docs/guides"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await Bun.write(join(root, homePage), homeGuide);
    await Bun.write(join(root, "src/covered.ts"), "export {};\n");
    await Bun.write(join(root, CONTAINER_COMMAND_BASELINE_PATH), JSON.stringify(base));
    await Bun.write(join(root, "scripts/guides/container-command-lint.ts"), "export {};\n");
    commitBase(root);

    // Corrupt only the baseline blob at the base: discovery compares trees, so the
    // baseline read is the first command that needs the content.
    const blob = gitOutput(root, ["rev-parse", `HEAD:${CONTAINER_COMMAND_BASELINE_PATH}`]);
    await rm(join(root, ".git/objects", blob.slice(0, 2), blob.slice(2)));

    const summaryPath = join(root, "step-summary.md");
    await Bun.write(summaryPath, "");
    const result = await runGuideDriftGate({
      root,
      env: { GUIDE_DRIFT_BASE_REF: "HEAD", GITHUB_STEP_SUMMARY: summaryPath },
      args: [],
      entries: homeEntries,
    });
    const summary = await Bun.file(summaryPath).text();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("GitChangeError:");
    expect(result.stderr).toContain("fetch-depth: 0");
    expect(summary).toContain("Status: failed.");
    expect(summary).toContain("GitChangeError");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
