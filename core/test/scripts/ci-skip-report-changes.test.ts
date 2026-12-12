import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addedLines, changedLinesSince, onChangedLines } from "../../../scripts/ci-skip-report-changes.ts";
import type { NeverRanTest, SkipReportModel } from "../../../scripts/ci-skip-report-data.ts";
import { skipAnnotations } from "../../../scripts/ci-skip-report-render.ts";

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
};

const repo = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-skip-changes-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  return root;
};

test("counts lines the working tree added since the merge base, including untracked files", async () => {
  const root = await repo();
  const cwd = process.cwd();
  try {
    await writeFile(join(root, "a.test.ts"), "one\ntwo\nthree\n");
    await writeFile(join(root, "gone.test.ts"), "x\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    git(root, "config", "diff.noprefix", "true");
    await writeFile(join(root, "a.test.ts"), "one\nTWO\nthree\nfour\nfive\n");
    await rm(join(root, "gone.test.ts"));
    await mkdir(join(root, "dir with space"));
    await writeFile(join(root, "dir with space", "new.test.ts"), "a\nb");
    process.chdir(root);
    const added = await changedLinesSince("HEAD");
    expect(Object.fromEntries([...added].map(([file, lines]) => [file, [...lines]]))).toEqual({
      "a.test.ts": [2, 4, 5],
      "dir with space/new.test.ts": [1, 2],
    });
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("a header git had to quote does not credit its hunks to the previous file", () => {
  const diff = ["+++ b/a.test.ts", "@@ -1,0 +2 @@", '+++ "b/odd\\tname.test.ts"', "@@ -1,0 +7,2 @@"].join(
    "\n",
  );
  expect(Object.fromEntries([...addedLines(diff)].map(([file, lines]) => [file, [...lines]]))).toEqual({
    "a.test.ts": [2],
  });
});

const neverRan = (name: string, line: number | undefined): NeverRanTest => ({
  file: "core/test/a.test.ts",
  name,
  line,
  owner: "unit",
  runId: 1,
  headSha: "abc",
  isNew: false,
});

test("keeps only findings on added lines and drops allowlist staleness", () => {
  const model: SkipReportModel = {
    stopped: [],
    neverRan: [neverRan("changed", 4), neverRan("untouched", 9), neverRan("no line", undefined)],
    unknown: [
      { file: "core/test/a.test.ts", tests: 2, missing: ["nightly-tier"] },
      { file: "core/test/b.test.ts", tests: 1, missing: ["nightly-tier"] },
    ],
    staleAllowlist: [{ file: "core/test/a.test.ts", name: undefined, kind: "absent" }],
  };
  const changed = onChangedLines(model, new Map([["core/test/a.test.ts", new Set([4])]]));
  expect(changed.neverRan.map(({ name }) => name)).toEqual(["changed"]);
  expect(changed.unknown.map(({ file }) => file)).toEqual(["core/test/a.test.ts"]);
  expect(changed.staleAllowlist).toEqual([]);
});

test("annotations escape workflow-command characters in names and paths", () => {
  const [annotation] = skipAnnotations({
    stopped: [],
    neverRan: [{ ...neverRan("50% done, a:b\nnext", 4), file: "core/test/a,b.test.ts" }],
    unknown: [],
    staleAllowlist: [],
  });
  expect(annotation).toStartWith(
    "::warning file=core/test/a%2Cb.test.ts,line=4,title=Test never ran in CI::50%25 done, a:b%0Anext",
  );
});

test("--changed-since warns on a never-ran test the working tree added, not on older ones", async () => {
  const root = await repo();
  const owned = "core/test/scripts/ci-skip-report-changes.test.ts";
  try {
    await mkdir(join(root, "core/test/scripts"), { recursive: true });
    await writeFile(join(root, owned), 'test.skip("old", () => {});\n');
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    await writeFile(join(root, owned), 'test.skip("old", () => {});\ntest.skip("new", () => {});\n');
    await mkdir(join(root, "results"));
    await writeFile(
      join(root, "results", "unit.xml"),
      `<testsuites><testsuite name="${owned}" file="${owned}">
<testcase name="old" file="${owned}" line="1"><skipped /></testcase>
<testcase name="new" file="${owned}" line="2"><skipped /></testcase>
</testsuite></testsuites>`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        resolve(import.meta.dirname, "../../../scripts/ci-skip-report.ts"),
        "--results",
        "results",
        "--changed-since",
        "HEAD",
      ],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GH_REPO: "owner/repo", GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "" },
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    const warnings = stdout.split("\n").filter((line) => line.startsWith("::warning "));
    expect(warnings).toEqual([
      expect.stringContaining(`file=${owned},line=2,title=Test never ran in CI::new was skipped`),
    ]);
    expect(stdout).toContain("Only tests on lines changed since `HEAD` are listed.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
