import { beforeAll, describe, expect, test } from "bun:test";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { flagDefinitionsForCommand, validateCommandCliFlags } from "../../src/cli/command-input.ts";
import { appsScratchDestroySpec } from "../../src/cli/command-specs/apps-scratch.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";
import { specOwnerPolicy, splitCommandTokens } from "../../src/cli/invocation-parse.ts";
import { compiledCommandInputFromArgv } from "../../src/cli/run.ts";
import {
  pluginCommandHelpPage,
  pluginFlagDefinitions,
  pluginOwnedCliFlagError,
  pluginOwnedCommandInputFromArgv,
} from "../../src/cli/run-plugin-owned-command.ts";
import { nonPromptingYesFlag } from "../../src/cli/spec/confirmation-flag.ts";
import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";

const tokensFor = (spec: ExecutableCommandSpec, argv: ReadonlyArray<string>) =>
  splitCommandTokens(argv, specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "all").command;

const DESTRUCTIVE_VERBS = new Set([
  "destroy",
  "remove",
  "uninstall",
  "prune",
  "gc",
  "reset",
  "restore",
  "rebuild",
  "poweroff",
]);

const pluginSpecs: ExecutableCommandSpec[] = [];

beforeAll(async () => {
  for (const plugin of BUNDLED_PLUGIN_MODULES) {
    for (const load of plugin.commands?.values() ?? []) {
      pluginSpecs.push(await load());
    }
  }
});

const bundledDescriptorById = new Map(
  BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]),
);

const effectiveCommands = () => [
  ...loadedBuiltIns.map(({ spec }) => ({
    id: spec.id,
    flags: flagDefinitionsForCommand(spec),
    destructive: spec.destructive === true,
    mcpAllowed: spec.mcpAllowed === true,
    yesDescription: spec.flags?.yes?.description,
  })),
  ...pluginSpecs.map((spec) => ({
    id: spec.id,
    flags: pluginFlagDefinitions(spec),
    destructive: spec.destructive === true,
    // A plugin command's MCP nomination lives on its manifest descriptor, not its spec module.
    mcpAllowed: bundledDescriptorById.get(spec.id)?.mcpAllowed === true,
    yesDescription: spec.flags?.yes?.description,
  })),
];

/**
 * Destructive commands whose acknowledgement is deliberately not `yes`:
 * global policy cleanup requires the invocation-only `allow-disruption`
 * acknowledgement instead of a generic confirmation.
 */
const DESTRUCTIVE_WITHOUT_YES: Readonly<Record<string, string>> = {
  "meta:global:disable": "allow-disruption acknowledgement, no generic confirmation",
  "meta:global:reconcile": "allow-disruption acknowledgement, no generic confirmation",
};

/**
 * Commands ending in a destructive verb that are deliberately not declared
 * destructive, with the reason. Empty today: every verb-ending command
 * destroys or overwrites durable state and declares it.
 */
const UNDECLARED_DESTRUCTIVE_VERBS: Readonly<Record<string, string>> = {};

const sqlSpec = (id: string) => {
  const spec = pluginSpecs.find((candidate) => candidate.id === id);
  if (spec === undefined) throw new Error(`Missing bundled command ${id}`);
  return spec;
};

describe("registry-wide confirmation flags", () => {
  test("every effective yes flag is boolean with short form y", () => {
    // Given
    const commands = effectiveCommands();
    // When
    const invalid = commands.filter(
      ({ flags }) => flags.yes !== undefined && (flags.yes.type !== "boolean" || flags.yes.char !== "y"),
    );
    // Then
    expect(pluginSpecs.length).toBeGreaterThan(0);
    expect(invalid.map(({ id }) => id)).toEqual([]);
  });

  test("no other effective flag claims short form y", () => {
    // Given
    const commands = effectiveCommands();
    // When
    const collisions = commands.flatMap(({ id, flags }) =>
      Object.entries(flags)
        .filter(([name, flag]) => name !== "yes" && flag.char === "y")
        .map(([name]) => `${id}:${name}`),
    );
    // Then
    expect(collisions).toEqual([]);
  });

  test("every destructive command declares yes", () => {
    // Given
    const commands = effectiveCommands();
    // When
    const missing = commands.filter(
      ({ id, flags, destructive }) =>
        destructive && flags.yes === undefined && !(id in DESTRUCTIVE_WITHOUT_YES),
    );
    // Then
    expect(commands.some(({ destructive }) => destructive)).toBe(true);
    expect(missing.map(({ id }) => id)).toEqual([]);
    // The exceptions stay honest: each still declares its own acknowledgement.
    for (const id of Object.keys(DESTRUCTIVE_WITHOUT_YES)) {
      const command = commands.find((candidate) => candidate.id === id);
      expect(command?.destructive).toBe(true);
      expect(command?.flags["allow-disruption"]).toBeDefined();
    }
  });

  test("no destructive command self-allows into MCP", () => {
    // Given
    const commands = effectiveCommands();
    // When
    const selfAllowed = commands.filter(({ destructive, mcpAllowed }) => destructive && mcpAllowed);
    // Then
    expect(selfAllowed.map(({ id }) => id)).toEqual([]);
  });

  test("every non-prompting yes belongs to a destructive command", () => {
    // Given
    const commands = effectiveCommands();
    // When: a no-op yes exists so scripts confirm destructive commands uniformly;
    // on a non-destructive command it would hide an undeclared destruction.
    const undeclared = commands.filter(
      ({ destructive, yesDescription }) => yesDescription === nonPromptingYesFlag.description && !destructive,
    );
    // Then
    expect(undeclared.map(({ id }) => id)).toEqual([]);
    // The non-prompting destructive built-ins MCP must confirm itself.
    expect(
      commands
        .filter(({ yesDescription }) => yesDescription === nonPromptingYesFlag.description)
        .map(({ id }) => id)
        .sort(),
    ).toEqual([
      "app:agent:skills:remove",
      "app:remote:remove",
      "app:share:stop",
      "apps:scratch:destroy",
      "apps:scratch:gc",
      "apps:scratch:stop",
      "meta:global:rebuild",
      "meta:plugin:remove",
      "meta:plugin:unlink",
      "meta:snapshots:gc",
      "meta:sources:gc",
    ]);
  });

  test("no destructive-verb command is undeclared without a recorded reason", () => {
    // Given
    const commands = effectiveCommands();
    // When
    const undeclared = commands.filter(
      ({ id, destructive }) =>
        DESTRUCTIVE_VERBS.has(id.split(":").at(-1) ?? "") &&
        !destructive &&
        !(id in UNDECLARED_DESTRUCTIVE_VERBS),
    );
    // Then
    expect(undeclared.map(({ id }) => id)).toEqual([]);
  });

  test("the declaration, not the yes flag or the verb, classifies borderline commands", () => {
    // Given
    const byId = new Map(effectiveCommands().map((command) => [command.id, command.destructive]));
    // Then: yes for defaults, consent, or template approval is not destruction.
    for (const id of [
      "apps:init",
      "apps:create",
      "apps:scratch:start",
      "meta:setup",
      "meta:templates:validate",
      "app:share",
      "db:snapshot",
      "db:seed",
      "db:snapshots",
    ]) {
      expect(byId.get(id)).toBe(false);
    }
    // And: conditional destruction declares itself even without a destructive verb.
    for (const id of [
      "app:share:stop",
      "apps:scratch:stop",
      "app:pull",
      "app:push",
      "db:import",
      "db:export",
      "db:reset",
      "db:restore",
      "db:snapshots:prune",
      "db:creds:apply",
      // Rewriting Landofile migration hunks overwrites durable state.
      "app:config:migrate",
    ]) {
      expect(byId.get(id)).toBe(true);
    }
  });
});

describe("confirmation argv and help", () => {
  const dbCommandIds = [
    "db:restore",
    "db:import",
    "db:export",
    "db:reset",
    "db:snapshot",
    "db:snapshots:prune",
  ];

  for (const id of dbCommandIds) {
    test(`${id} parses -y as yes without consuming its positional`, () => {
      // Given
      const spec = sqlSpec(id);
      const argName = Object.keys(spec.args ?? {})[0];
      const argv = argName === undefined ? ["-y"] : ["snap", "-y"];
      // When
      const parsed = pluginOwnedCommandInputFromArgv(spec, tokensFor(spec, argv));
      // Then
      expect(parsed.flags.yes).toBe(true);
      if (argName !== undefined) expect(parsed.args[argName]).toBe("snap");
    });
  }

  test("DB commands pass strict plugin flag validation with -y", () => {
    for (const id of dbCommandIds) {
      // Given
      const spec = sqlSpec(id);
      // When
      const error = pluginOwnedCliFlagError(spec, tokensFor(spec, ["snap", "-y"]));
      // Then
      expect(error).toBeUndefined();
    }
  });

  test("plugin help advertises -y for the yes flag", () => {
    for (const id of dbCommandIds) {
      // Given
      const spec = sqlSpec(id);
      // When
      const help = renderHelpPage(pluginCommandHelpPage(spec), { styled: false });
      // Then
      expect(help).toContain("--yes, -y");
    }
  });

  for (const flag of ["--yes", "-y"]) {
    test(`scratch:destroy accepts ${flag} in CLI flag validation`, () => {
      // Given
      const spec = appsScratchDestroySpec;
      // When
      const error = validateCommandCliFlags({
        tokens: { argv: ["scratch-id", flag], tailStart: 2 },
        definitions: flagDefinitionsForCommand(spec),
        allowUnknownFlags: spec.strict === false,
      });
      // Then
      expect(error).toBeUndefined();
    });
  }

  for (const id of ["apps:init", "meta:setup"]) {
    test(`${id} parses -y as yes`, () => {
      // Given
      const argv = ["-y"];
      // When
      const input = compiledCommandInputFromArgv(id, argv);
      // Then
      expect(input.flags.yes).toBe(true);
    });
  }
});
