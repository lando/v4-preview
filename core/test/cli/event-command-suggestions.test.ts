import { expect, test } from "bun:test";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { Context, Effect } from "effect";
import { resolveEventCommandTarget } from "../../src/cli/event-command-target.ts";

test.each([
  {
    command: "db:improt",
    candidates: ["db:amprxx", "db:amprat", "db:imprat", "db:import", "db:import"],
    expected: ["db:import", "db:imprat", "db:amprat"],
  },
  {
    command: "app:lsit",
    candidates: ["app:last", "app:list"],
    expected: ["app:list"],
  },
  { command: "db:improt", candidates: ["db:amprxx"], expected: [] },
  { command: "app:l", candidates: ["app:ls"], expected: [] },
  { command: "app:lis\u0000", candidates: ["app:list"], expected: [] },
])("ranks canonical suggestions for $command independently of catalog order", async (row) => {
  for (const ids of [row.candidates, [...row.candidates].reverse()]) {
    const context = Context.add(Context.empty(), PluginContributionGraph, {
      plugins: [],
      globalPlugins: [],
      certificateAuthorities: [],
      commands: ids.map((id) => ({
        id,
        descriptor: { id, summary: "Fixture command" },
        pluginName: "example-plugin",
        source: "system" as const,
        load: () => Promise.reject(new Error("Suggestions must not load commands")),
      })),
      hostContext: Context.empty(),
    });
    const failure = await Effect.runPromise(Effect.flip(resolveEventCommandTarget(row.command, context, [])));
    expect(failure._tag).toBe("ToolingCommandLookupError");
    if (failure._tag !== "ToolingCommandLookupError") throw failure;
    expect(failure.commandId).toBe(row.expected[0]);
    expect([...(failure.remediation?.match(/[a-z]+:[a-z-]+/gu) ?? [])]).toEqual([...row.expected]);
  }
});
