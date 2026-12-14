import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGuideScenarioAst,
  emitGuideScenarioTests,
  emitPublicTranscripts,
} from "../../../scripts/build-guide-scenarios.ts";
import { buildRecipeReadmes } from "../../../scripts/build-recipe-readmes.ts";
import { lintGuides } from "../../../scripts/lint-guides.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "guide-cases-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const page = (id: string) => `---
id: ${id}
provider: test
---

# Check the version

<Guide>
  <Scenario id="reader">
    <Step name="run">
      <Run command="version" />
    </Step>
  </Scenario>
</Guide>
`;
const item = (id: string) => `{
  id: "${id}", layer: "scenario", reason: "Compare two version results", tags: ["check"],
  timeout: 42_000, run: context => context.runCli("version")
}`;
const moduleText = (...ids: string[]) =>
  `throw new Error("Never evaluate while discovering tests");\nexport const cases = [\n${ids.map(item).join(",\n")}\n];\n`;

test("compiles companions in docs, recipes, and templates without executing the modules", async () => {
  await Bun.write(
    join(root, "docs/guides/area/example.mdx"),
    page("demo").replace("provider: test", "provider: test\naxes:\n  mode: [a, b]"),
  );
  await Bun.write(join(root, "docs/guides/area/example.cases.ts"), moduleText("compare"));
  await Bun.write(join(root, "recipes/recipe/README.mdx"), page("recipe"));
  await Bun.write(join(root, "recipes/recipe/README.cases.ts"), moduleText("compare"));
  await Bun.write(join(root, "templates/module/README.mdx"), page("module"));
  await Bun.write(join(root, "templates/module/README.cases.ts"), moduleText("compare"));
  const [scaffold] = await buildRecipeReadmes(root);
  const markdown = await Bun.file(join(root, scaffold ?? "")).text();
  expect(markdown).toContain("version");
  expect(markdown).not.toContain("Compare two version results");
  const asts = await buildGuideScenarioAst(root);
  const paths = await emitGuideScenarioTests(asts, root);
  expect(paths).toHaveLength(8);
  const generated = join(root, "test/scenarios/generated/guides/demo/compare.mode=a.test.ts");
  const first = await Bun.file(generated).text();
  expect(first).toContain("// @source: docs/guides/area/example.cases.ts:3\n// @source-end: 6");
  expect(first).toContain("// @render: false");
  expect(first).toContain("// @guide: demo");
  const template = await Bun.file(
    join(root, "test/scenarios/generated/guides/module/compare.test.ts"),
  ).text();
  expect(template).toContain("// @source: templates/module/README.cases.ts:3");
  expect(template).toContain("// @render: false");
  expect(asts[0]?.scenarios.find((scenario) => scenario.id === "compare")?.timeout).toBe(42_000);
  expect(first).toContain("}, 42000);");
  expect(first).toContain("}, 52500);");
  expect(first).toContain("The case ran out of time.");
  expect(first).not.toContain("cleanup steps ran");
  expect(await emitGuideScenarioTests(await buildGuideScenarioAst(root), root)).toEqual(paths);
  expect(await Bun.file(generated).text()).toBe(first);
  const transcripts = await emitPublicTranscripts(asts, root);
  expect(transcripts).toHaveLength(4);
  expect(transcripts.every((path) => path.includes("/reader"))).toBe(true);
});

test("lint names both duplicate declarations and missing owners in one pass", async () => {
  await Bun.write(join(root, "docs/guides/a.mdx"), page("a"));
  await Bun.write(join(root, "docs/guides/a.cases.ts"), moduleText("reader"));
  await Bun.write(join(root, "recipes/recipe/README.mdx"), page("recipe"));
  await Bun.write(join(root, "recipes/recipe/README.cases.ts"), moduleText("same", "same"));
  await Bun.write(join(root, "docs/guides/missing.cases.ts"), moduleText("lost"));
  await Bun.write(join(root, "recipes/missing/README.cases.ts"), moduleText("lost"));
  await Bun.write(join(root, "templates/missing/README.cases.ts"), moduleText("lost"));
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0);
  const { diagnostics } = await lintGuides(root);
  expect(diagnostics.filter((d) => d.code === "guide.case.orphan").map((d) => d.sourcePath)).toEqual([
    "docs/guides/missing.cases.ts",
    "recipes/missing/README.cases.ts",
    "templates/missing/README.cases.ts",
  ]);
  expect(diagnostics.filter((d) => d.code === "guide.scenario.duplicate-id")).toMatchObject([
    {
      sourcePath: "docs/guides/a.cases.ts",
      line: 3,
      message: expect.stringContaining("docs/guides/a.mdx:9"),
    },
    {
      sourcePath: "recipes/recipe/README.cases.ts",
      line: 7,
      message: expect.stringContaining("recipes/recipe/README.cases.ts:3"),
    },
  ]);
  await expect(buildGuideScenarioAst(root)).rejects.toThrow("No owning guide");
});
