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
    tooling: [],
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
] as const)("%s", (_label, layers, token, expected) => {
  expect(check(layers, token)).toBe(expected);
});
