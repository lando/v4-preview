import { expect, test } from "bun:test";

import { pluginCatalogChecks } from "../../src/cli/commands/doctor-plugin-catalog.ts";

test("warns on shadowed commands, fails on uncovered manifest errors, skips covered user ones", () => {
  const findings = pluginCatalogChecks(
    {
      commands: [],
      diagnostics: [
        {
          _tag: "PluginDescriptorMismatchError",
          message: "Command app:start from example is shadowed by bundled.",
          remediation: "Rename the duplicate command or disable the unwanted plugin.",
          winner: { pluginName: "bundled", source: "bundled", commandId: "app:start" },
          loser: { pluginName: "example", source: "user", commandId: "app:start" },
        },
        {
          _tag: "PluginManifestError",
          message: "Cannot read plugin broken: nope",
          remediation: "Repair the plugin manifest or reinstall the plugin.",
          loser: { pluginName: "broken", source: "user" },
        },
        {
          _tag: "PluginManifestError",
          message: "Cannot read plugin system-broken: nope",
          remediation: "Repair the plugin manifest or reinstall the plugin.",
          loser: { pluginName: "system-broken", source: "system" },
        },
      ],
    },
    (value) => value,
    { userManifestCovered: true },
  );
  expect(findings).toHaveLength(2);
  expect(findings[0]).toMatchObject({ name: "plugin-catalog", subject: "example", status: "warn" });
  expect(findings[0]?.context).toMatchObject({
    winner: "bundled",
    loser: "example",
    winnerCommandId: "app:start",
    loserCommandId: "app:start",
  });
  expect(findings[0]?.solutions[0]?.description).toContain("Rename the duplicate command");
  expect(findings[1]).toMatchObject({ subject: "system-broken", status: "fail", severity: "error" });
});

test("includes dropped-alias conflicts from the command catalog", () => {
  const descriptor = { id: "fx:inspect", summary: "Inspect fixture.", aliases: ["start"] };
  const findings = pluginCatalogChecks(
    {
      diagnostics: [],
      commands: [
        {
          id: descriptor.id,
          pluginName: "@example/fixture",
          source: "app",
          descriptor,
          load: async () => {
            throw new Error("not loaded");
          },
        } as never,
      ],
    },
    (value) => value,
  );
  expect(findings).toContainEqual(
    expect.objectContaining({
      name: "plugin-catalog",
      subject: "@example/fixture",
      status: "warn",
      context: expect.objectContaining({ tag: "CommandAliasConflictError" }),
    }),
  );
});
