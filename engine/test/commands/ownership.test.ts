import { describe, expect, test } from "bun:test";
import type { CommandAliasPolicy } from "../../src/commands/alias-policy.ts";
import {
  type BuiltInCommandFacts,
  type TokenOwnership,
  aliasDisabledByPolicy,
  resolveCommandNamespace,
} from "../../src/commands/ownership.ts";
import {
  commandNamespaceHeads,
  fixedAliasOwner,
  reservedToolingNameOwner,
} from "../../src/commands/reserved-tokens.ts";
import { toolingShadow } from "../../src/commands/tooling-reachability.ts";

const builtIns: BuiltInCommandFacts = {
  ids: [
    "app:info",
    "app:start",
    "apps:list",
    "apps:init",
    "apps:scratch:run",
    "meta:version",
    "meta:sources:gc",
  ],
  aliases: [
    ["info", "app:info"],
    ["start", "app:start"],
    ["list", "apps:list"],
    ["init", "apps:init"],
    ["run", "apps:scratch:run"],
    ["version", "meta:version"],
    ["-v", "meta:version"],
    ["sources:gc", "meta:sources:gc"],
  ],
  topics: ["app", "apps", "meta", "sources", "meta:sources"],
};

const tooling = (...names: string[]) =>
  names.map((name) => ({ id: `app:${name}`, sourceKind: "tooling" as const }));
const plugin = (id: string, aliases: string[] = []) => ({
  id,
  pluginName: "@example/p",
  provenance: "explicit",
  aliases,
});

const owner = (ownership: TokenOwnership) =>
  ownership.kind === "command"
    ? `${ownership.owner.source}:${ownership.owner.id}:${ownership.spelling}`
    : ownership.kind;

describe("resolveCommandNamespace precedence", () => {
  test.each([
    { label: "a built-in id beats a task's id", token: "app:info", expected: "built-in:app:info:canonical" },
    {
      label: "a task's id beats a plugin's id",
      token: "app:deploy",
      expected: "tooling:app:deploy:canonical",
    },
    {
      label: "a plugin id beats a task's bare name",
      token: "db:export",
      expected: "plugin:db:export:canonical",
    },
    {
      label: "a built-in alias beats a task's name",
      token: "version",
      expected: "built-in:meta:version:alias",
    },
    { label: "a task's name beats a plugin alias", token: "deploy", expected: "tooling:app:deploy:name" },
    {
      label: "a built-in flag spelling stays the built-in's",
      token: "-v",
      expected: "built-in:meta:version:flag",
    },
  ])("$label", ({ token, expected }) => {
    const namespace = resolveCommandNamespace({
      builtIns,
      tooling: tooling("info", "deploy", "version", "db:export"),
      plugins: [plugin("app:deploy"), plugin("db:export"), plugin("fx:deploy", ["deploy"])],
    });
    expect(owner(namespace.lookup(token))).toBe(expected);
  });

  test("a task whose id a built-in holds has no spelling and names its winner", () => {
    const namespace = resolveCommandNamespace({ builtIns, tooling: tooling("info") });
    expect(namespace.command("tooling", "app:info")).toEqual({
      owner: { source: "tooling", id: "app:info", sourceKind: "tooling" },
      spellings: [],
      shadowedBy: { source: "built-in", id: "app:info" },
    });
  });

  test("a plugin id that spells a built-in alias never routes", () => {
    const namespace = resolveCommandNamespace({ builtIns, plugins: [plugin("sources:gc")] });
    expect(owner(namespace.lookup("sources:gc"))).toBe("built-in:meta:sources:gc:alias");
    expect(namespace.command("plugin", "sources:gc")?.spellings).toEqual([]);
  });

  test("a plugin alias that loses records its winner, or Lando when the token is reserved", () => {
    const namespace = resolveCommandNamespace({
      builtIns,
      tooling: tooling("deploy"),
      plugins: [plugin("fx:run", ["start", "deploy", "create", "help"])],
    });
    expect(namespace.conflicts.map(({ token, winner }) => [token, winner?.id])).toEqual([
      ["start", "app:start"],
      ["deploy", "app:deploy"],
      ["create", undefined],
      ["help", undefined],
    ]);
  });

  test.each(["create", "scratch:foo", "workspace", "workspace:foo"])(
    "a plugin id that spells the reserved name %s holds nothing and is reported as Lando's",
    (id) => {
      const namespace = resolveCommandNamespace({ builtIns, plugins: [plugin(id, ["fx:alt"])] });
      expect(namespace.lookup(id)).toEqual({ kind: "reserved", reason: "reserved-name" });
      expect(namespace.lookup("fx:alt")).toEqual({ kind: "unowned" });
      expect(namespace.conflicts.map(({ token, winner }) => [token, winner])).toEqual([[id, undefined]]);
    },
  );

  test.each([
    { policy: { excludes: ["version"] }, disabled: true },
    // A binding wins over `excludes`, even before its target is known.
    { policy: { excludes: ["version"], custom: { version: "app:hello" } }, disabled: false },
    // With aliases off, the `excludes` list is moot.
    { policy: { enabled: false, excludes: ["version"] }, disabled: false },
  ] satisfies ReadonlyArray<{ policy: CommandAliasPolicy; disabled: boolean }>)(
    "aliasDisabledByPolicy($policy) is $disabled, and lookup agrees",
    ({ policy, disabled }) => {
      expect(aliasDisabledByPolicy(policy, "version")).toBe(disabled);
      const lookup = resolveCommandNamespace({ builtIns, policy }).lookup("version");
      expect(lookup.kind === "alias-disabled" && policy.enabled !== false).toBe(disabled);
    },
  );

  test("switching aliases off leaves a reserved name reserved, never a disabled alias", () => {
    const namespace = resolveCommandNamespace({
      builtIns,
      plugins: [plugin("fx:make", ["create"])],
      policy: { enabled: false },
    });
    expect(namespace.lookup("create")).toEqual({ kind: "reserved", reason: "reserved-name" });
  });
});

describe("resolveCommandNamespace alias policy", () => {
  const lookup = (policy: CommandAliasPolicy, token: string, tasks = tooling("greet", "version")) =>
    owner(resolveCommandNamespace({ builtIns, tooling: tasks, policy }).lookup(token));

  test.each([
    {
      label: "custom binds a name to a task",
      policy: { custom: { hi: "app:greet" } },
      token: "hi",
      expected: "tooling:app:greet:custom",
    },
    {
      label: "custom takes a built-in alias",
      policy: { custom: { list: "app:greet" } },
      token: "list",
      expected: "tooling:app:greet:custom",
    },
    {
      label: "a global binding never reaches a task",
      policy: { custom: { hi: "app:greet" }, globalCustom: ["hi"] },
      token: "hi",
      expected: "unowned",
    },
    {
      label: "a global binding reaches a built-in",
      policy: { custom: { up: "app:start" }, globalCustom: ["up"] },
      token: "up",
      expected: "built-in:app:start:custom",
    },
    {
      label: "custom wins over excludes",
      policy: { excludes: ["hi"], custom: { hi: "app:greet" } },
      token: "hi",
      expected: "tooling:app:greet:custom",
    },
    {
      label: "excludes drops a built-in alias",
      policy: { excludes: ["list"] },
      token: "list",
      expected: "alias-disabled",
    },
    {
      label: "excludes drops a task's own name",
      policy: { excludes: ["greet"] },
      token: "greet",
      expected: "alias-disabled",
    },
    {
      label: "enabled false drops built-in aliases",
      policy: { enabled: false },
      token: "list",
      expected: "alias-disabled",
    },
    {
      label: "enabled false ignores custom",
      policy: { enabled: false, custom: { hi: "app:greet" } },
      token: "hi",
      expected: "alias-disabled",
    },
    {
      label: "enabled false leaves a task its own name",
      policy: { enabled: false },
      token: "version",
      expected: "tooling:app:version:name",
    },
    ...[
      { enabled: false },
      { excludes: ["run"] },
      { custom: { run: "app:greet" } },
      { custom: { run: "app:greet" }, globalCustom: ["run"] },
    ].map((policy) => ({
      label: `a reserved name stays its built-in's under ${JSON.stringify(policy)}`,
      policy,
      token: "run",
      expected: "built-in:apps:scratch:run:reserved",
    })),
    ...[
      { enabled: false },
      { excludes: ["start"] },
      { custom: { start: "app:greet" } },
      { custom: { start: "meta:version" }, globalCustom: ["start"] },
      { enabled: false, custom: { start: "app:greet" } },
    ].map((policy) => ({
      label: `a fixed alias stays its built-in's under ${JSON.stringify(policy)}`,
      policy,
      token: "start",
      expected: "built-in:app:start:fixed",
    })),
    {
      label: "enabled false keeps flag spellings",
      policy: { enabled: false },
      token: "-v",
      expected: "built-in:meta:version:flag",
    },
  ])("$label", ({ policy, token, expected }) => {
    expect(lookup(policy, token)).toBe(expected);
  });

  test.each([{ enabled: false }, { excludes: ["hey"] }])(
    "a plugin alias is a disabled alias under %j, as a built-in alias is",
    (policy) => {
      const namespace = resolveCommandNamespace({ builtIns, plugins: [plugin("fx:greet", ["hey"])], policy });
      expect(owner(namespace.lookup("hey"))).toBe("alias-disabled");
    },
  );

  test("custom bindings claim in code-unit order, whatever the host locale", () => {
    const namespace = resolveCommandNamespace({
      builtIns,
      tooling: tooling("greet"),
      policy: { custom: { b: "app:greet", B: "app:greet", a: "app:greet" } },
    });
    expect(namespace.command("tooling", "app:greet")?.spellings.map((spelling) => spelling.token)).toEqual([
      "app:greet",
      "B",
      "a",
      "b",
      "greet",
    ]);
  });

  test("a fixed alias leads its built-in's spellings, ahead of a custom binding to it", () => {
    const namespace = resolveCommandNamespace({ builtIns, policy: { custom: { ship: "app:start" } } });
    expect(namespace.command("built-in", "app:start")?.spellings).toEqual([
      { token: "app:start", kind: "canonical" },
      { token: "start", kind: "fixed" },
      { token: "ship", kind: "custom" },
    ]);
  });

  test("custom can never take a canonical id or a dispatcher token", () => {
    const namespace = resolveCommandNamespace({
      builtIns,
      tooling: tooling("greet"),
      policy: { custom: { "app:start": "app:greet", help: "app:greet", "-x": "app:greet" } },
    });
    expect(["app:start", "help", "-x"].map((token) => owner(namespace.lookup(token)))).toEqual([
      "built-in:app:start:canonical",
      "reserved",
      "reserved",
    ]);
  });
});

describe("dispatcher-owned tokens", () => {
  test.each([
    { token: "help", reason: "help" },
    { token: "--version", reason: "flag" },
    { token: "meta", reason: "namespace" },
    { token: "sources", reason: "namespace" },
    { token: "meta:sources", reason: "namespace" },
    { token: "global:thing", reason: "reserved-name" },
    { token: "create", reason: "reserved-name" },
    { token: "workspace", reason: "reserved-name" },
    { token: "workspace:create", reason: "reserved-name" },
  ])("$token is the dispatcher's ($reason), even when a task has that name", ({ token, reason }) => {
    const namespace = resolveCommandNamespace({ builtIns, tooling: tooling(token) });
    expect(namespace.lookup(token)).toEqual({ kind: "reserved", reason });
  });

  test("a head that is itself a built-in alias is not a namespace reservation", () => {
    const facts = { ...builtIns, aliases: [...builtIns.aliases, ["sources", "meta:sources:gc"] as const] };
    expect(owner(resolveCommandNamespace({ builtIns: facts }).lookup("sources"))).toBe(
      "built-in:meta:sources:gc:alias",
    );
  });

  test("a reserved name stays reserved once a built-in has a colon alias under it", () => {
    const facts = {
      ...builtIns,
      aliases: [...builtIns.aliases, ["workspace:list", "apps:workspace:list"] as const],
    };
    expect(
      resolveCommandNamespace({ builtIns: facts, tooling: tooling("workspace") }).lookup("workspace"),
    ).toEqual({
      kind: "reserved",
      reason: "reserved-name",
    });
  });

  test("namespace heads come from built-in colon ids and aliases", () => {
    expect([...commandNamespaceHeads(builtIns)].toSorted()).toEqual(["app", "apps", "meta", "sources"]);
  });

  test.each([
    ["run", "apps:scratch:run"],
    ["scratch", "apps:scratch:start"],
    ["scratch:gc", "apps:scratch:gc"],
    ["global:start", "meta:global:start"],
    ["init", "apps:init"],
    ["create", "apps:create"],
    ["runner", undefined],
    ["start", undefined],
  ])("reserves tooling name %s for %s", (name, expected) => {
    expect(reservedToolingNameOwner(name)).toBe(expected);
  });

  test.each([
    ["start", "app:start"],
    ["info", "app:info"],
    ["list", undefined],
    ["version", undefined],
    ["run", undefined],
    ["app:start", undefined],
  ])("fixes alias %s to %s", (token, expected) => {
    expect(fixedAliasOwner(builtIns, token)).toBe(expected);
  });
});

describe("toolingShadow", () => {
  test.each([
    { name: "info", reason: "built-in-command-id", reachable: [] },
    { name: "version", reason: "built-in-alias", reachable: ["app:version"] },
    { name: "apps:list", reason: "built-in-command-name", reachable: ["app:apps:list"] },
    { name: "help", reason: "reserved-token", reachable: ["app:help"] },
    { name: "-v", reason: "reserved-token", reachable: ["app:-v"] },
    { name: "sources", reason: "namespace-head", reachable: ["app:sources"] },
    { name: "app:thing", reason: "namespace-head", reachable: ["app:app:thing"] },
    { name: "db:export", reason: "plugin-command-id", reachable: ["app:db:export"] },
    { name: "hello", reason: "custom-alias", reachable: ["app:hello"] },
  ])("$name loses a spelling for $reason", ({ name, reason, reachable }) => {
    const namespace = resolveCommandNamespace({
      builtIns,
      tooling: tooling(name, "greet"),
      plugins: [plugin("db:export")],
      policy: { custom: { hello: "app:greet" } },
    });
    expect(toolingShadow(namespace, name)).toMatchObject({ reason, reachable });
  });

  test.each([
    { label: "a free name", name: "deploy", policy: {} },
    { label: "a reserved name, which is an error instead", name: "init", policy: {} },
    { label: "a name the app disables", name: "deploy", policy: { excludes: ["deploy"] } },
    {
      label: "a built-in alias the app hands to the task",
      name: "version",
      policy: { custom: { version: "app:version" } },
    },
  ])("has no shadow for $label", ({ name, policy }) => {
    const namespace = resolveCommandNamespace({ builtIns, tooling: tooling(name), policy });
    expect(toolingShadow(namespace, name)).toBeUndefined();
  });
});
