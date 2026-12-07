import { expect, test } from "bun:test";
import { Context, Effect, Schema } from "effect";
import { buildCommandCatalog, commandView } from "../../src/cli/command-catalog.ts";
import { COMMAND_TOPICS } from "../../src/cli/command-topics.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors.ts";
import { buildHelpCatalog } from "../../src/cli/help-catalog.ts";
import { createPluginCommandCatalog } from "../../src/cli/plugin-command-catalog.ts";
import { HELP_TOPICS } from "../../src/cli/root-help-topics.ts";

const rows = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
  id: descriptor.id,
  summary: descriptor.summary,
  descriptor,
  pluginName: descriptor.pluginName,
  source: "bundled" as const,
}));

test("plugin aliases yield to built-ins, core topics, canonical ids and tooling", () => {
  const descriptor = {
    id: "fx:inspect",
    summary: "Inspect fixture.",
    topLevelAlias: "inspect",
    aliases: ["start", "recipes", "db:export", "fx:i"],
  };
  const catalog = buildCommandCatalog(
    [
      ...rows,
      {
        id: descriptor.id,
        summary: descriptor.summary,
        descriptor,
        pluginName: "@example/fixture",
        source: "app",
      },
    ],
    commandView(
      {
        entries: [
          {
            id: "app:inspect",
            summary: "Tooling inspect.",
            _tag: "Ready",
            sourceKind: "tooling",
            visibility: "public",
            input: emptyToolingInput(),
          },
        ],
      },
      undefined,
    ),
  );
  expect(catalog.resolve("start")?.id).toBe("app:start");
  expect(catalog.resolve("inspect")?.id).toBe("app:inspect");
  expect(catalog.resolve("fx:i")?.id).toBe("fx:inspect");
  expect(catalog.resolve("db:export")?.plugin?.pluginName).toBe("@lando/sql");
  expect(catalog.diagnostics).toHaveLength(4);
  expect(
    catalog.diagnostics.every(
      (diagnostic) => diagnostic.winner !== undefined && diagnostic.loser?.pluginName === "@example/fixture",
    ),
  ).toBe(true);
});

test("a colon tooling task owns its bare spelling but a nested script leaves it to a plugin alias", () => {
  // Given a colon task, a nested script, and plugin aliases spelled like both
  const descriptor = { id: "fx:inspect", summary: "Inspect fixture.", aliases: ["db:wait", "xdebug:worker"] };
  const tooling = (id: string, sourceKind: "tooling" | "bun-script") => ({
    id,
    summary: id,
    _tag: "Ready" as const,
    sourceKind,
    visibility: "public" as const,
    input: emptyToolingInput(),
  });
  // When the catalog indexes them
  const catalog = buildCommandCatalog(
    [
      {
        id: descriptor.id,
        summary: descriptor.summary,
        descriptor,
        pluginName: "@example/fx",
        source: "app",
      },
    ],
    commandView(
      { entries: [tooling("app:xdebug:worker", "tooling"), tooling("app:db:wait", "bun-script")] },
      undefined,
    ),
  );
  // Then the task keeps its bare spelling and the plugin keeps the script's
  expect(catalog.resolve("xdebug:worker")?.id).toBe("app:xdebug:worker");
  expect(catalog.resolve("db:wait")?.id).toBe("fx:inspect");
  expect(catalog.resolve("app:db:wait")?.id).toBe("app:db:wait");
});

test("a plugin that loses a task's id marks only the plugin, never the reachable task, as shadowed", () => {
  // Given a plugin command whose canonical id equals a task's app:<name> id
  const descriptor = { id: "app:inspect", summary: "Plugin inspect." };
  const catalog = buildCommandCatalog(
    [
      {
        id: descriptor.id,
        summary: descriptor.summary,
        descriptor,
        pluginName: "@example/fx",
        source: "app",
      },
    ],
    commandView(
      {
        entries: [
          {
            id: "app:inspect",
            summary: "Tooling inspect.",
            _tag: "Ready",
            sourceKind: "tooling",
            visibility: "public",
            input: emptyToolingInput(),
          },
        ],
      },
      undefined,
    ),
  );
  // Then the task owns its id and is not listed as shadowed
  expect(catalog.resolve("app:inspect")?.source).toBe("tooling");
  expect(catalog.shadowed).toEqual([]);
});

test.each([...new Set([...Object.keys(COMMAND_TOPICS), ...HELP_TOPICS])])(
  "plugin aliases cannot claim the registered topic %s",
  (token) => {
    // Given a plugin whose top-level alias is a registered command or help topic
    const descriptor = { id: "fx:inspect", summary: "Inspect fixture.", topLevelAlias: token };
    // When the catalog indexes it
    const catalog = buildCommandCatalog([
      {
        id: descriptor.id,
        descriptor,
        summary: descriptor.summary,
        pluginName: "@example/topic",
        source: "app",
      },
    ]);
    // Then the topic keeps the token and the dropped alias is reported
    expect(catalog.resolve(token)?.source).not.toBe("plugin");
    expect(catalog.diagnostics).toContainEqual(
      expect.objectContaining({ _tag: "CommandAliasConflictError" }),
    );
  },
);

test("dispatch, machine help and diagnostics keep the discovery-first alias owner", async () => {
  // Given z:run discovered before a:run, both claiming the inspect alias
  const commands = ["z:run", "a:run"].map((id) => ({
    id,
    pluginName: `@example/${id[0]}`,
    source: "explicit" as const,
    descriptor: { id, summary: "Run fixture.", topLevelAlias: "inspect" },
    load: async () => ({
      id,
      namespace: id[0] ?? "fixture",
      bootstrap: "plugins" as const,
      resultSchema: Schema.String,
      run: () => Effect.succeed(id),
    }),
  }));
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.succeed({
        plugins: [],
        globalPlugins: [],
        commands,
        certificateAuthorities: [],
        hostContext: Context.empty(),
      }),
  });
  // When the alias is listed, dispatched and projected into machine help
  const listing = await catalog.list();
  const dispatched = await catalog.resolve("inspect");
  // Then every surface names the discovery-first owner
  expect(dispatched).toMatchObject({ id: "z:run", spec: { id: "z:run" } });
  const help = buildHelpCatalog(undefined, undefined, listing);
  expect(help.all.find((row) => row.typeable === "inspect")?.canonicalId).toBe("z:run");
  expect(listing.metadata).toMatchObject({
    diagnostics: [
      expect.objectContaining({
        winner: { source: "explicit", pluginName: "@example/z", commandId: "z:run" },
        loser: { source: "explicit", pluginName: "@example/a", commandId: "a:run" },
      }),
    ],
  });
});

test("manifest summary enriches omitted module summary and mismatch stays command-local", async () => {
  const commands = ["fx:healthy", "fx:mismatch"].map((id) => ({
    id,
    pluginName: "@example/summary",
    source: "explicit" as const,
    descriptor: { id, summary: "Manifest summary." },
    load: async () => ({
      id,
      namespace: "fx",
      bootstrap: "plugins" as const,
      resultSchema: Schema.Void,
      run: () => Effect.void,
      ...(id === "fx:mismatch" ? { summary: "Different module summary." } : {}),
    }),
  }));
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.succeed({
        plugins: [],
        globalPlugins: [],
        commands,
        certificateAuthorities: [],
        hostContext: Context.empty(),
      }),
  });
  expect((await catalog.list()).rows.map((row) => row.summary)).toEqual([
    "Manifest summary.",
    "Manifest summary.",
  ]);
  expect(await catalog.resolve("fx:healthy")).toMatchObject({ spec: { summary: "Manifest summary." } });
  expect(await catalog.resolve("fx:mismatch")).toMatchObject({
    loadError: { _tag: "PluginDescriptorMismatchError" },
  });
  expect((await catalog.list()).rows).toHaveLength(2);
});

import { emptyToolingInput } from "../_support/tooling-input.ts";
