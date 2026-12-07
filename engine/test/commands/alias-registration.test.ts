import { expect, test } from "bun:test";
import type { CommandAliasPolicy } from "../../src/commands/alias-policy.ts";
import { aliasRegistrationFindings } from "../../src/commands/alias-registration.ts";
import { aliasRegistrationError } from "../../src/commands/alias-registration-error.ts";
import type { BuiltInCommandFacts } from "../../src/commands/ownership.ts";

const builtIns: BuiltInCommandFacts = {
  ids: ["app:start", "meta:config", "meta:version"],
  aliases: [
    ["start", "app:start"],
    ["config", "meta:config"],
    ["version", "meta:version"],
  ],
  topics: [],
};
const firstFinding = (policy: CommandAliasPolicy) =>
  aliasRegistrationFindings({
    builtIns,
    policy,
    tooling: [{ id: "app:greet", sourceKind: "tooling" }],
    pluginIds: [],
  })[0];

test.each([
  ["a binding to no command refuses", { custom: { ship: "release:run" } }, "custom-target"],
  ["a binding to the app's own task registers", { custom: { hi: "app:greet" } }, undefined],
  ["a binding of a reserved name refuses", { custom: { run: "app:greet" } }, "custom-alias"],
  [
    "a binding of a fixed alias refuses, even with aliases off",
    { enabled: false, custom: { start: "app:greet" } },
    "custom-alias",
  ],
] as const)("%s", (_label, policy, expected) => {
  expect(firstFinding(policy)?.kind).toBe(expected);
});

test("the refusal of a fixed-alias binding says the alias always runs its built-in", () => {
  // Given an app binding that tries to send lando start elsewhere
  const finding = firstFinding({ custom: { start: "app:greet" } });
  // When
  const error = finding === undefined ? undefined : aliasRegistrationError(finding);
  // Then
  expect(error).toMatchObject({
    _tag: "CommandAliasConflictError",
    alias: "start",
    reservedFor: "app:start",
    message: "lando start always runs app:start, so commandAliases.custom can't remap it.",
  });
});
