import { expect, test } from "bun:test";
import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { BUILT_IN_COMMAND_META, resolveTopLevelAliases } from "../../src/cli/built-in-command-meta.ts";
import { HELP_TOPICS, allHelpPage } from "../../src/cli/cold-help.ts";
import { buildCommandCatalog } from "../../src/cli/command-catalog.ts";
import {
  BUNDLED_COMMAND_DESCRIPTORS,
  BUNDLED_PLUGIN_MANIFESTS,
} from "../../src/cli/generated/bundled-command-descriptors.ts";
import { buildHelpCatalog } from "../../src/cli/help-catalog.ts";
import { pluginHelpRows } from "../../src/cli/help-dispatch.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";

const plugins = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
  id: descriptor.id,
  summary: descriptor.summary,
  descriptor,
  pluginName: descriptor.pluginName,
  source: "bundled" as const,
}));
const declaredCommands = [
  ...BUILT_IN_COMMAND_META.map((meta) => ({
    id: meta.id,
    hidden: meta.hidden === true,
    tokens: [meta.id, ...resolveTopLevelAliases(meta)],
  })),
  ...BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
    id: descriptor.id,
    hidden: descriptor.hidden === true,
    tokens: [descriptor.id, ...commandDescriptorAliases(descriptor)],
  })),
];
const catalog = buildCommandCatalog(plugins);

const buildCommandSurfaceCompletenessTable = async () => {
  const machine = buildHelpCatalog(undefined, undefined, {
    rows: plugins,
    metadata: { status: "available" },
  });
  const text = renderHelpPage(allHelpPage({ pluginRows: pluginHelpRows(plugins) }), { styled: false });
  const reference = await Bun.file(new URL("../../../docs/reference/commands.mdx", import.meta.url)).text();
  const referenceIds = [...reference.matchAll(/^## `lando ([^`]+)`$/gm)].map((match) => match[1]);
  return declaredCommands
    .filter((entry) => !entry.hidden)
    .map((entry) => ({
      ...entry,
      catalogEntry: catalog.resolve(entry.id),
      helpRows: machine.all.filter((row) => row.canonicalId === entry.id),
      textRows: text
        .split("\n")
        .filter(
          (line) =>
            line.startsWith("  ") && entry.tokens.some((token) => line.trimStart().startsWith(`${token} `)),
        ),
      referenceCount: referenceIds.filter((id) => id === entry.id).length,
    }));
};

test("every visible command has exactly one catalog, help --all and generated reference row", async () => {
  const table = await buildCommandSurfaceCompletenessTable();
  expect(table.length).toBeGreaterThan(0);
  for (const row of table) {
    expect(row.catalogEntry?.id, row.id).toBe(row.id);
    expect(row.helpRows, row.id).toHaveLength(1);
    expect(row.textRows, row.id).toHaveLength(1);
    expect(row.referenceCount, row.id).toBe(1);
  }
});

test("every declared invocation token routes to its canonical owner without silently dropped aliases", () => {
  for (const entry of declaredCommands) {
    for (const token of entry.tokens) expect(catalog.resolve(token)?.id, token).toBe(entry.id);
    expect(catalog.resolve(entry.id)?.tokens.toSorted(), entry.id).toEqual(
      [...new Set(entry.tokens)].toSorted(),
    );
  }
});

test("invocation claims have one owner, with only recipes, scratch, and templates sharing help-topic ownership", () => {
  expect(new Set(declaredCommands.map((entry) => entry.id)).size).toBe(declaredCommands.length);
  const claims = new Map<string, Set<string>>();
  for (const entry of declaredCommands) {
    for (const token of entry.tokens) {
      const owners = claims.get(token) ?? new Set<string>();
      owners.add(entry.id);
      claims.set(token, owners);
    }
  }
  expect([...claims.keys()].toSorted()).toEqual([...catalog.byToken.keys()].toSorted());
  for (const [token, owners] of claims) expect(owners.size, token).toBe(1);
  const sharedTopics = HELP_TOPICS.filter((topic) => claims.has(topic));
  expect(sharedTopics.toSorted()).toEqual(["recipes", "scratch", "templates"]);
  expect(catalog.resolve("recipes")?.id).toBe("meta:recipes:list");
  expect(catalog.resolve("scratch")?.id).toBe("apps:scratch:start");
  expect(catalog.resolve("templates")?.id).toBe("meta:templates:list");
});

test("every bundled descriptor matches its owning plugin manifest in both directions", () => {
  const manifestCommands = BUNDLED_PLUGIN_MANIFESTS.flatMap((manifest) =>
    (manifest.contributes?.commands ?? []).map((descriptor) => ({ pluginName: manifest.name, descriptor })),
  );
  expect(BUNDLED_COMMAND_DESCRIPTORS).toHaveLength(manifestCommands.length);
  expect(BUNDLED_COMMAND_DESCRIPTORS.map((entry) => [entry.pluginName, entry.id]).toSorted()).toEqual(
    manifestCommands.map((entry) => [entry.pluginName, entry.descriptor.id]).toSorted(),
  );
  // Flags, args, streamingMode, and destructive come from the command module, not the manifest.
  for (const {
    pluginName,
    source,
    flags: _flags,
    args: _args,
    streamingMode: _streamingMode,
    destructive: _destructive,
    ...descriptor
  } of BUNDLED_COMMAND_DESCRIPTORS) {
    expect(source).toBe("bundled");
    expect(
      manifestCommands.filter(
        (entry) => entry.pluginName === pluginName && entry.descriptor.id === descriptor.id,
      ),
    ).toEqual([{ pluginName, descriptor }]);
  }
});
