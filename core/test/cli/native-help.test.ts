import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { Effect } from "effect";
import { BUILT_IN_COMMAND_META } from "../../src/cli/built-in-command-meta.ts";
import { suggestCommandForSuffix } from "../../src/cli/built-in-command-registry.ts";
import { allHelpPage } from "../../src/cli/cold-help.ts";
import { metaEventsFollowSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";
import { unknownCommandError } from "../../src/cli/unknown-command-error.ts";
import { type RunResult, runSource } from "./subprocess-support.ts";

const nonHiddenBuiltInCount = BUILT_IN_COMMAND_META.filter((entry) => entry.hidden !== true).length;

type RunOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
};

// Default outside any app: a Landofile above the repo would route unknown commands to tooling.
const runCli = (argv: ReadonlyArray<string>, options: RunOptions = {}): Promise<RunResult> =>
  runSource({ root: options.cwd ?? tmpdir(), env: options.env }, argv);

const makeAppFixture = async (): Promise<{
  readonly root: string;
  readonly cacheRoot: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cleanup: () => Promise<void>;
}> => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "lando-native-help-"));
  const root = fixtureRoot;
  const cacheRoot = join(fixtureRoot, "cache");
  await writeFile(join(root, ".lando.yml"), "name: native-help\n");
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    root,
    cacheRoot,
    env: {
      ...inheritedEnv,
      LANDO_USER_CACHE_ROOT: cacheRoot,
      LANDO_USER_DATA_ROOT: join(fixtureRoot, "data"),
      LANDO_USER_CONF_ROOT: join(fixtureRoot, "conf"),
    },
    cleanup: () => rm(fixtureRoot, { recursive: true, force: true }),
  };
};

const writeFreshCache = async (fixture: Awaited<ReturnType<typeof makeAppFixture>>): Promise<void> => {
  await Effect.runPromise(
    writeAppCommandCacheStrict({
      env: fixture.env,
      landofile: { name: "native-help" },
      entries: [
        {
          id: "app:known",
          summary: "Known task",
          _tag: "Ready",
          sourceKind: "bun-script",
          visibility: "public",
          input: emptyToolingInput(),
        },
      ],
      cwd: fixture.root,
      cacheRoot: fixture.cacheRoot,
    }),
  );
};

const STACK_OR_SOURCE_PATH = /(^\s*at\s+\S+)|\/[A-Za-z0-9_.\-/]+\.(?:ts|js)(?:[:?]|\b)/m;

describe("native registry help", () => {
  test("Given the root registry, when help is requested, then registry summaries render without an OCLIF banner", async () => {
    // Given / When
    const result = await runCli(["--help"]);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("List Lando apps applied across discovered providers on this host.");
    expect(result.stdout).not.toContain("OCLIF adapter");
  });

  test("Given the root registry, when help is requested, then COMMON maps everyday commands without a catalog dump", async () => {
    // Given / When
    const result = await runCli(["--help"]);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("COMMON");
    expect(result.stdout).toMatch(/^\s+start\s+Start the current Lando app\./m);
    expect(result.stdout).toMatch(/^\s+doctor\s+Run diagnostics/m);
    expect(result.stdout).toContain("USAGE");
    expect(result.stdout).toContain("Lando  ");
    expect(result.stdout).toContain(`${process.platform}-${process.arch}`);
    expect(result.stdout).not.toContain("meta:events:follow");
    expect(result.stdout).not.toContain("node-v");
    expect(result.stdout).not.toContain("TOPICS");
    expect(result.stdout).not.toContain("COMMANDS");
    expect(result.stdout).not.toContain("ALIASES");
  });

  // Completeness of every built-in id is dispatched by `help --all` (see help-dispatch.test.ts).
  test("Given the full catalog renderer, when the all page is drawn, then deferred built-ins appear", () => {
    // Given / When
    const help = renderHelpPage(allHelpPage(), { styled: false });

    // Then
    expect(help).toContain("events:follow");
    expect(help).toContain("meta:events:follow");
  });

  test("Given a registered command, when its help is requested, then catalog metadata and global flags render", async () => {
    // Given / When
    const result = await runCli(["meta:events:follow", "--help"]);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Follow the lifecycle event trace stream for diagnostics and e2e tests.");
    expect(result.stdout).toContain("meta:events:follow");
    expect(result.stdout).toContain("--format");
  });

  test.each(["app:pull", "pull"] as const)(
    "Given the registered pull command form %s, when help is requested, then canonical registry help renders",
    async (command) => {
      // Given / When
      const result = await runCli([command, "--help"]);

      // Then
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("app:pull");
    },
  );

  test("Given a deferred command, when help is requested, then its deferral status renders successfully", async () => {
    // Given / When
    const result = await runCli(["events", "--help"]);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("STATUS");
    expect(result.stdout).toContain(
      metaEventsFollowSpec.unavailable?.summary ?? "<missing deferral summary>",
    );
  });

  test("Given a bounded compatibility form, when help is requested, then it resolves to canonical command help", async () => {
    // Given / When
    const result = await runCli(["meta", "recipes", "list", "--help"]);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("meta:recipes:list");
  });

  test("Given the help command, when JSON format is requested, then a cli:help catalog envelope is emitted", async () => {
    // Given / When
    const result = await runCli(["help", "--format=json"]);
    const envelope: unknown = JSON.parse(result.stdout);

    // Then
    expect(result.exitCode).toBe(0);
    expect(envelope).toMatchObject({
      apiVersion: "v4",
      command: "cli:help",
      ok: true,
      result: {
        sections: {
          more: expect.arrayContaining([
            expect.objectContaining({ typeable: "lando help storage" }),
            expect.objectContaining({ typeable: "lando help agent" }),
          ]),
        },
      },
    });
    expect(
      (envelope as { result: { all: ReadonlyArray<{ source: string }> } }).result.all.filter(
        (row) => row.source === "built-in",
      ),
    ).toHaveLength(nonHiddenBuiltInCount);
    expect(
      (envelope as { result: { all: ReadonlyArray<{ source: string }> } }).result.all.every(
        (row) => row.source === "built-in" || row.source === "plugin",
      ),
    ).toBe(true);
  });

  test("Given the fast-path --help entry, when invoked without a help command, then output stays text", async () => {
    // Given / When
    const result = await runCli(["--help"]);

    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("COMMON");
    expect(result.stdout.trimStart().startsWith("{")).toBe(false);
  });
});

describe("native unknown-command failures", () => {
  test("names the workspace commands for an unknown one", async () => {
    const result = await runCli(["workspace:nope", "--format=json"]);
    const envelope: unknown = JSON.parse(result.stdout);

    expect(result.exitCode).toBe(2);
    expect(envelope).toMatchObject({
      command: "cli:unknown-command",
      ok: false,
      error: {
        _tag: "UnknownCommandError",
        commandToken: "workspace:nope",
        suggestions: [],
        remediation: expect.stringMatching(/reserved for Lando's workspace commands.*lando help workspace/),
      },
    });
  });

  test.each(["workspace", "worktree"])(
    "bare lando %s says that it isn't a command and names its help topic",
    async (topic) => {
      const result = await runCli([topic]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`"${topic}" isn't a command by itself.`);
      expect(result.stderr).toContain(`Run \`lando help ${topic}\` to list commands.`);
    },
  );

  test("Given a unique built-in suffix, when dispatched, then the canonical command is suggested without resolving the suffix", async () => {
    const result = await runCli(["includes:verify"]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("UnknownCommandError");
    expect(result.stderr).toContain('Unknown command "includes:verify".');
    expect(result.stderr).toContain("Run `lando app:includes:verify` instead.");
    expect(result.stderr).not.toContain("lando help --all");
  });

  test("Given a unique built-in suffix, when JSON is requested, then the tagged failure carries the suggestion", async () => {
    const result = await runCli(["includes:verify", "--format=json"]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      command: "cli:unknown-command",
      ok: false,
      error: {
        _tag: "UnknownCommandError",
        message: 'Unknown command "includes:verify".',
        commandToken: "includes:verify",
        remediation: "Run `lando app:includes:verify` instead.",
      },
    });
  });

  test("Given an ambiguous, absent, or deferred suffix, when searched, then no canonical command is suggested", () => {
    expect(suggestCommandForSuffix("config")).toBeUndefined();
    expect(suggestCommandForSuffix("does-not-exist")).toBeUndefined();
    expect(suggestCommandForSuffix("events:follow")).toBeUndefined();
  });

  test("Given control characters in a near suffix, when dispatched, then the generic diagnostic stays escaped", async () => {
    const result = await runCli(["config:lint\u001b[31m"]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("config:lint\\u001b[31m");
    expect(result.stderr).toContain("lando help --all");
    expect(result.stderr).not.toContain("lando app:config:lint");
    expect(result.stderr).not.toContain("\u001b");
  });

  test.each([
    ["plain unknown command", ["does-not-exist"]],
    ["unknown help target", ["does-not-exist", "--help"]],
    ["retired pull dispatcher alias", ["pull:app"]],
    ["retired share-list dispatcher alias", ["share:app:list"]],
    ["retired plugin trust dispatcher alias", ["plugin:trust-authoring-root"]],
    ["unsupported app space form", ["app", "unsupported"]],
    ["unsupported app lifecycle space form", ["app", "start"]],
    ["unsupported space form", ["apps", "list"]],
    ["unsupported meta space form", ["meta", "unsupported"]],
    ["unsupported global space form", ["global", "unsupported"]],
  ] as const)(
    "Given a %s, when dispatched, then a stack-free tagged failure is rendered",
    async (_name, argv) => {
      // Given / When
      const result = await runCli(argv);

      // Then
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("UnknownCommandError");
      expect(result.stderr).toContain(`Unknown command "${argv[0]}".`);
      expect(result.stderr).toContain("↳");
      expect(result.stderr).not.toMatch(STACK_OR_SOURCE_PATH);
    },
  );

  test("Given an unknown command, when dispatched, then remediation points at lando help --all", async () => {
    // Given / When
    const result = await runCli(["does-not-exist"]);

    // Then
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("lando help --all");
    // With nothing to suggest, no empty suggestions line is printed.
    expect(result.stderr).not.toContain("suggestions:");
  });

  test("Given a typo of a built-in, when dispatched, then the closest command is named without bug-report locations", async () => {
    // Given / When
    const result = await runCli(["strat"]);

    // Then
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Did you mean `lando start`?");
    expect(result.stderr).toContain("suggestions: start");
    expect(result.stderr).not.toContain("logsDir:");
    expect(result.stderr).not.toContain("cacheDir:");
  });

  test("Given a space-separated meta spelling, when JSON is requested, then the routable colon id is the closest command", async () => {
    // Given / When
    const result = await runCli(["meta", "version", "--format=json"]);

    // Then
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      command: "cli:unknown-command",
      error: { _tag: "UnknownCommandError", commandToken: "meta", suggestions: ["meta:version"] },
    });
  });

  test("Given an app context, when a typo of an app task is dispatched, then the task is suggested", async () => {
    // Given
    const fixture = await makeAppFixture();
    try {
      await writeFreshCache(fixture);

      // When
      const result = await runCli(["knwon", "--format=json"], { cwd: fixture.root, env: fixture.env });

      // Then
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        command: "cli:unknown-command",
        error: { _tag: "UnknownCommandError", commandToken: "knwon", suggestions: ["known"] },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  test("Given an app context and an unregistered share-list permutation, when dispatched, then the fresh index makes it an unknown command", async () => {
    // Given
    const fixture = await makeAppFixture();
    try {
      await writeFreshCache(fixture);

      // When
      const result = await runCli(["app:list:share"], { cwd: fixture.root, env: fixture.env });

      // Then
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("commandToken: app:list:share");
      expect(result.stderr).not.toContain("ToolingCommandUnavailableError");
    } finally {
      await fixture.cleanup();
    }
  });

  test.each(["app", "apps", "meta", "global", "plugin"] as const)(
    "Given an app context, when unsupported %s namespace syntax is dispatched, then unknown-command handling wins over dynamic tooling",
    async (head) => {
      // Given
      const fixture = await makeAppFixture();
      try {
        await writeFreshCache(fixture);

        // When
        const fixtureResult = await runCli([head, "unsupported"], { cwd: fixture.root, env: fixture.env });

        // Then
        expect(fixtureResult.exitCode).toBe(2);
        expect(fixtureResult.stderr).toContain("UnknownCommandError");
        expect(fixtureResult.stderr).not.toContain("ToolingCommandUnavailableError");
        expect(fixtureResult.stderr).not.toMatch(STACK_OR_SOURCE_PATH);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  test("Given an app context and an unknown tooling token with terminal controls, when dispatched, then unknown-command text is escaped", async () => {
    // Given
    const fixture = await makeAppFixture();
    const commandToken = "unknown-tooling\u001b[31m";
    try {
      await writeFreshCache(fixture);

      // When
      const result = await runCli([commandToken], { cwd: fixture.root, env: fixture.env });

      // Then
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("UnknownCommandError");
      expect(result.stderr).toContain("commandToken: unknown-tooling\\u001b[31m");
      expect(result.stderr).not.toContain("\u001b");
    } finally {
      await fixture.cleanup();
    }
  });

  test("Given an app context and an unknown tooling token with terminal controls, when JSON is requested, then the machine command stays raw without emitting raw controls", async () => {
    // Given
    const fixture = await makeAppFixture();
    const name = "unknown-tooling-json\u001b[31m";
    try {
      await writeFreshCache(fixture);

      // When
      const result = await runCli([name, "--format=json"], { cwd: fixture.root, env: fixture.env });
      const envelope: unknown = JSON.parse(result.stdout);

      // Then
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain("\u001b");
      expect(envelope).toMatchObject({
        command: "cli:unknown-command",
        ok: false,
        error: {
          _tag: "UnknownCommandError",
          commandToken: name,
          message: expect.stringContaining("unknown-tooling-json\\u001b[31m"),
        },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  test("Given a command token with terminal controls, when plain diagnostics render, then raw controls do not reach stderr", async () => {
    // Given
    const commandToken = "does-not-exist\u001b[31m";

    // When
    const result = await runCli([commandToken]);

    // Then
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("\\u001b[31m");
    expect(result.stderr).not.toContain("\u001b");
  });

  test("Given a command token with terminal controls, when real JSON diagnostics render, then typed fields remain raw and messages are escaped", async () => {
    // Given
    const commandToken = "does-not-exist\u001b[31m";

    // When
    const result = await runCli([commandToken, "--format=json"]);
    const encoded: unknown = JSON.parse(result.stdout);
    const typedError = unknownCommandError(commandToken);

    // Then
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("\u001b");
    expect(encoded).toMatchObject({
      command: "cli:unknown-command",
      ok: false,
      error: {
        _tag: "UnknownCommandError",
        message: 'Unknown command "does-not-exist\\u001b[31m".',
      },
    });
    expect(typedError.commandToken).toBe(commandToken);
  });

  test("Given JSON output, when an unknown command is dispatched, then a valid machine failure envelope renders", async () => {
    // Given / When
    const result = await runCli(["does-not-exist", "--format=json"]);
    const envelope: unknown = JSON.parse(result.stdout);

    // Then
    expect(result.exitCode).toBe(2);
    expect(envelope).toMatchObject({
      command: "cli:unknown-command",
      ok: false,
      error: { _tag: "UnknownCommandError" },
    });
    expect(result.stderr).toBe("");
  });
});

import { emptyToolingInput } from "../_support/tooling-input.ts";
