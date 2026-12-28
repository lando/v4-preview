import { expect, test } from "bun:test";
import { mergeLandofiles } from "@lando/sdk/landofile";
import {
  type CommandAliasPolicy,
  commandAliasPolicyFromConfig,
  mergeCommandAliasPolicies,
} from "../../src/commands/alias-policy.ts";

const global: CommandAliasPolicy = {
  enabled: false,
  excludes: ["poweroff", "list"],
  custom: { up: "app:start", ver: "meta:version" },
};

// The global policy is the lowest layer under the Landofile, so layering it must match what the
// Landofile overlay merge produces when the same two values are two Landofile layers.
test.each<[string, CommandAliasPolicy | undefined, CommandAliasPolicy | undefined]>([
  ["no app policy", global, undefined],
  ["no global policy", undefined, { excludes: ["version"] }],
  ["app policy with every field absent", global, {}],
  ["app enables aliases again", global, { enabled: true }],
  ["app excludes: [] clears the inherited exclusions", global, { excludes: [] }],
  ["app excludes replaces the inherited list", global, { excludes: ["version"] }],
  ["app custom merges per alias", global, { custom: { up: "app:deploy", hi: "app:greet" } }],
  ["app custom alone keeps global enabled and excludes", { excludes: ["list"] }, { custom: { hi: "app:x" } }],
])("merges like the Landofile overlay when %s", (_label, lower, upper) => {
  const overlay = mergeLandofiles([
    lower === undefined ? {} : { commandAliases: lower },
    upper === undefined ? {} : { commandAliases: upper },
  ]).commandAliases;

  const { globalCustom: _origin, ...merged } = mergeCommandAliasPolicies(lower, upper) ?? {};
  expect(merged).toEqual(overlay ?? {});
});

test.each<[string, CommandAliasPolicy | undefined, ReadonlyArray<string> | undefined]>([
  ["no app policy", undefined, ["up", "ver"]],
  ["an app binding replaces one", { custom: { up: "app:deploy", hi: "app:greet" } }, ["ver"]],
  ["the app replaces every one", { custom: { up: "app:deploy", ver: "app:greet" } }, undefined],
])("names the custom aliases the global layer supplies when %s", (_label, app, expected) => {
  expect(mergeCommandAliasPolicies(global, app)?.globalCustom).toEqual(expected);
});

test("reads only well-formed fields from an undecoded global config value", () => {
  expect(
    commandAliasPolicyFromConfig({ enabled: "no", excludes: ["list", 3], custom: { up: "app:start" } }),
  ).toEqual({ custom: { up: "app:start" } });
  expect(commandAliasPolicyFromConfig({ custom: { up: 1 }, excludes: ["list"] })).toEqual({
    excludes: ["list"],
  });
  expect(commandAliasPolicyFromConfig("list")).toBeUndefined();
});
