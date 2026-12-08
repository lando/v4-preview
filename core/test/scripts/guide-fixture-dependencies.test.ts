import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sharedFixtureRootsFor } from "../../../scripts/guides/fixture-dependencies.ts";
import { parseGuideScenarioAst } from "../../../scripts/guides/parser.ts";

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
