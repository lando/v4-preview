import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { type DevGuidesWorkspace, makeDevGuidesWorkspace } from "./fixtures/dev-guides-workspace.ts";

let workspace: DevGuidesWorkspace;
let repoRoot: string;
let generatedRoot: string;
beforeAll(async () => {
  workspace = await makeDevGuidesWorkspace(resolve(import.meta.dirname, "../../.."));
  repoRoot = workspace.root;
  generatedRoot = resolve(repoRoot, "test/scenarios/generated/guides");
}, 60_000);
afterAll(async () => {
  await workspace?.dispose();
});

const guideContent = (guideId: string, run = '<Run command="{{appName}}" />'): string =>
  [
    "---",
    `id: ${guideId}`,
    "provider: test",
    "---",
    "",
    "<Guide>",
    '  <Scenario id="runs">',
    '    <Step name="run">',
    '      <Variable name="appName" value="version" display="Node/Postgres" />',
    `      ${run}`,
    "    </Step>",
    "  </Scenario>",
    "</Guide>",
    "",
  ].join("\n");

const hiddenGuideContent = (guideId: string): string =>
  [
    "---",
    `id: ${guideId}`,
    "provider: test",
    "---",
    "",
    "<Guide>",
    '  <Scenario id="runs">',
    '    <Hidden reason="seed deterministic state invisibly">',
    '      <Step name="seed">',
    '        <Variable name="seedName" value="version" display="Seed App" />',
    '        <UseFixture name="hidden-fixture" />',
    '        <Run command="{{seedName}}" />',
    "      </Step>",
    "    </Hidden>",
    '    <Step name="run">',
    '      <Run command="version" />',
    "    </Step>",
    "  </Scenario>",
    "</Guide>",
    "",
  ].join("\n");

const writeGuide = async (guideId: string, content: string): Promise<void> => {
  const guidePath = resolve(repoRoot, "docs/guides", `${guideId}.mdx`);
  await mkdir(dirname(guidePath), { recursive: true });
  await Bun.write(guidePath, content);
};

const removeGuide = async (guideId: string): Promise<void> => {
  await rm(resolve(repoRoot, "docs/guides", `${guideId}.cases.ts`), { force: true });
  await rm(resolve(repoRoot, "docs/guides", `${guideId}.mdx`), { force: true });
  await rm(resolve(repoRoot, "docs/guides", guideId), { force: true, recursive: true });
  await rm(resolve(generatedRoot, guideId), { force: true, recursive: true });
};

const runDocsScenario = async (
  args: ReadonlyArray<string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", "docs:scenario", ...args],
    cwd: repoRoot,
    env: {
      ...process.env,
      LANDO_GUIDE_E2E: "0",
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

describe.serial("docs:scenario author command", () => {
  test("reports missing, skipped and unadmitted cases without loading the module", async () => {
    const id = "docs-scenario-case";
    try {
      await writeGuide(id, guideContent(id));
      const source = `docs/guides/${id}.cases.ts`;
      await Bun.write(
        resolve(repoRoot, source),
        `throw new Error("Unexpected case import");
export const cases = [
  { id:"later", reason:"Wait for updates", tags:[], layer:"scenario", skip:{ reason:"Deferred check" }, run: () => {} },
  { id:"live", reason:"Check the version", tags:[], layer:"e2e", run: () => {} },
];`,
      );
      const unknown = await runDocsScenario([id, "--scenario", "typo", "--explain"]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain(`${id}:typo`);
      const plan = await runDocsScenario([id, "--scenario", "later", "--explain"]);
      expect(plan.exitCode).toBe(0);
      expect(plan.stdout).toContain(`Source: ${source}:3`);
      const skip = await runDocsScenario([id, "--scenario", "later"]);
      expect(skip.exitCode).toBe(1);
      expect(skip.stderr).toContain("Deferred check");
      const live = await runDocsScenario([id, "--scenario", "live"]);
      expect(live.exitCode).toBe(1);
      expect(live.stderr).toContain("LANDO_GUIDE_E2E=1");
      const ordinary = await runDocsScenario([id, "--scenario", "runs"]);
      expect(ordinary.exitCode, ordinary.stderr).toBe(0);
      expect(ordinary.stderr).toContain("1 pass");
    } finally {
      await removeGuide(id);
    }
  }, 60_000);
  test("runs one green guide and narrows by scenario", async () => {
    const guideId = "docs-scenario-green";
    try {
      await writeGuide(guideId, guideContent(guideId));
      const result = await runDocsScenario([guideId, "--scenario", "runs"]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("1 pass");
      expect(await Bun.file(resolve(generatedRoot, guideId, "runs.test.ts")).exists()).toBe(true);
    } finally {
      await removeGuide(guideId);
    }
  }, 15_000);

  test("returns non-zero when the selected scenario fails", async () => {
    const guideId = "docs-scenario-red";
    try {
      await writeGuide(guideId, guideContent(guideId, '<Run command="{{appName}}" expectExit={1} />'));
      const result = await runDocsScenario([guideId, "--scenario", "runs"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Expected: 1\nReceived: 0");
      expect(result.stderr).toContain("[docs-scenario-red:runs]");
      expect(result.stderr).toContain("at docs/guides/docs-scenario-red.mdx:10");
      expect(result.stderr).toContain(
        "Generated: test/scenarios/generated/guides/docs-scenario-red/runs.test.ts",
      );
    } finally {
      await removeGuide(guideId);
    }
  }, 15_000);

  test("prints an explain plan without running tests", async () => {
    const guideId = "docs-scenario-explain";
    try {
      await writeGuide(guideId, guideContent(guideId));
      const result = await runDocsScenario([guideId, "--explain"]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).not.toContain("error:");
      expect(result.stdout).toMatchInlineSnapshot(`
"Guide: docs-scenario-explain
Scenario: runs
Render: true
Source: docs/guides/docs-scenario-explain.mdx:7
Step: run (Variable, Run)
"
`);
    } finally {
      await removeGuide(guideId);
    }
  }, 15_000);

  test("prints stable debug details", async () => {
    const guideId = "docs-scenario-debug";
    try {
      await writeGuide(guideId, guideContent(guideId));
      const result = await runDocsScenario([guideId, "--debug", "--scenario=runs"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        [
          "Generated: test/scenarios/generated/guides/docs-scenario-debug/runs.test.ts",
          "Source map: docs/guides/docs-scenario-debug.mdx:7, docs/guides/docs-scenario-debug.mdx:8, docs/guides/docs-scenario-debug.mdx:10",
          "Variable: appName value=version display=Node/Postgres",
        ].join("\n"),
      );
    } finally {
      await removeGuide(guideId);
    }
  }, 15_000);

  test("prints hidden steps and their components in explain and debug output", async () => {
    const guideId = "docs-scenario-hidden";
    try {
      await writeGuide(guideId, hiddenGuideContent(guideId));
      await mkdir(resolve(repoRoot, "docs/guides", guideId, "fixtures/hidden-fixture"), { recursive: true });

      const explain = await runDocsScenario([guideId, "--explain"]);

      expect(explain.exitCode).toBe(0);
      expect(explain.stdout).toContain(
        ["Step: seed (Variable, UseFixture, Run)", "Step: run (Run)"].join("\n"),
      );

      const debug = await runDocsScenario([guideId, "--debug", "--scenario=runs"]);

      expect(debug.exitCode).toBe(0);
      expect(debug.stdout).toContain("Variable: seedName value=version display=Seed App");
      expect(debug.stdout).toContain("Fixture: hidden-fixture -> <testDir>/hidden-fixture");
    } finally {
      await removeGuide(guideId);
    }
  }, 15_000);

  test("rejects unknown and deferred flags with typed remediation", async () => {
    const result = await runDocsScenario(["node-postgres", "--variant=beta"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("code: NotImplementedError");
    expect(result.stderr).toContain("--variant is not implemented for docs:scenario");
    expect(result.stderr).toContain("not supported");
    expect(result.stderr).not.toContain("Alpha 2");
  }, 15_000);
});
