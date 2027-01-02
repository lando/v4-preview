import { expect, test } from "bun:test";
import { CommandContribution, PluginManifest, getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

test.each([
  "db:x",
  { id: "db:x", summary: "  " },
  { id: "db:x", summary: "Inspect database.", aliases: ["Bad Alias"] },
  { id: "db:x", summary: "x".repeat(513) },
  { id: "bad", summary: "Invalid canonical id." },
])("rejects invalid manifest command %j", (command) => {
  const input = { name: "@example/commands", version: "1.0.0", api: 4, contributes: { commands: [command] } };
  const decoded = Schema.decodeUnknownResult(PluginManifest)(input);
  expect(Result.isFailure(decoded)).toBe(true);
});

test("decodes declarative command metadata without an implementation", () => {
  const descriptor = {
    id: "db:x",
    summary: "Inspect database.",
    aliases: ["db:i"],
    topLevelAlias: "inspect",
    mcpAllowed: true,
  };
  expect(Schema.decodeUnknownSync(CommandContribution)(descriptor)).toEqual(descriptor);
});

test.each([
  "plugin:owned",
  "meta:plugin:owned",
  "meta:global:owned",
  "scratch:owned",
  "apps:scratch:owned",
  "global:owned",
  "workspace:foo",
  "apps:workspace:create",
])("rejects reserved canonical namespace %s", (id) => {
  const input = {
    name: "@example/commands",
    version: "1.0.0",
    api: 4,
    contributes: { commands: [{ id, summary: "Inspect a resource." }] },
  };
  expect(() => Schema.decodeUnknownSync(PluginManifest)(input)).toThrow(
    /Choose a plugin-owned namespace; .*workspace.*apps:workspace.*reserved for Lando/,
  );
});

test("publishes command descriptors as a standalone JSON schema", () => {
  // Given the public schema registry, when an author requests the descriptor contract.
  const schema = getJsonSchemaWithDeprecations(CommandContribution);
  // Then its required identity and summary are available without the enclosing manifest.
  expect(schema).toMatchObject({ type: "object", required: ["id", "summary"] });
  expect(schema).toHaveProperty("properties.id");
  expect(schema).toHaveProperty("properties.mcpAllowed");
});
