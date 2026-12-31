import { beforeAll, describe, expect, test } from "bun:test";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Effect } from "effect";
import { flagDefinitionsForCommand, validateCommandCliFlags } from "../../src/cli/command-input.ts";
import { appsScratchDestroySpec } from "../../src/cli/command-specs/apps-scratch.ts";
import { confirmationFacts } from "../../src/cli/destructive-policy.ts";
import { type ResolvedPluginCommandSpec, loadPluginSpec } from "../../src/cli/event-command-target.ts";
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

const pluginSpecs: ResolvedPluginCommandSpec[] = [];

beforeAll(async () => {
  for (const plugin of BUNDLED_PLUGIN_MODULES) {
    for (const descriptor of plugin.manifest.contributes?.commands ?? []) {
      const load = plugin.commands?.get(descriptor.id);
      if (load === undefined) throw new Error(`Missing bundled loader ${descriptor.id}`);
      pluginSpecs.push(await Effect.runPromise(loadPluginSpec(descriptor.id, plugin.name, load, descriptor)));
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
    destructive: spec.destructive,
    mcpAllowed: spec.mcpAllowed === true,
  })),
  ...pluginSpecs.map((spec) => ({
    id: spec.id,
    flags: pluginFlagDefinitions(spec),
    destructive: spec.destructive,
    // A plugin command's MCP nomination lives on its manifest descriptor, not its spec module.
    mcpAllowed: bundledDescriptorById.get(spec.id)?.mcpAllowed === true,
  })),
];

/**
 * Commands that change something a reader could take for destructive, reviewed and left without a
 * policy. A new command ending in a destructive verb needs a policy or an entry here.
 */
const NOT_DESTRUCTIVE: Readonly<Record<string, string>> = {
  "app:config:edit": "opens the user's own editor on the user's own file",
  "app:config:set": "writes the one value the caller typed",
  "app:config:unset": "removes the one key the caller named",
  "app:config:translate": "writes a new v4 Landofile and keeps verified backups of what it replaces",
  "meta:config": "reads and writes only the config keys the caller named",
  "meta:global:config:edit": "opens the user's own editor on the user's own file",
  "meta:global:config:set": "writes the one value the caller typed",
  "meta:global:config:unset": "removes the one key the caller named",
  "meta:update": "replaces the Lando binary with a verified release; user data is untouched",
  "app:agent:skills:update": "refreshes the skill files Lando generated; adopted and user files stay",
  "app:includes:update": "rewrites the lockfile from the sources the Landofile names",
  "apps:list": "--prune forgets records of apps that are already gone",
};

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

  test("every policy names a flag the command declares", () => {
    // Given
    const commands = effectiveCommands().flatMap(({ destructive, ...command }) =>
      destructive === undefined ? [] : [{ ...command, answeredBy: confirmationFacts(destructive).flag }],
    );
    // When
    const missing = commands.filter(({ flags, answeredBy }) => flags[answeredBy]?.type !== "boolean");
    // Then
    expect(commands.length).toBeGreaterThan(0);
    expect(missing.map(({ id }) => id)).toEqual([]);
  });

  test("no destructive command self-allows into MCP", () => {
    // Given
    const commands = effectiveCommands();
    // When
    const selfAllowed = commands.filter(
      ({ destructive, mcpAllowed }) => destructive !== undefined && mcpAllowed,
    );
    // Then
    expect(selfAllowed.map(({ id }) => id)).toEqual([]);
  });

  test("every destructive-verb command declares a policy or a recorded reason", () => {
    // Given
    const commands = effectiveCommands();
    // When
    const undeclared = commands.filter(
      ({ id, destructive }) =>
        DESTRUCTIVE_VERBS.has(id.split(":").at(-1) ?? "") &&
        destructive === undefined &&
        !(id in NOT_DESTRUCTIVE),
    );
    // Then
    expect(undeclared.map(({ id }) => id)).toEqual([]);
  });

  test("every recorded reason still belongs to a command without a policy", () => {
    const byId = new Map(effectiveCommands().map((command) => [command.id, command]));
    for (const id of Object.keys(NOT_DESTRUCTIVE)) {
      expect([id, byId.has(id), byId.get(id)?.destructive]).toEqual([id, true, undefined]);
    }
  });

  test("each destructive command asks when its data calls for it", () => {
    const asks: Record<string, string[]> = {};
    for (const { id, destructive } of effectiveCommands()) {
      if (destructive === undefined) continue;
      const policy = typeof destructive === "string" ? destructive : `--${destructive.acknowledgeWith}`;
      asks[policy] = [...(asks[policy] ?? []), id];
    }
    for (const ids of Object.values(asks)) ids.sort();
    expect(asks).toEqual({
      always: [
        "app:checkpoint:remove",
        "app:checkpoint:restore",
        "app:destroy",
        "app:pull",
        "app:push",
        "app:rebuild",
        "app:storage:reset",
        "app:worktree:destroy",
        "meta:global:destroy",
      ],
      "when-needed": [
        "app:checkpoint:prune",
        "app:config:migrate",
        "app:storage:prune",
        "apps:gc",
        "apps:poweroff",
        "apps:workspace:remove",
        "db:export",
        "db:import",
        "db:reset",
        "db:restore",
        "db:snapshots:prune",
        "meta:global:rebuild",
        "meta:plugin:remove",
        "meta:snapshots:forget",
        "meta:snapshots:gc",
      ],
      // Only what the user can recreate in one command: a new entry skips the CLI question.
      "mcp-only": [
        "app:agent:skills:remove",
        "app:remote:remove",
        "app:share:stop",
        "apps:scratch:destroy",
        "apps:scratch:gc",
        "apps:scratch:stop",
        "meta:plugin:unlink",
        "meta:sources:gc",
      ],
      "--allow-disruption": ["meta:global:disable", "meta:global:reconcile"],
      // Without the flag these report a plan and change nothing, so there is no question to ask.
      "--yes": ["db:creds:apply", "meta:uninstall"],
    });
  });
});

describe("confirmation argv and help", () => {
  const dbCommandIds = ["db:restore", "db:import", "db:export", "db:reset", "db:snapshots:prune"];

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
