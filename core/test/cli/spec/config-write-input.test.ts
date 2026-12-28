import { expect, test } from "bun:test";
import {
  commandMetaForId,
  flagDefinitionsForCommand,
  parseBuiltInCommandInput,
} from "../../../src/cli/command-input";
import { appConfigOptionsFromInput, appConfigSpec } from "../../../src/cli/command-specs/app-config";
import { metaConfigSpec } from "../../../src/cli/command-specs/meta-basic";
import { metaGlobalConfigSpec } from "../../../src/cli/command-specs/meta-global";
import { configWriteOptionsFromInput } from "../../../src/cli/command-specs/shared";
import { specOwnerPolicy, splitCommandTokens } from "../../../src/cli/invocation-parse";

const parseConfig = (command: string, argv: readonly string[]) => {
  const meta = commandMetaForId(command);
  if (meta === undefined) throw new Error(`Missing command metadata for ${command}`);
  const policy = specOwnerPolicy(meta, flagDefinitionsForCommand(meta));
  return parseBuiltInCommandInput({
    meta,
    tokens: splitCommandTokens(argv, policy).command,
    rendererMode: "plain",
    resultFormat: "json",
    commandTail: false,
  });
};

test("app:config refuses a misspelled --local instead of preparing a canonical write", () => {
  const parsed = parseConfig("app:config", ["set", "name", "foo", "--locla", "--dry-run"]);

  expect(parsed).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "UnknownCliFlagError", flag: "--locla" },
  });
});

for (const spec of [appConfigSpec, metaConfigSpec, metaGlobalConfigSpec]) {
  test(`${spec.id} refuses an extra write argument`, () => {
    const parsed = parseConfig(spec.id, ["set", "x-options", "a", "b", "--dry-run"]);

    expect(parsed).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "InvalidCliInvocationError", commandId: spec.id },
    });
  });

  test(`${spec.id} refuses a repeated --path even when both selectors match`, () => {
    expect(parseConfig(spec.id, ["unset", "--path=name", "--path", "name"])).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "MalformedCliFlagValueError", flag: "path", issue: "repeated" },
    });
  });

  test.each([
    ["type", ["unset", "name", "--type", "string"]],
    ["editor", ["set", "name", "shop", "--editor=vim"]],
    ["dry-run", ["--dry-run"]],
    ["dry-run", ["get", "name", "--dry-run"]],
    ["type", ["describe", "--type=yaml"]],
    ["path", ["edit", "--path=name"]],
    ["path", ["validate", "--path=name"]],
    ["path", ["get", "name", "--path=name"]],
    ["path", ["unset", "--path", "other", "name"]],
    ["path", ["describe", "name", "--path=name"]],
    ["path", ["set", "name", "shop", "--path=name"]],
    ["path", ["set", "--path=name", "shop"]],
  ] as const)(`${spec.id} refuses conflicting --%s in %j`, (field, argv) => {
    const parsed = parseConfig(spec.id, argv);
    if (parsed._tag === "Failure") throw parsed.failure;

    expect(spec.validateInput?.(parsed.success.input)).toMatchObject({
      _tag: "CommandInputValidationError",
      target: spec.id,
      kind: "flag",
      field,
      reason: "conflict",
    });
  });

  test.each(["edit", "validate"])(`${spec.id} %s refuses a stray key`, (verb) => {
    const parsed = parseConfig(spec.id, [verb, ""]);
    if (parsed._tag === "Failure") throw parsed.failure;
    expect(spec.validateInput?.(parsed.success.input)).toMatchObject({
      kind: "arg",
      field: "key",
      reason: "unexpected",
    });
  });

  for (const argv of [
    ["--path=name"],
    ["get", "--path", "name"],
    ["describe"],
    ["describe", "name"],
    ["set", "name", "--type=string", "--dry-run", "--", "--local"],
    ["unset", "--dry-run", "--path=name"],
    ["edit", "--editor=vim", "--dry-run"],
    ["validate", "--format=json"],
  ]) {
    test(`${spec.id} accepts ${argv.join(" ")}`, () => {
      const parsed = parseConfig(spec.id, argv);
      if (parsed._tag === "Failure") throw parsed.failure;
      expect(spec.validateInput?.(parsed.success.input)).toBeUndefined();
    });
  }
}

for (const command of ["app:config", "meta:global:config"]) {
  test.each([
    ["set", ["name", "shop", "--source=raw"]],
    ["unset", ["name", "--type=string"]],
    ["validate", ["--dry-run"]],
    ["validate", ["--local"]],
    ["edit", ["--local"]],
    ["describe", ["--editor=vim"]],
  ] as const)(`${command}:%s refuses another verb's flag`, (verb, argv) => {
    expect(parseConfig(`${command}:${verb}`, argv)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "UnknownCliFlagError" },
    });
  });

  test.each([
    ["set", ["name", "--type=string", "--dry-run", "--", "-1"]],
    ["unset", ["name", "--dry-run"]],
    ["edit", ["--editor", "vim", "--dry-run"]],
    ["validate", []],
    ["describe", ["name"]],
  ] as const)(`${command}:%s accepts its own inputs only`, (verb, argv) => {
    const id = `${command}:${verb}`;
    expect(parseConfig(id, argv)._tag).toBe("Success");
    expect(parseConfig(id, [...argv, "extra"])).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "InvalidCliInvocationError" },
    });
  });
}

test.each([
  ["set", ["name", "shop"]],
  ["unset", ["name"]],
] as const)("only app:config:%s can target the local layer", (verb, argv) => {
  const args = [...argv, "--local", "--dry-run"];
  const parsed = parseConfig(`app:config:${verb}`, args);
  if (parsed._tag === "Failure") throw parsed.failure;
  expect(appConfigOptionsFromInput(parsed.success.input, verb)).toMatchObject({
    subcommand: verb,
    key: "name",
    local: true,
    dryRun: true,
  });
  expect(parseConfig(`meta:global:config:${verb}`, args)).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "UnknownCliFlagError", flag: "--local" },
  });
});

test.each([
  [appConfigSpec, ["view", "name"], "key"],
  [metaGlobalConfigSpec, ["view", "name"], "key"],
  [appConfigSpec, ["set", "name", "shop", "--source=raw", "--local"], "source"],
  [appConfigSpec, ["unset", "name", "--type=string", "--local"], "type"],
  [appConfigSpec, ["get", "name", "--summary"], "summary"],
  [appConfigSpec, ["--path=name", "--summary"], "summary"],
  [metaConfigSpec, ["view", "name", "--path=name"], "path"],
  [metaConfigSpec, ["unset", "router.httpPort", "--source=raw"], "source"],
  [metaConfigSpec, ["telemetry", "off", "--type=boolean"], "type"],
  [metaConfigSpec, ["telemetry", "status", "--dry-run"], "dry-run"],
  [metaConfigSpec, ["telemetry", "--dry-run"], "dry-run"],
  [metaConfigSpec, ["translate", "foo"], "key"],
] as const)("$id refuses ignored input in %j", (spec, argv, field) => {
  const parsed = parseConfig(spec.id, argv);
  if (parsed._tag === "Failure") throw parsed.failure;
  expect(spec.validateInput?.(parsed.success.input)).toMatchObject({
    _tag: "CommandInputValidationError",
    target: spec.id,
    field,
  });
});

test.each([
  [appConfigSpec, ["unset", "name", "local", "--dry-run"]],
  [appConfigSpec, ["unset", "name", "--local", "wrong"]],
  [metaConfigSpec, ["unset", "router.httpPort", "wrong"]],
  [metaGlobalConfigSpec, ["unset", "name", "wrong"]],
  [metaConfigSpec, ["telemetry", "off", "wrong"]],
  [metaGlobalConfigSpec, ["get", "name", ""]],
] as const)("$id rejects an unwanted value after the verb and key", (spec, argv) => {
  const parsed = parseConfig(spec.id, argv);
  if (parsed._tag === "Failure") throw parsed.failure;

  expect(spec.validateInput?.(parsed.success.input)).toMatchObject({
    _tag: "CommandInputValidationError",
    target: spec.id,
    kind: "arg",
    field: "value",
    reason: "unexpected",
  });
});

test.each([
  [appConfigSpec, ["unset", "--path", "name", "--local"]],
  [appConfigSpec, ["--source=merged", "--summary"]],
  [appConfigSpec, ["get", "name", "--source=raw"]],
  [metaConfigSpec, ["telemetry"]],
  [metaConfigSpec, ["telemetry", "status"]],
  [metaConfigSpec, ["telemetry", "off"]],
  [metaConfigSpec, ["telemetry", "off", "--dry-run"]],
  [metaConfigSpec, ["translate"]],
  [metaConfigSpec, ["describe", "--path=router"]],
  [metaConfigSpec, ["get", "--path=router.httpPort", "--source=raw"]],
  [metaConfigSpec, ["view", "router.httpPort"]],
  [metaGlobalConfigSpec, ["get", "name"]],
] as const)("$id accepts the supported selector or action", (spec, argv) => {
  const parsed = parseConfig(spec.id, argv);
  if (parsed._tag === "Failure") throw parsed.failure;

  expect(spec.validateInput?.(parsed.success.input)).toBeUndefined();
});

test.each(["", "describe"])("app:config rejects --local before invoking %j", (subcommand) => {
  const parsed = parseConfig("app:config", ["--local", ...(subcommand === "" ? [] : [subcommand])]);
  if (parsed._tag === "Failure") throw parsed.failure;

  expect(appConfigSpec.validateInput?.(parsed.success.input)).toMatchObject({
    _tag: "CommandInputValidationError",
    target: "app:config",
    kind: "flag",
    field: "local",
    reason: "conflict",
  });
});

test("app:config rejects --local=false before choosing a layer", () => {
  const parsed = parseConfig("app:config", ["set", "name", "foo", "--local=false"]);

  expect(parsed).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "MalformedCliFlagValueError", flag: "local", issue: "unexpected" },
  });
});

test.each([
  ["lando", ["lando", "--local", "--dry-run"], true],
  ["", ["", "--dry-run"], undefined],
  ["--local", ["--dry-run", "--", "--local"], undefined],
  ["-1", ["--dry-run", "--", "-1"], undefined],
] as const)("app:config set binds %s as a named value and keeps flags separate", (value, tail, local) => {
  const parsed = parseConfig("app:config", ["set", "x-options", ...tail]);
  if (parsed._tag === "Failure") throw parsed.failure;

  expect(appConfigSpec.validateInput?.(parsed.success.input)).toBeUndefined();
  expect(appConfigOptionsFromInput(parsed.success.input)).toEqual({
    subcommand: "set",
    key: "x-options",
    value,
    dryRun: true,
    format: "json",
    ...(local === undefined ? {} : { local }),
  });
});

test("leaves type omitted so the schema can select an interpretation", () => {
  // Given
  const input = { args: { key: "router.httpPort", value: "8080" }, flags: {} };
  // When
  const result = configWriteOptionsFromInput(input, { formats: ["json", "table"] });
  // Then
  expect(result).toEqual({ key: "router.httpPort", value: "8080" });
});

test("retains write inputs when strings and a supported type are provided", () => {
  const input = {
    args: { subcommand: "unknown", key: "", value: "" },
    flags: { type: "yaml", format: "yaml", path: "a.b", editor: "vim", "dry-run": true },
  };
  const result = configWriteOptionsFromInput(input, { formats: ["json", "yaml", "table"] });
  expect(result).toEqual({
    subcommand: "unknown",
    key: "",
    value: "",
    type: "yaml",
    format: "yaml",
    path: "a.b",
    editor: "vim",
    dryRun: true,
  });
});

test("omits unsupported fields when values do not match their input contracts", () => {
  const input = {
    args: { subcommand: "", key: 1, value: false },
    flags: { type: "xml", format: "yaml", path: 1, editor: false, "dry-run": "true" },
  };
  const result = configWriteOptionsFromInput(input, { formats: ["json", "table"] });
  expect(result).toEqual({});
});

test("uses the explicit default when the format is unsupported", () => {
  const input = { flags: { format: "yaml" } };
  const result = configWriteOptionsFromInput(input, { formats: ["json", "table"], defaultFormat: "table" });
  expect(result).toEqual({ format: "table" });
});
