import { expect, test } from "bun:test";
import { blockingAliasRegistrationFinding } from "../../src/commands/alias-registration.ts";
import type { BuiltInCommandFacts, CommandAliasPolicy } from "../../src/commands/ownership.ts";

const builtIns: BuiltInCommandFacts = {
  ids: ["app:start", "meta:config", "meta:version"],
  aliases: [
    ["start", "app:start"],
    ["config", "meta:config"],
    ["version", "meta:version"],
  ],
  topics: [],
};
const broken: CommandAliasPolicy = { custom: { ship: "release:run" } };
const check = (layers: { app?: CommandAliasPolicy; global?: CommandAliasPolicy }, token?: string) =>
  blockingAliasRegistrationFinding({
    builtIns,
    app: layers.app,
    global: layers.global,
    tooling: [{ id: "app:greet", sourceKind: "tooling" }],
    pluginIds: [],
    ...(token === undefined ? {} : { token }),
  })?.kind;

test.each([
  ["an app binding refuses every route", { app: broken }, "config", "custom-target"],
  ["an app binding refuses a rebuild", { app: broken }, undefined, "custom-target"],
  ["a global binding refuses its own alias", { global: broken }, "ship", "custom-target"],
  ["a global binding leaves other commands usable", { global: broken }, "config", undefined],
  ["a global binding never fails a rebuild", { global: broken }, undefined, undefined],
  [
    "an app binding that replaces the broken global one is checked as the app's",
    { global: broken, app: { custom: { ship: "meta:version" } } },
    "ship",
    undefined,
  ],
  [
    "a global binding to an app task refuses its own alias",
    { global: { custom: { hi: "app:greet" } } },
    "hi",
    "custom-target",
  ],
  ["an app binding to its own task registers", { app: { custom: { hi: "app:greet" } } }, "hi", undefined],
  [
    "a global binding to an app task leaves other commands usable",
    { global: { custom: { hi: "app:greet" } } },
    "config",
    undefined,
  ],
  [
    "an app binding of a reserved name refuses every route",
    { app: { custom: { run: "app:greet" } } },
    "config",
    "custom-alias",
  ],
] as const)("%s", (_label, layers, token, expected) => {
  expect(check(layers, token)).toBe(expected);
});
