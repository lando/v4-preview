// Run with Bun from a bootstrapped, disposable checkout of the reference.
const source = (file: string) => import(`${process.cwd()}/${file}.ts`);
const { buildCommandCatalog, commandView } = await source("core/src/cli/command-catalog");
const { BUNDLED_COMMAND_DESCRIPTORS } = await source("core/src/cli/generated/bundled-command-descriptors");
const { collectTestInventory } = await source("scripts/test-ownership");
const { TEST_SELECTIONS } = await source("scripts/test-selections");
const { buildGuideScenarioAst, variantsOf, renderScenarioTest, resolveGuideHost } = await source(
  "scripts/build-guide-scenarios",
);
const { CI_PLATFORMS } = await source("scripts/ci-platforms");
const { compiledBinarySourceDigest } = await source("scripts/compiled-binary-source-receipt");

const plugins = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor: { id: string }) => ({
  ...descriptor,
  descriptor,
  inputs: async () => descriptor,
}));
const commands = [];
for (const { id, tokens, hidden } of buildCommandCatalog(plugins, commandView(null, undefined)).entries) {
  commands.push({ id, tokens, hidden });
}
const scenarios = [];
let lifecycleTest: string | undefined;
const guides = await buildGuideScenarioAst();
for (const guide of guides) {
  for (const scenario of guide.scenarios) {
    for (const variant of variantsOf(guide)) {
      if (guide.frontmatter.id === "app-lifecycle" && scenario.id === "real-provider-loop") {
        lifecycleTest = renderScenarioTest(guide, scenario, variant, resolveGuideHost({}));
      }
      scenarios.push([guide.frontmatter.id, scenario.id, variant]);
    }
  }
}
console.log(
  JSON.stringify({
    sourceDigest: await compiledBinarySourceDigest(process.cwd()),
    commands,
    guides: guides.length,
    scenarios,
    lifecycleTest,
    tests: await collectTestInventory(),
    selections: TEST_SELECTIONS.map(({ id }: { id: string }) => id),
    platforms: CI_PLATFORMS.map(({ id }: { id: string }) => id),
  }),
);
