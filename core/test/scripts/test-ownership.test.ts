import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  checkTestOwnership,
  collectTestInventory,
  formatOwnershipIssue,
} from "../../../scripts/test-ownership.ts";
import { collectShardedTestFiles } from "../../../scripts/test-shards.ts";
import { createTestSelectionFixture } from "./support/test-selection-fixture.ts";

test.each([
  { workspaces: ["pkg", "packages/*"], run: "bun run test:selection live" },
  { workspaces: { packages: ["pkg", "packages/*"] }, run: "FIXTURE=1 bun run test:selection live" },
])("discovers workspace tests and derives owners without workflows: %j", async ({ workspaces, run }) => {
  await using fixture = await createTestSelectionFixture();
  await fixture.put("package.json", JSON.stringify({ workspaces }));
  await fixture.put("packages/nested/package.json", JSON.stringify({ name: "@fixture/nested" }));
  await fixture.put("packages/nested/test/unit.test.ts");
  await fixture.workflow(run);
  const options = {
    ...fixture.options,
    selections: [{ ...fixture.selections[0], paths: ["pkg/test/"] }],
  };
  expect((await checkTestOwnership(options)).issues).toEqual([]);
  await rm(join(fixture.root, ".github"), { recursive: true });
  expect(await collectTestInventory(options)).toEqual([
    { path: "packages/nested/test/unit.test.ts", owners: ["unit"] },
    { path: "pkg/test/live.integration.test.ts", owners: ["live"], needs: "Fixture socket" },
    { path: "pkg/test/unit.test.ts", owners: ["live", "unit"], needs: "Fixture socket" },
  ]);
  expect(await collectShardedTestFiles(fixture.root)).toEqual([
    "packages/nested/test/unit.test.ts",
    "pkg/test/unit.test.ts",
  ]);
});

test.each([
  "",
  "bun run test:selection live-extra",
  "echo bun run test:selection live",
  "# bun run test:selection live",
])("rejects absent execution or a non-invoking runner reference: %s", async (run) => {
  await using fixture = await createTestSelectionFixture();
  await fixture.workflow(run);
  const { issues } = await checkTestOwnership(fixture.options);
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["UNBOUND_SELECTION", ["live", "ci.yml", "live"]],
  ]);
});

test("checks each positive selector separately even when a sibling selector still matches", async () => {
  await using fixture = await createTestSelectionFixture();
  const selection = fixture.selections[0];
  const { issues } = await checkTestOwnership({
    ...fixture.options,
    selections: [{ ...selection, paths: [...selection.paths, "pkg/test/missing*.test.ts"] }],
  });
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["STALE_SELECTOR", ["live", "pkg/test/missing*.test.ts"]],
  ]);
});

test("reports a provider matrix check whose test file or test name no longer exists", async () => {
  await using fixture = await createTestSelectionFixture();
  const path = "pkg/test/live.integration.test.ts";
  await fixture.put(path, 'test("starts an app", () => {});\n');
  const check = (id: string, file: string, ...rest: string[]) => ({
    id,
    command: ["bun", "test", `./${file}`, ...rest],
  });
  const { issues } = await checkTestOwnership({
    ...fixture.options,
    planChecks: [
      check("current", path, "--test-name-pattern", "starts an app"),
      check("moved", "pkg/test/moved.test.ts"),
      { ...check("renamed", path, "--test-name-pattern", "boots an app"), advisory: true },
    ],
  });
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["STALE_SELECTOR", ["moved", "pkg/test/moved.test.ts"]],
    ["STALE_SELECTOR", ["renamed", "boots an app"]],
  ]);
});

test("does not let a selection with no job bindings hide a test from units", async () => {
  await using fixture = await createTestSelectionFixture();
  const { entries, issues } = await checkTestOwnership({
    ...fixture.options,
    selections: [
      ...fixture.selections,
      { id: "dedicated", paths: ["pkg/test/unit.test.ts"], unit: "exclude", jobs: [] },
    ],
  });
  expect(entries.find((entry) => entry.path === "pkg/test/unit.test.ts")?.owners).toEqual(["dedicated"]);
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([["UNBOUND_SELECTION", ["dedicated"]]]);
});

test("reports an unowned integration with the files to edit for ownership", async () => {
  await using fixture = await createTestSelectionFixture();
  await fixture.put("pkg/test/unowned.integration.test.ts");
  const { issues } = await checkTestOwnership(fixture.options);
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["UNOWNED", ["pkg/test/unowned.integration.test.ts"]],
  ]);
  expect(issues[0]?.remediation).toContain("scripts/test-selections.ts");
  expect(issues[0]?.remediation).toContain("scripts/test-ownership.ts");
});

test("reports each test job that does not upload its per-test results", async () => {
  await using fixture = await createTestSelectionFixture();
  await fixture.workflow(undefined, undefined, { uploads: false });
  const { issues } = await checkTestOwnership(fixture.options);
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["RESULTS_NOT_UPLOADED", ["ci.yml", "live"]],
    ["RESULTS_NOT_UPLOADED", ["ci.yml", "unit-tests-linux-x64-shard"]],
  ]);
  expect(issues[0]?.remediation).toContain("./.github/actions/upload-test-results");
});

test("requires a test-results upload for enabled guide runner jobs outside named selections", async () => {
  await using fixture = await createTestSelectionFixture();
  const guideStep = {
    run: 'LANDO_TEST_RESULTS_DIR="$LANDO_TEST_RESULTS_DIR/bun-shell-smoke" bun run scripts/test-reporters/run-guide-scenarios.ts smoke.test.ts',
  };
  await fixture.put(
    ".github/workflows/guides.yml",
    Bun.YAML.stringify({
      jobs: {
        missing: { steps: [guideStep] },
        reporting: { steps: [guideStep, { uses: "./.github/actions/upload-test-results" }] },
        disabled: { steps: [{ ...guideStep, if: false }] },
      },
    }),
  );
  const { issues } = await checkTestOwnership(fixture.options);
  expect(issues.map(({ code, paths }) => [code, paths])).toEqual([
    ["RESULTS_NOT_UPLOADED", ["guides.yml", "missing"]],
  ]);
});

test.each([
  "bun test pkg/test/unit.test.ts",
  "bun --no-orphans test pkg/test/unit.test.ts",
  "env FIXTURE=1 bun test pkg/test/unit.test.ts",
])("rejects raw test execution: %s", async (command) => {
  await using fixture = await createTestSelectionFixture();
  await fixture.workflow(`bun run test:selection live\n${command}`);
  const { issues } = await checkTestOwnership(fixture.options);
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([["RAW_BUN_TEST", ["ci.yml", "live"]]]);
});

test.each(["--test-name-pattern", "--test-name-pattern=live case", "-t", "-t=live case"])(
  "filtered catalog selections cannot own or exclude whole files: %s",
  async (flag) => {
    await using fixture = await createTestSelectionFixture();
    const result = await checkTestOwnership({
      ...fixture.options,
      selections: fixture.selections.map((selection) => ({
        ...selection,
        paths: [...selection.paths, "pkg/test/unit.test.ts"],
        args: [flag, ...(flag.includes("=") ? [] : ["live case"])],
        unit: "exclude",
      })),
    });
    expect(result.issues.map((issue) => [issue.code, issue.paths])).toEqual([
      ["UNOWNED", ["pkg/test/live.integration.test.ts"]],
    ]);
    expect(result.entries.find((entry) => entry.path === "pkg/test/unit.test.ts")?.owners).toEqual(["unit"]);
  },
);

test.each([false, "false"])(
  "a literally disabled workflow step cannot bind a selection: %s",
  async (disabled) => {
    await using fixture = await createTestSelectionFixture();
    await fixture.workflow("bun run test:selection live", undefined, { if: disabled });
    const { issues } = await checkTestOwnership(fixture.options);
    expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
      ["UNBOUND_SELECTION", ["live", "ci.yml", "live"]],
    ]);
  },
);

test.each(["", "1/4", "${{ matrix.shard }}", "${{ matrix.shard }}/3"])(
  "unit binding requires the declared shard argument: %s",
  async (argument) => {
    await using fixture = await createTestSelectionFixture();
    await fixture.workflow("bun run test:selection live", undefined, {
      unitRun: `bun run test:unit:shard ${argument}`,
    });
    const { issues } = await checkTestOwnership(fixture.options);
    expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
      ["UNBOUND_SELECTION", ["unit", "ci.yml", "unit-tests-linux-x64-shard"]],
    ]);
  },
);

test.each(["--test-name-pattern", "--test-name-pattern=live case", "-t", "-t=live case"])(
  "pattern-only and advisory matrix checks cannot own a whole file: %s",
  async (flag) => {
    await using fixture = await createTestSelectionFixture();
    const path = "pkg/test/matrix.integration.test.ts";
    await fixture.put(path, 'test("live case", () => {});\n');
    const planChecks = [
      {
        id: "matrix:pattern",
        command: ["bun", "test", `./${path}`, flag, ...(flag.includes("=") ? [] : ["live case"])],
      },
      { id: "matrix:advisory", command: ["bun", "test", path], advisory: true },
    ];
    const { issues } = await checkTestOwnership({ ...fixture.options, planChecks });
    expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([["UNOWNED", [path]]]);
    const result = await checkTestOwnership({
      ...fixture.options,
      planChecks: [...planChecks, { id: "matrix:whole-file", command: ["bun", "test", `./${path}`] }],
    });
    expect(result.issues).toEqual([]);
    expect(result.entries.find((entry) => entry.path === path)?.owners).toEqual(["matrix:whole-file"]);
  },
);

test("unit exclusions follow matched selections after ignores without excluding adjacent files", async () => {
  await using fixture = await createTestSelectionFixture();
  await fixture.put("pkg/test/dedicated/owned.test.ts");
  await fixture.put("pkg/test/dedicated/ordinary.test.ts");
  const entries = await collectTestInventory({
    ...fixture.options,
    selections: [
      ...fixture.selections,
      {
        id: "dedicated",
        paths: ["pkg/test/dedicated/"],
        ignore: ["**/ordinary.test.ts"],
        unit: "exclude",
        jobs: [],
      },
    ],
  });
  expect(entries.filter((entry) => entry.owners.includes("unit")).map((entry) => entry.path)).toEqual([
    "pkg/test/dedicated/ordinary.test.ts",
    "pkg/test/unit.test.ts",
  ]);
  expect(entries.find((entry) => entry.path.endsWith("/owned.test.ts"))?.owners).toEqual(["dedicated"]);
});

test("ignores gitignored files and omits tracked worktree deletions", async () => {
  await using fixture = await createTestSelectionFixture();
  await fixture.put(".gitignore", "pkg/test/ignored.test.ts\n");
  await fixture.put("pkg/test/ignored.test.ts");
  await fixture.put("pkg/test/deleted.test.ts");
  const child = Bun.spawn(["git", "add", "pkg/test/deleted.test.ts"], {
    cwd: fixture.root,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(0);
  await rm(join(fixture.root, "pkg/test/deleted.test.ts"));
  expect((await collectTestInventory(fixture.options)).map((entry) => entry.path)).toEqual([
    "pkg/test/live.integration.test.ts",
    "pkg/test/unit.test.ts",
  ]);
});

test("reports unknown test locations and stale or selected manual gaps together", async () => {
  await using fixture = await createTestSelectionFixture();
  await fixture.put("forgotten/test/lost.test.ts");
  const { issues } = await checkTestOwnership({
    ...fixture.options,
    manual: {
      "pkg/test/live.integration.test.ts": "Fixture socket",
      "pkg/test/missing.integration.test.ts": "Missing fixture socket",
    },
    expectedSkips: [
      { file: "pkg/test/unit.test.ts", reason: "present" },
      { file: "pkg/test/missing-skip.test.ts", reason: "gone" },
    ],
  });
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["EXPECTED_SKIPS_STALE", ["pkg/test/missing-skip.test.ts"]],
    ["MANUAL_SELECTED", ["pkg/test/live.integration.test.ts"]],
    ["MANUAL_STALE", ["pkg/test/missing.integration.test.ts"]],
    ["UNKNOWN_LOCATION", ["forgotten/test/lost.test.ts"]],
  ]);
  expect(await collectShardedTestFiles(fixture.root)).toEqual(["pkg/test/unit.test.ts"]);
});

test("checks the exact unit shard matrix and the Go builder without treating Go files as Bun units", async () => {
  await using fixture = await createTestSelectionFixture();
  await fixture.put("core/container-helper/main_test.go", "package main\n");
  await fixture.workflow(
    "bun run test:selection live\nbun run scripts/build-container-helper.ts --test",
    [1, 2],
  );
  const { entries, issues } = await checkTestOwnership({
    ...fixture.options,
    selections: [
      ...fixture.selections,
      {
        id: "container-helper-go",
        paths: ["core/container-helper/**/*_test.go"],
        runner: "go",
        jobs: [{ workflow: "ci.yml", job: "live" }],
      },
    ],
  });
  expect(entries.find((entry) => entry.path.endsWith(".go"))?.owners).toEqual(["container-helper-go"]);
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["UNBOUND_SELECTION", ["unit", "ci.yml", "unit-tests-linux-x64-shard"]],
  ]);
});

test("the real repository has no unowned tests or unexecuted declarations", async () => {
  const [result, withoutPresets] = await Promise.all([
    checkTestOwnership(),
    collectTestInventory({ presets: [] }),
  ]);
  expect(result.issues.map(formatOwnershipIssue)).toEqual([]);
  expect(withoutPresets).toEqual(result.entries);
});

test("a preset checks every selector but cannot admit a test with live prerequisites", async () => {
  await using fixture = await createTestSelectionFixture();
  const { issues } = await checkTestOwnership({
    ...fixture.options,
    presets: [
      {
        kind: "preset",
        id: "upgrade",
        paths: ["pkg/test/", "pkg/test/missing.test.ts"],
      },
    ],
  });
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["PRESET_FILE", ["upgrade", "pkg/test/live.integration.test.ts"]],
    ["STALE_SELECTOR", ["upgrade", "pkg/test/missing.test.ts"]],
  ]);
});

test.each([
  "CHECK=1 bun run test:selection 'upgrade'",
  "bun test:selection upgrade",
  "bun scripts/run-test-selection.ts upgrade",
])("a contributor preset cannot run from a workflow: %s", async (command) => {
  await using fixture = await createTestSelectionFixture();
  await fixture.workflow(`bun run test:selection live\n${command}`);
  const { issues } = await checkTestOwnership({
    ...fixture.options,
    presets: [{ kind: "preset", id: "upgrade", paths: ["pkg/test/unit.test.ts"] }],
  });
  expect(issues.map((issue) => [issue.code, issue.paths])).toEqual([
    ["WORKFLOW_PRESET", ["upgrade", "ci.yml", "live"]],
  ]);
});
