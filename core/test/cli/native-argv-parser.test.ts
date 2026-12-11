import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { bindToolingInput } from "@lando/landofile/tooling-input";
import { normalizeToolingInput } from "@lando/landofile/tooling-input-normalize";
import { MalformedCliFlagValueError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { Result } from "effect";
import { infoOptionsFromInput } from "../../src/cli/command-specs/app/info.ts";
import { logsFollowFromInput, logsOptionsFromInput } from "../../src/cli/command-specs/app/logs.ts";
import { rebuildOptionsFromInput } from "../../src/cli/command-specs/app/rebuild.ts";
import { initOptionsFromInput } from "../../src/cli/command-specs/apps/init.ts";
import { appsListPathFromInput } from "../../src/cli/command-specs/apps/list.ts";
import { keepVolumesFromInput } from "../../src/cli/command-specs/apps/scratch/destroy.ts";
import { pruneFromInput } from "../../src/cli/command-specs/apps/scratch/gc.ts";
import { scratchLogsOptionsFromInput } from "../../src/cli/command-specs/apps/scratch/logs.ts";
import { globalConfigFormatFromInput } from "../../src/cli/command-specs/meta/global/config.ts";
import { globalDestroyOptionsFromInput } from "../../src/cli/command-specs/meta/global/destroy.ts";
import { globalLogsOptionsFromInput } from "../../src/cli/command-specs/meta/global/logs.ts";
import { globalPolicyOptionsFromInput } from "../../src/cli/command-specs/meta/global/policy-input.ts";
import { globalStartOptionsFromInput } from "../../src/cli/command-specs/meta/global/start.ts";
import {
  globalStatusFormatFromInput,
  globalStatusOptionsFromInput,
} from "../../src/cli/command-specs/meta/global/status.ts";
import { shellenvShellFromInput } from "../../src/cli/command-specs/meta/shellenv.ts";
import { uninstallOptionsFromInput } from "../../src/cli/command-specs/meta/uninstall.ts";
import { splitCommandTokens } from "../../src/cli/command-tokens";
import {
  scratchIdFromInput,
  scratchListFormatFromInput,
  scratchStartOptionsFromInput,
} from "../../src/cli/commands/scratch.ts";
import {
  bindCommandPositionals,
  commandEntries,
  flagDefinitionsForCommand,
  parseCommandTokens,
} from "../../src/cli/compiled-argv";
import { specOwnerPolicy, toolingPolicy } from "../../src/cli/flag-claims";
import { flagDefinitionsByToken } from "../../src/cli/flag-tokens";
import { validateCommandCliFlags } from "../../src/cli/flag-value-validation";
import type { ResultFormat } from "../../src/cli/format-flags.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors";
import { compiledCommandInputFromArgv, normalizeCompiledCommandArgv } from "../../src/cli/run.ts";

const appserver = ServiceName.make("appserver");

const compiledInput = (
  commandId: string,
  argv: ReadonlyArray<string>,
  rendererMode: "lando" | "json" = "lando",
  resultFormat?: ResultFormat,
) =>
  compiledCommandInputFromArgv(commandId, argv, {
    rendererMode,
    ...(resultFormat === undefined ? {} : { resultFormat }),
  });

describe("registry short-option differential", () => {
  const commands = [
    ...commandEntries.map(([, spec]) => ({ spec, definitions: flagDefinitionsForCommand(spec) })),
    ...BUNDLED_COMMAND_DESCRIPTORS.map((spec) => ({ spec, definitions: spec.flags })),
  ];
  for (const { spec, definitions } of commands) {
    const policy = specOwnerPolicy(spec, definitions);
    if (policy.tail === "all") continue;
    const shorts = [...flagDefinitionsByToken(definitions)].filter(([spelling]) => /^-[^-]$/.test(spelling));
    const pairs = shorts.flatMap(([first, left]) =>
      left.boolean ? shorts.map(([second, right]) => ({ first, second, right })) : [],
    );
    if (pairs.length === 0) continue;
    test(`${spec.id}: bundles bind equivalently to separate declared options`, () => {
      const read = (argv: readonly string[]) => {
        const split = splitCommandTokens(argv, policy);
        const strict = !("strict" in spec && spec.strict === false);
        const validation = validateCommandCliFlags({
          tokens: split.command,
          definitions,
          allowUnknownFlags: !strict,
        });
        expect(validation).toBeUndefined();
        const parsed = parseCommandTokens(split.command, definitions, { strict });
        return {
          flags: parsed.flags,
          args: bindCommandPositionals(parsed.positionals, spec.args),
          globals: split.globals,
          controls: split.controls,
        };
      };
      for (const { first, second, right } of pairs) {
        const combined = first + second.slice(1);
        if (right.boolean) {
          expect(read([combined])).toEqual(read([first, second]));
          continue;
        }
        const value = right.options[0] ?? (right.integer ? String(right.min ?? 1) : "fixture-value");
        expect(read([`${combined}=${value}`])).toEqual(read([first, `${second}=${value}`]));
        if (right.attachedValue === undefined) {
          expect(read([combined, value])).toEqual(read([first, second, value]));
          expect(read([combined + value])).toEqual(read([first, second, value]));
        }
      }
    });
  }
});

test("declared tooling bundles match expanded flags, named positionals, and output selections", () => {
  const declaration = Result.getOrThrow(
    normalizeToolingInput("fixture", {
      flags: {
        follow: { alias: "f", boolean: true },
        service: { alias: "s", choices: ["web", "db"] },
        verbose: { alias: "v", boolean: true },
      },
      args: { target: { required: true } },
    }),
  );
  const read = (argv: readonly string[]) => {
    const split = splitCommandTokens(argv, toolingPolicy(declaration));
    return {
      values: Result.getOrThrow(
        bindToolingInput({ name: "fixture" }, declaration, { _tag: "RawArgv", argv: split.command.argv }),
      ),
      globals: split.globals,
      controls: split.controls,
    };
  };
  const separate = read(["-f", "-j", "-v", "-s", "web", "dev"]);
  expect(separate).toEqual({
    values: { flags: { follow: true, verbose: true, service: "web" }, args: { target: "dev" } },
    globals: ["-j"],
    controls: [],
  });
  for (const argv of [
    ["-fjvsweb", "dev"],
    ["-fjvs=web", "dev"],
    ["-fjvs", "web", "dev"],
  ]) {
    expect(read(argv)).toEqual(separate);
  }
});

describe("native argv parser seam", () => {
  test.each([
    [["app", "config", "describe"], "app:config:describe"],
    [["app:config", "describe"], "app:config:describe"],
    [["global", "config", "describe"], "meta:global:config:describe"],
    [["global:config", "describe"], "meta:global:config:describe"],
    [["meta", "global", "config", "describe"], "meta:global:config:describe"],
    [["meta:global:config", "describe"], "meta:global:config:describe"],
  ] as const)("normalizes %j before bootstrap", (argv, command) => {
    expect(normalizeCompiledCommandArgv([...argv, "services", "--format=json"])).toEqual([
      command,
      "services",
      "--format=json",
    ]);
    expect(compiledInput(command, ["services"], "json", "json").args).toEqual({ key: "services" });
  });
  test("strict:false inputs strip the option terminator and preserve the command remainder", () => {
    const input = compiledInput("app:exec", ["--user", "www-data", "--", "echo", "-n", "hello"]);

    expect(input.flags.user).toBe("www-data");
    expect(input.parsedArgv).toEqual(["echo", "-n", "hello"]);
  });

  test("strict:false exec parses user after a positional service and strips the later terminator", () => {
    const input = compiledInput("app:exec", ["app", "--user", "www-data", "--", "id"]);

    expect(input.flags.user).toBe("www-data");
    expect(input.parsedArgv).toEqual(["app", "id"]);
  });

  test("strict:false inputs preserve an unknown leading option as passthrough argv", () => {
    const input = compiledInput("meta:bun", ["-e", "console.log('ok')"]);

    expect(input.parsedArgv).toEqual(["-e", "console.log('ok')"]);
  });

  test("strict:false inputs parse declared flags after positional argv", () => {
    const input = compiledInput("app:config", ["set", "services.appserver.type", "lando", "--dry-run"]);

    expect(input.flags["dry-run"]).toBe(true);
    expect(input.parsedArgv).toEqual(["set", "services.appserver.type", "lando"]);
  });

  test("native command inputs carry the resolved universal result format", () => {
    expect(scratchListFormatFromInput(compiledInput("apps:scratch:list", [], "json", "json"))).toBe("json");
    expect(scratchListFormatFromInput(compiledInput("apps:scratch:list", [], "json", "text"))).toBe("table");
    expect(globalConfigFormatFromInput(compiledInput("meta:global:config", [], "lando", "json"))).toBe(
      "json",
    );
  });

  test("apps:list resolves --path through the shared input extractor", () => {
    expect(appsListPathFromInput(compiledInput("apps:list", ["--path", "demo"]))).toBe("demo");
    expect(appsListPathFromInput(compiledInput("apps:list", ["--path=demo"]))).toBe("demo");
    expect(appsListPathFromInput(compiledInput("apps:list", []))).toBeUndefined();
  });

  test("apps:init resolves every scaffold flag through the shared input parser", () => {
    const input = compiledInput("apps:init", [
      "--name",
      "demo",
      "--recipe=node-postgres",
      "--answer",
      "database=main",
      "--option",
      "database=option-wins",
      "--answers",
      "answers.json",
      "--full",
      "--yes",
      "--interactive",
      "--no-interactive",
    ]);

    expect(initOptionsFromInput(input)).toEqual({
      cwd: process.cwd(),
      destination: resolve(process.cwd(), "demo"),
      full: true,
      agentSkills: false,
      name: "demo",
      recipe: "node-postgres",
      answers: { database: "option-wins" },
      answersFile: "answers.json",
      yes: true,
      nonInteractive: false,
      trust: false,
    });
  });

  test("apps:init accepts the --non-interactive alias for --no-interactive", () => {
    const input = compiledInput("apps:init", ["--non-interactive"]);

    expect(initOptionsFromInput(input).nonInteractive).toBe(true);
  });

  test("apps:init defaults to non-interactive when stdin is not a TTY", () => {
    const input = compiledInput("apps:init", []);

    expect(initOptionsFromInput(input).nonInteractive).toBe(true);
  });

  test("app:logs resolves service, tail, and since through the shared input parser", () => {
    const input = compiledInput("app:logs", ["--service", "appserver", "--tail", "25", "--since", "1h"]);

    expect(logsOptionsFromInput(input)).toEqual({ services: [appserver], tail: 25, since: "1h" });
    expect(logsFollowFromInput(input)).toBe(false);
    expect(logsFollowFromInput(compiledInput("app:logs", ["--follow"]))).toBe(true);
  });

  test("native input parses bundled log flags at the shared argv helper seam", () => {
    const input = compiledInput("app:logs", ["-fsappserver"]);

    expect(logsOptionsFromInput(input)).toEqual({ services: [appserver] });
    expect(logsFollowFromInput(input)).toBe(true);
  });

  test.each([
    ["-sj", "j"],
    ["-s=--", "--"],
  ])("parses %s as one service option", (flag, service) => {
    const input = compiledCommandInputFromArgv("app:logs", [flag, "-j"], { rendererMode: "lando" });
    expect(logsOptionsFromInput(input)).toMatchObject({ services: [service] });
    expect(input.resultFormat).toBe("json");
  });

  test("native command inputs preserve valid separated, equals, and repeatable values", () => {
    const logs = compiledInput("app:logs", ["--service", "appserver", "--since=1h", "--tail", "25"]);
    const init = compiledInput("apps:init", ["--answer", "php=8.3", "--answer=database=mysql"]);

    expect(logsOptionsFromInput(logs)).toEqual({ services: [appserver], since: "1h", tail: 25 });
    expect(init.flags.answer).toEqual(["php=8.3", "database=mysql"]);
  });

  test("app info and rebuild preserve repeatable service selections", () => {
    const info = infoOptionsFromInput(compiledInput("app:info", ["--service", "api", "-s", "database"]));
    const rebuild = rebuildOptionsFromInput(compiledInput("app:rebuild", ["-sapi", "--service=database"]));

    expect(info.services?.map(String)).toEqual(["api", "database"]);
    expect(rebuild.services?.map(String)).toEqual(["api", "database"]);
  });

  test.each([
    ["app:logs", [], logsOptionsFromInput],
    ["meta:global:logs", [], globalLogsOptionsFromInput],
    ["apps:scratch:logs", ["scratch-id"], scratchLogsOptionsFromInput],
  ] as const)("%s keeps every repeated service in the order given", (commandId, args, optionsFromInput) => {
    const input = compiledInput(commandId, [...args, "-sapi", "--service=database", "-s", "cache"]);

    expect(optionsFromInput(input)?.services?.map(String)).toEqual(["api", "database", "cache"]);
  });

  test.each(["app:logs", "meta:global:logs", "apps:scratch:logs"])(
    "%s reads --timestamps and -t, alone or bundled with --follow",
    (commandId) => {
      expect(compiledInput(commandId, ["--timestamps"]).flags).toMatchObject({ timestamps: true });
      expect(compiledInput(commandId, ["-t"]).flags).toMatchObject({ timestamps: true });
      expect(compiledInput(commandId, ["-ft"]).flags).toMatchObject({ timestamps: true, follow: true });
      expect(compiledInput(commandId, []).flags.timestamps).toBeUndefined();
    },
  );

  test("app:logs parses --source through the native input seam", () => {
    const input = compiledInput("app:logs", ["--service", "db", "--source", "slow-query", "--follow"]);

    expect(logsOptionsFromInput(input)).toEqual({ services: [ServiceName.make("db")], source: "slow-query" });
    expect(logsFollowFromInput(input)).toBe(true);
  });

  test.each([
    ["invalid integer", ["--tail", "abc"]],
    ["repeated single-value option", ["--since", "1h", "--since=2h"]],
    ["truncated short bundle", ["-fs"]],
  ])("app:logs rejects %s before producing native input", (_name, argv) => {
    expect(() => compiledInput("app:logs", argv)).toThrow(MalformedCliFlagValueError);
  });

  test("apps:scratch:start uses scratchStartOptionsFromInput for recipe and fork flags", () => {
    const input = compiledInput("apps:scratch:start", [
      "--from",
      "lamp",
      "--answer",
      "php=8.2",
      "--option",
      "php=8.4",
      "--answers",
      "answers.json",
      "--detach",
      "--name",
      "try-lamp",
      "--interactive",
      "--isolate=cwd",
      "--mount-cwd=/srv/site",
      "--share-global-storage",
    ]);

    expect(scratchStartOptionsFromInput(input)).toEqual({
      fork: false,
      from: "lamp",
      detach: true,
      name: "try-lamp",
      answers: { php: "8.4" },
      answersFile: "answers.json",
      yes: false,
      nonInteractive: false,
      isolate: "cwd",
      cwdMountTarget: "/srv/site",
      shareGlobalStorage: true,
      recipeTsConsent: "ask",
    });
  });

  test.each([
    [["--mount-cwd"], "mount-cwd", "missing", "--mount-cwd=<path>"],
    [["--mount-cwd="], "mount-cwd", "empty", "--mount-cwd=<path>"],
    [["--mount-cwd", "--format=json", "/srv/site"], "mount-cwd", "missing", "--mount-cwd=<path>"],
    [["--isolate=none"], "isolate", "invalid_option", "full, baked, cwd"],
  ] as const)("apps:scratch:start rejects %j before producing native input", (argv, flag, issue, hint) => {
    try {
      compiledInput("apps:scratch:start", ["--fork", ...argv]);
    } catch (error) {
      if (!(error instanceof MalformedCliFlagValueError)) throw error;
      expect(error).toMatchObject({ flag, issue });
      expect(error.remediation).toContain(hint);
      return;
    }
    throw new Error("Expected malformed flag value");
  });

  test("apps:scratch id, format, destroy, and gc helpers consume compiled argv input", () => {
    expect(scratchIdFromInput(compiledInput("apps:scratch:stop", ["scratch-demo-abc123"]))).toBe(
      "scratch-demo-abc123",
    );
    expect(scratchIdFromInput(compiledInput("apps:scratch:logs", ["scratch-demo-abc123"]))).toBe(
      "scratch-demo-abc123",
    );
    expect(scratchListFormatFromInput(compiledInput("apps:scratch:list", ["--format", "json"]))).toBe("json");
    expect(
      scratchListFormatFromInput(compiledInput("apps:scratch:info", ["scratch-demo-abc123"], "json", "json")),
    ).toBe("json");
    expect(
      keepVolumesFromInput(compiledInput("apps:scratch:destroy", ["scratch-demo-abc123", "--keep-volumes"])),
    ).toBe(true);
    expect(pruneFromInput(compiledInput("apps:scratch:gc", ["--prune"]))).toBe(true);
  });

  test("meta:global helpers consume compiled argv input", () => {
    expect(
      globalStartOptionsFromInput(compiledInput("meta:global:start", ["--service", "traefik", "-s", "dns"])),
    ).toEqual({
      services: ["traefik", "dns"],
    });
    expect(
      globalStatusOptionsFromInput(
        compiledInput("meta:global:status", ["--service=traefik", "--format=json"]),
      ),
    ).toEqual({
      services: ["traefik"],
    });
    expect(globalStatusFormatFromInput(compiledInput("meta:global:status", ["--format", "json"]))).toBe(
      "json",
    );
    expect(globalConfigFormatFromInput(compiledInput("meta:global:config", ["--format=json"]))).toBe("json");
    expect(globalDestroyOptionsFromInput(compiledInput("meta:global:destroy", ["--yes", "--purge"]))).toEqual(
      {
        volumes: false,
        purge: true,
      },
    );
    expect(globalPolicyOptionsFromInput(compiledInput("meta:global:enable", ["proxy", "mail"]))).toEqual({
      selectors: ["proxy", "mail"],
      all: false,
      dryRun: false,
    });
    expect(globalPolicyOptionsFromInput(compiledInput("meta:global:disable", ["--all"]))).toEqual({
      selectors: [],
      all: true,
      dryRun: false,
    });
    expect(
      globalPolicyOptionsFromInput(
        compiledInput("meta:global:disable", ["mail", "--allow-disruption", "--dry-run"]),
      ),
    ).toEqual({
      selectors: ["mail"],
      all: false,
      dryRun: true,
      allowDisruption: true,
    });
  });

  test("native argv normalization maps space-separated phrases to canonical ids", () => {
    expect(normalizeCompiledCommandArgv(["apps", "scratch", "run", "--", "echo", "ok"])).toEqual([
      "apps:scratch:run",
      "--",
      "echo",
      "ok",
    ]);
    expect(normalizeCompiledCommandArgv(["global", "list", "--format=json"])).toEqual([
      "global:list",
      "--format=json",
    ]);
    expect(normalizeCompiledCommandArgv(["global", "logs", "--service", "proxy"])).toEqual([
      "global:logs",
      "--service",
      "proxy",
    ]);
    expect(normalizeCompiledCommandArgv(["global", "config", "set", "services.proxy.type", "lando"])).toEqual(
      ["global:config:set", "services.proxy.type", "lando"],
    );
    expect(normalizeCompiledCommandArgv(["app", "config", "explain", "--format=json"])).toEqual([
      "app:config:explain",
      "--format=json",
    ]);
    expect(normalizeCompiledCommandArgv(["app", "config", "migrate", "--dry-run", "--yes"])).toEqual([
      "app:config:migrate",
      "--dry-run",
      "--yes",
    ]);
    expect(normalizeCompiledCommandArgv(["meta", "global", "restart"])).toEqual(["meta:global:restart"]);
    expect(normalizeCompiledCommandArgv(["global", "rebuild"])).toEqual(["global:rebuild"]);
    expect(normalizeCompiledCommandArgv(["meta", "global", "rebuild"])).toEqual(["meta:global:rebuild"]);
    expect(normalizeCompiledCommandArgv(["scratch", "start"])).toEqual(["apps:scratch:start"]);
    expect(normalizeCompiledCommandArgv(["scratch", "stop", "x"])).toEqual(["apps:scratch:stop", "x"]);
    expect(normalizeCompiledCommandArgv(["scratch", "destroy", "x"])).toEqual(["apps:scratch:destroy", "x"]);
    expect(normalizeCompiledCommandArgv(["scratch", "list"])).toEqual(["apps:scratch:list"]);
    expect(normalizeCompiledCommandArgv(["scratch", "info", "x"])).toEqual(["apps:scratch:info", "x"]);
    expect(normalizeCompiledCommandArgv(["scratch", "logs", "x"])).toEqual(["apps:scratch:logs", "x"]);
    expect(normalizeCompiledCommandArgv(["scratch", "gc"])).toEqual(["apps:scratch:gc"]);
    expect(normalizeCompiledCommandArgv(["scratch", "run", "--", "echo"])).toEqual([
      "apps:scratch:run",
      "--",
      "echo",
    ]);
    expect(normalizeCompiledCommandArgv(["recipes", "list"])).toEqual(["meta:recipes:list"]);
    expect(normalizeCompiledCommandArgv(["recipes", "describe", "toolbox"])).toEqual([
      "meta:recipes:describe",
      "toolbox",
    ]);
    expect(normalizeCompiledCommandArgv(["recipes", "validate", "./"])).toEqual([
      "meta:recipes:validate",
      "./",
    ]);
    expect(normalizeCompiledCommandArgv(["agent:skills", "install"])).toEqual(["app:agent:skills:install"]);
    expect(normalizeCompiledCommandArgv(["agent:skills", "update", "--format=json"])).toEqual([
      "app:agent:skills:update",
      "--format=json",
    ]);
    expect(normalizeCompiledCommandArgv(["agent", "skills", "remove"])).toEqual(["app:agent:skills:remove"]);
    expect(normalizeCompiledCommandArgv(["app", "agent", "skills", "install"])).toEqual([
      "app:agent:skills:install",
    ]);
    expect(normalizeCompiledCommandArgv(["app:agent:skills", "update"])).toEqual(["app:agent:skills:update"]);
    expect(normalizeCompiledCommandArgv(["share", "list"])).toEqual(["app:share:list"]);
    expect(normalizeCompiledCommandArgv(["share", "stop", "sess"])).toEqual(["app:share:stop", "sess"]);
    expect(normalizeCompiledCommandArgv(["scratch"])).toEqual(["scratch"]);
    expect(normalizeCompiledCommandArgv(["scratch", "--detach"])).toEqual(["scratch", "--detach"]);
    expect(normalizeCompiledCommandArgv(["recipes"])).toEqual(["recipes"]);
    expect(normalizeCompiledCommandArgv(["share"])).toEqual(["share"]);
    expect(normalizeCompiledCommandArgv(["apps", "scratch", "list"])).toEqual(["apps:scratch:list"]);
  });

  test.each([
    ...["start", "stop", "destroy", "list", "info", "logs", "gc", "run"].map((verb) => [
      ["apps", "scratch", verb, "argument"],
      [`apps:scratch:${verb}`, "argument"],
    ]),
    ...["global", "meta global"].flatMap((head) =>
      ["enable", "disable", "reconcile"].map((verb) => [
        [...head.split(" "), verb, "proxy"],
        [head === "global" ? `global:${verb}` : `meta:global:${verb}`, "proxy"],
      ]),
    ),
    [
      ["meta", "recipes", "validate", "./"],
      ["meta:recipes:validate", "./"],
    ],
    [
      ["app", "includes", "update", "source"],
      ["app:includes:update", "source"],
    ],
    [["app", "includes", "verify"], ["app:includes:verify"]],
    [
      ["app", "config", "unknown", "set"],
      ["app:config", "unknown", "set"],
    ],
    [
      ["app", "config", "--", "describe"],
      ["app:config", "--", "describe"],
    ],
    [
      ["global", "config", "unknown"],
      ["global:config", "unknown"],
    ],
    [
      ["meta", "global", "config", "unknown"],
      ["meta:global:config", "unknown"],
    ],
    [
      ["app", "config", "set", "describe", "value"],
      ["app:config:set", "describe", "value"],
    ],
  ])("normalizes registered compatibility paths and preserves the remainder: %j", (argv, expected) => {
    expect(normalizeCompiledCommandArgv(argv)).toEqual(expected);
  });

  test.each(
    [
      ["global", "install"],
      ["global", "uninstall"],
      ["meta", "global", "install"],
      ["meta", "global", "uninstall"],
      ["app", "start"],
      ["apps", "list"],
      ["meta", "version"],
      ["app", "includes", "unknown", "verify"],
      ["scratch", "unknown", "list"],
      ["recipes", "--format", "list"],
      ["share", "-x", "stop"],
      ["apps", "scratch", "--", "list"],
      ["global", "--format=json", "enable"],
      ["meta", "global", "-x", "enable"],
      ["meta", "recipes", "--", "list"],
      ["app", "agent", "skills", "--", "install"],
      ["agent", "skills", "--format=json", "update"],
      ["app:config", "set", "key", "value", "--format=table"],
      ["global:config", "set", "key", "value"],
      ["meta:global:config", "set", "key", "value"],
      ["apps:scratch", "list"],
      ["app:includes", "verify"],
      ["agent:skills", "unknown", "install"],
    ].map((argv) => [argv] as const),
  )("leaves unsupported or flag-separated command phrases unchanged: %j", (argv) => {
    expect(normalizeCompiledCommandArgv(argv)).toEqual(argv);
  });

  test("setup, shellenv, and uninstall helpers consume native argv input", () => {
    expect(
      compiledInput("meta:setup", ["--yes", "--provider=podman", "--skip-file-sync"]).flags,
    ).toMatchObject({
      yes: true,
      provider: "podman",
      "skip-file-sync": true,
    });
    expect(shellenvShellFromInput(compiledInput("meta:shellenv", ["--shell=pwsh"]))).toBe("powershell");
    expect(shellenvShellFromInput(compiledInput("meta:shellenv", ["--shell=fish"]))).toBe("fish");
    expect(shellenvShellFromInput(compiledInput("meta:shellenv", ["--shell=tcsh"]))).toBe("csh");
    expect(
      uninstallOptionsFromInput(compiledInput("meta:uninstall", ["--dry-run", "--purge"])),
    ).toMatchObject({
      dryRun: true,
      yes: false,
      keepData: false,
      purge: true,
    });
  });
});
