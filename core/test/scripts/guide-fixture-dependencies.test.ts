import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { firstGuideFixture, guideFixtureRoots } from "@lando/core/docs/guide-compiler";
import { selectAffectedGuides } from "../../../scripts/guides/affected-guides.ts";
import { sharedFixtureRootsFor } from "../../../scripts/guides/fixture-dependencies.ts";
import { buildFixtureInventory, lintFixtures } from "../../../scripts/guides/fixture-lint.ts";
import { parseGuideScenarioAst } from "../../../scripts/guides/parser.ts";

test("static fixture roots preserve local/shared order and an absent guide id", () => {
  expect(guideFixtureRoots("demo", "guides")).toEqual([
    { dir: "guides/demo/fixtures", scope: "local" },
    { dir: "guides/fixtures", scope: "shared" },
  ]);
  expect(guideFixtureRoots(undefined, "guides")).toEqual([{ dir: "guides/fixtures", scope: "shared" }]);
});

test("the first exact fixture name shadows later entries regardless of usability", () => {
  const local = { name: "sample", kind: "other" };
  const shared = { name: "sample", kind: "directory" };
  expect(firstGuideFixture("sample", [{ name: "sample-neighbor", kind: "directory" }, local, shared])).toBe(
    local,
  );
  expect(firstGuideFixture("absent", [local, shared])).toBeUndefined();
  let visited = 0;
  function* sources() {
    visited++;
    yield local;
    visited++;
    yield shared;
  }
  expect(firstGuideFixture("sample", sources())).toBe(local);
  expect(visited).toBe(1);
});

test("collects static fixture declarations from steps, hidden blocks, skips, and every tab", async () => {
  const ast = parseGuideScenarioAst(
    "docs/guides/demo.mdx",
    `---
id: demo
provider: test
axes:
  mode: [one, two]
---
<Guide>
  <Scenario id="ordinary">
    <Step name="plain"><UseFixture name="plain" /><UseFixture name="plain" /><Run command="version" /></Step>
    <Hidden reason="static fixture coverage"><Step name="hidden"><UseFixture name="hidden" /></Step></Hidden>
    <Skip reason="not available yet"><Step name="skipped"><UseFixture name="skipped" /></Step></Skip>
  </Scenario>
  <Scenario id="tabs">
    <Tabs axis="mode">
      <Tab name="one"><Step name="first"><UseFixture name="first-tab" /><Run command="version" /></Step></Tab>
      <Tab name="two"><Step name="second"><UseFixture name="second-tab" /><Run command="version" /></Step></Tab>
    </Tabs>
  </Scenario>
</Guide>
`,
  );
  const root = await mkdtemp(join(tmpdir(), "guide-fixture-dependencies-"));
  try {
    expect(await sharedFixtureRootsFor(root, ast)).toEqual([
      "docs/guides/fixtures/first-tab/",
      "docs/guides/fixtures/hidden/",
      "docs/guides/fixtures/plain/",
      "docs/guides/fixtures/second-tab/",
      "docs/guides/fixtures/skipped/",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing declared fixture remains a dependency while lint keeps its missing diagnostic", async () => {
  const ast = parseGuideScenarioAst(
    "docs/guides/demo.mdx",
    `---
id: demo
provider: test
---
<Guide><Scenario id="uses"><Step name="fixture"><UseFixture name="sample" /><Run command="version" /></Step></Scenario></Guide>`,
  );
  const root = await mkdtemp(join(tmpdir(), "guide-fixture-missing-"));
  try {
    expect(await sharedFixtureRootsFor(root, ast)).toEqual(["docs/guides/fixtures/sample/"]);
    const fixtures = await buildFixtureInventory(root, "demo");
    expect(
      lintFixtures(ast.sourcePath, ast.root, { frontmatter: { id: "demo" }, fixtures }).diagnostics.map(
        (diagnostic) => diagnostic.code,
      ),
    ).toEqual(["guide.fixture.missing"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the real shared recipe fixture selects all four existing consumer guides", async () => {
  const result = await selectAffectedGuides({
    root: resolve(import.meta.dir, "../../.."),
    changed: ["docs/guides/fixtures/tool-runner-recipes/.lando.stop"],
    host: { platform: "linux", arch: "x64" },
  });
  expect(result.diagnostics).toEqual([]);
  expect(result.guides.map((guide) => guide.guideId)).toEqual(
    expect.arrayContaining([
      "programmatic-recipe",
      "remote-sources",
      "disposable-tool-runner",
      "scratch-from-recipe",
    ]),
  );
});
