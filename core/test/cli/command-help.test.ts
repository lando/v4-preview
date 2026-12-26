import { describe, expect, test } from "bun:test";
import { ToolingInputRevision } from "@lando/sdk/schema";

import { resolveBuiltInCommand } from "../../src/cli/built-in-command-registry.ts";
import {
  type CommandHelpSpec,
  type ToolingHelpEntry,
  commandHelpPage,
  toolingHelpPage,
} from "../../src/cli/cli-help.ts";
import { builtInCommandNames } from "../../src/cli/cold-help.ts";
import { commandStructureExample } from "../../src/cli/command-input.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";
import { helpColorMode, shouldStyleHelp } from "../../src/cli/help-style.ts";
import { Flags } from "../../src/cli/spec/metadata.ts";

/** Built-in help as dispatch renders it, with the names the command namespace gives the command. */
const renderHelp = (spec: CommandHelpSpec, layout = { styled: false }) =>
  renderHelpPage(commandHelpPage(spec, builtInCommandNames(spec.id)), layout);

/** Help for a task reached by its own name and its canonical id. */
const renderTask = (entry: ToolingHelpEntry) =>
  renderHelpPage(
    toolingHelpPage(entry, { names: { primary: entry.id.slice("app:".length), extras: [entry.id] } }),
    { styled: false },
  );

const requireBuiltIn = (token: string) => {
  const entry = resolveBuiltInCommand(token);
  if (entry === undefined) throw new Error(`expected built-in command ${token}`);
  return entry.meta;
};

const sectionBody = (text: string, heading: string): string => {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === heading);
  if (start === -1) return "";
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.length === 0 && body.length > 0) break;
    if (line.length > 0 && line === line.toUpperCase() && !line.startsWith(" ")) break;
    body.push(line);
  }
  return body.join("\n");
};

const flagRows = (text: string): ReadonlyArray<string> =>
  sectionBody(text, "FLAGS")
    .split("\n")
    .map((line) => line.trim().replace(/ {2,}/u, "  "))
    .filter((line) => line.startsWith("--"));

describe("command help page", () => {
  test("renders value syntax, aliases, descriptions, and descriptionless choices from flag metadata", () => {
    const help = renderHelp({
      id: "app:example",
      summary: "Example command.",
      flags: {
        enabled: Flags.boolean({ char: "e", description: "Enable processing." }),
        count: Flags.integer({ description: "Number of results." }),
        target: Flags.string({ char: "t", description: "Target name." }),
        mode: Flags.string({ options: ["local", "remote"] }),
        label: Flags.string({ multiple: true, description: "Repeat for each label." }),
      },
    });

    expect(flagRows(help)).toEqual([
      "--count <integer>  Number of results.",
      "--enabled, -e  Enable processing.",
      "--label <value>  Repeat for each label.",
      "--mode <value>  (local, remote)",
      "--target, -t <value>  Target name.",
    ]);
    expect(help).toContain("--json [fields]");
    expect(help).not.toContain("--json <value>");
  });

  test("advertises the registered logs flag types and aliases", () => {
    const help = renderHelp(requireBuiltIn("logs"));
    const rows = flagRows(help);

    expect(rows).toContain("--follow, -f  Stream new log lines until interrupted.");
    expect(rows).toContain("--service, -s <value>  Filter logs to a specific planned service (repeatable).");
    expect(rows).toContain("--timestamps, -t  Show each line's timestamp in text output.");
    expect(rows).toContain("--tail <integer>  Show last N lines per service.");
    expect(rows).toContain(
      "--since <value>  Only show logs since a duration (e.g. 30s, 15m, 2h) or an RFC3339 timestamp.",
    );
  });

  test("advertises the attached bind syntax for scratch", () => {
    const help = renderHelp(requireBuiltIn("apps:scratch:start"));

    expect(flagRows(help).map((row) => row.split(" ")[0])).toContain("--mount-cwd=<container-path>");
  });

  test("omits the $ prefix from USAGE when rendering start", () => {
    // Given the registered start command
    const entry = requireBuiltIn("start");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then the usage line is a typeable invocation without a shell prompt
    expect(help).toContain("lando start");
    expect(help).not.toContain("$ lando");
    expect(typeof help).toBe("string");
  });

  test("commandStructureExample uses the typeable usage shape", () => {
    expect(commandStructureExample("app:shell")).toBe("lando shell [--service SERVICE]");
    expect(commandStructureExample("app:exec")).toBe(
      "lando exec [--service SERVICE | SERVICE] -- [COMMAND...]",
    );
    expect(commandStructureExample("app:start")).toBe(
      "lando start [--service SERVICE] [--no-snapshot] [--restore-point ID] [--park] [--dry-run] [--web]",
    );
    expect(commandStructureExample("app:restart")).toBe(
      "lando restart [--service SERVICE] [--no-snapshot] [--restore-point ID] [--dry-run]",
    );
    expect(commandStructureExample("app:stop")).toBe("lando stop [--service SERVICE]");
  });

  test("exec declares an explicit keyboard attach and its opt-out", () => {
    // Given
    const entry = requireBuiltIn("app:exec");

    // When
    const interactive = entry.flags?.interactive;
    const noInteractive = entry.flags?.["no-interactive"];

    // Then `-i` stays an explicit attach, and the terminal default has its own opt-out.
    expect(interactive).toMatchObject({ type: "boolean", char: "i" });
    expect(noInteractive).toMatchObject({ type: "boolean" });
  });

  test("uses the typeable name in USAGE instead of the canonical id", () => {
    // Given app:start, whose typeable name is start
    const entry = requireBuiltIn("app:start");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then USAGE names the alias you type
    expect(sectionBody(help, "USAGE")).toContain("lando start");
    expect(sectionBody(help, "USAGE")).not.toContain("app:start");
  });

  test.each(["lint", "explain", "translate", "migrate"])(
    "renders app:config:%s by its canonical id, with no bare config alias",
    (verb) => {
      // Given
      const entry = requireBuiltIn(`app:config:${verb}`);

      // When
      const help = renderHelp(entry);

      // Then
      expect(sectionBody(help, "USAGE")).toContain(`lando app:config:${verb}`);
      expect(help).not.toMatch(new RegExp(`(?<!app:)config:${verb}`, "u"));
    },
  );

  test("lists only extra names under ALIASES", () => {
    // Given start, whose primary typeable name is already in USAGE
    const entry = requireBuiltIn("start");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then ALIASES does not repeat the USAGE name
    const aliases = sectionBody(help, "ALIASES")
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    expect(aliases).toContain("app:start");
    expect(aliases).not.toContain("start");
  });

  test("omits universal format and json flags from FLAGS rows", () => {
    // Given plugin:add, which has command-specific flags plus injected universals
    const entry = requireBuiltIn("plugin:add");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then FLAGS lists command flags only
    const rows = flagRows(help);
    expect(rows.some((row) => row.startsWith("--trust"))).toBe(true);
    expect(rows.some((row) => row.startsWith("--format"))).toBe(false);
    expect(rows.some((row) => row.startsWith("--json"))).toBe(false);
    expect(rows.some((row) => row.startsWith("--jq"))).toBe(false);
    expect(rows.some((row) => row.startsWith("--debug"))).toBe(false);
    expect(rows.some((row) => row.startsWith("--log-level"))).toBe(false);
  });

  test("appends the global-flags footer on every command page", () => {
    // Given a command with no command-specific flags
    const entry = requireBuiltIn("start");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then the locked footer lists every Lando flag and this command's formats.
    // app:start streams, so it advertises ndjson.
    const footer = help.split("\n").at(-1) ?? "";
    for (const token of [
      "--format (text, json, yaml, ndjson)",
      "--json [fields]",
      "--jq",
      "--renderer",
      "--color",
      "--verbose",
      "--log-level",
      "--debug",
      "--trace",
    ]) {
      expect(footer).toContain(token);
    }
  });

  test("the footer names the command-tail placement for exec", () => {
    // Given the strict-false exec command, which owns its command tail
    const entry = requireBuiltIn("exec");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then the footer's example places Lando's flags before the command to run
    expect(help).toContain("lando exec --format=json <command>");
  });

  test("the footer names the before-the-name placement for a passthrough command", () => {
    // Given meta:bun, which owns every token after its name
    const entry = requireBuiltIn("bun");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then the footer's example places Lando's flags only before the command name
    expect(help).toContain("lando --format=json bun <args...>");
  });

  test("a reserved spelling a command authors gets no placement line", () => {
    // Given logs, which authors --tail; Lando's own --tail is reserved, not a feature
    const help = renderHelp(requireBuiltIn("logs"));

    // Then help lists the flag and emits no placement example for a Lando flag
    expect(help).toContain("--tail <integer>");
    expect(help).not.toContain("as in `lando");
  });

  test("the footer omits the shared-spelling line when nothing is shared", () => {
    // Given info, which authors no Lando spelling
    const help = renderHelp(requireBuiltIn("info"));

    // Then no command-owned line appears
    expect(help).not.toContain("as in `lando");
  });

  test("renders spec.examples when the command declares them", () => {
    // Given a command help source that includes examples
    const entry: CommandHelpSpec = {
      id: "app:example",
      summary: "Example command.",
      examples: ["lando example --watch", "lando example ./src"] as const,
    };

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then each example appears under EXAMPLES
    const examples = sectionBody(help, "EXAMPLES");
    expect(examples).toContain("lando example --watch");
    expect(examples).toContain("lando example ./src");
  });

  test("exec USAGE shows optional service then command argv", () => {
    // Given the registered exec command
    const entry = requireBuiltIn("exec");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then USAGE and EXAMPLES document positional service plus `--`
    expect(sectionBody(help, "USAGE")).toContain("lando exec [--service SERVICE | SERVICE] -- [COMMAND...]");
    const examples = sectionBody(help, "EXAMPLES");
    expect(examples).toContain("lando exec -- echo hello");
    expect(examples).toContain("lando exec appserver -- echo hello");
  });

  test("keeps the deferred STATUS block", () => {
    // Given a deferred built-in
    const entry = requireBuiltIn("meta:events:follow");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then STATUS carries the deferral summary
    const summary = entry.unavailable?.summary;
    if (summary === undefined) throw new Error("expected meta:events:follow to carry a deferral plan");
    expect(sectionBody(help, "STATUS")).toContain(summary);
  });

  test("omits STATUS when the command is implemented", () => {
    // Given an implemented command
    const entry = requireBuiltIn("start");

    // When per-command help is rendered
    const help = renderHelp(entry);

    // Then there is no STATUS heading
    expect(help).not.toContain("\nSTATUS\n");
    expect(help.startsWith("STATUS\n")).toBe(false);
  });
});

const rawToolingInput = {
  acceptsArguments: true,
  flags: [],
  args: [],
  revision: ToolingInputRevision.make("raw-help-fixture"),
};

describe("tooling help page", () => {
  test("renders summary, typeable usage, extras, and service when present", () => {
    // Given a cache-shaped tooling entry with a service
    const entry = {
      id: "app:greet",
      summary: "Echo hello",
      hidden: false,
      availability: {
        _tag: "Ready" as const,
        input: rawToolingInput,
        runs: {
          kind: "commands",
          steps: 1,
          targets: [{ kind: "service", name: "appserver" }],
          program: "echo",
        },
      },
    } satisfies ToolingHelpEntry;

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then the page uses the typeable name and names the service
    expect(help).toContain("Echo hello");
    expect(help).toContain("lando greet [args...]");
    expect(help).not.toContain("$ lando");
    expect(sectionBody(help, "ALIASES")).toContain("app:greet");
    expect(help).toContain("Runs `echo` in appserver.");
    expect(typeof help).toBe("string");
  });

  test("omits the service line when the cache entry has no service", () => {
    // Given a tooling entry without a service
    const entry = {
      id: "app:greet",
      summary: "Echo hello",
      availability: { _tag: "Ready" as const, input: rawToolingInput },
    };

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then the service sentence is absent
    expect(help).not.toContain("Runs in service");
  });

  test("renders FLAGS with name, alias, description, default, and choices when input is present", () => {
    // Given a tooling entry that declares a valued flag
    const entry = {
      id: "app:deploy",
      summary: "Deploy the app",
      availability: {
        _tag: "Ready" as const,
        input: {
          acceptsArguments: true,
          revision: ToolingInputRevision.make("help-fixture"),
          flags: [
            {
              name: "env",
              alias: "e",
              boolean: false,
              sensitive: false,
              choices: ["dev", "prod"] as const,
              default: "dev",
              required: false,
              description: "Target environment",
            },
          ],
          args: [],
        },
      },
    } satisfies ToolingHelpEntry;

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then FLAGS lists the flag token, alias, description, default, and choices
    const rows = flagRows(help);
    expect(rows.some((row) => row.startsWith("--env, -e <value>"))).toBe(true);
    expect(rows.some((row) => row.includes("Target environment"))).toBe(true);
    expect(rows.some((row) => row.includes("[default: dev]"))).toBe(true);
    expect(rows.some((row) => row.includes("(dev, prod)"))).toBe(true);
  });

  test("renders a boolean flag without a value placeholder", () => {
    // Given a tooling entry that declares a boolean flag
    const entry = {
      id: "app:deploy",
      summary: "Deploy the app",
      availability: {
        _tag: "Ready" as const,
        input: {
          acceptsArguments: true,
          revision: ToolingInputRevision.make("help-fixture"),
          flags: [
            {
              name: "verbose",
              alias: "v",
              boolean: true,
              sensitive: false,
              required: false,
              description: "Verbose output",
            },
          ],
          args: [],
        },
      },
    };

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then the boolean flag token has no value placeholder
    const row = flagRows(help).find((line) => line.startsWith("--verbose"));
    expect(row).toBeDefined();
    expect(row).toContain("--verbose, -v  Verbose output");
    expect(row).not.toContain("--verbose=");
    expect(row).not.toContain("<verbose>");
    expect(row).not.toContain(" VERBOSE");
  });

  test("renders a required marker for a required flag", () => {
    // Given a tooling entry that declares a required flag
    const entry = {
      id: "app:deploy",
      summary: "Deploy the app",
      availability: {
        _tag: "Ready" as const,
        input: {
          acceptsArguments: true,
          revision: ToolingInputRevision.make("help-fixture"),
          flags: [
            {
              name: "name",
              boolean: false,
              sensitive: false,
              required: true,
              description: "Release name",
            },
          ],
          args: [],
        },
      },
    };

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then the FLAGS row carries the required marker
    const row = flagRows(help).find((line) => line.startsWith("--name"));
    expect(row).toBeDefined();
    expect(row).toContain("[required]");
  });

  test("renders ARGUMENTS in declared order with choices and required marker", () => {
    // Given a tooling entry that declares positionals already sorted by order
    const entry = {
      id: "app:deploy",
      summary: "Deploy the app",
      availability: {
        _tag: "Ready" as const,
        input: {
          acceptsArguments: true,
          revision: ToolingInputRevision.make("help-fixture"),
          flags: [],
          args: [
            {
              name: "target",
              order: 0,
              sensitive: false,
              choices: ["local", "remote"] as const,
              required: true,
              description: "Where to deploy",
            },
            {
              name: "tag",
              order: 1,
              sensitive: false,
              required: false,
              default: "latest",
              description: "Image tag",
            },
          ],
        },
      },
    } satisfies ToolingHelpEntry;

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then ARGUMENTS lists them in order with choices and the required marker
    const body = sectionBody(help, "ARGUMENTS");
    const targetIndex = body.indexOf("target");
    const tagIndex = body.indexOf("tag");
    expect(targetIndex).toBeGreaterThanOrEqual(0);
    expect(tagIndex).toBeGreaterThan(targetIndex);
    expect(body).toContain("(local, remote)");
    expect(body).toContain("[required]");
    expect(body).toContain("[default: latest]");
  });

  test("names declared positionals in USAGE when input is present", () => {
    // Given a tooling entry with flags and named args
    const entry = {
      id: "app:deploy",
      summary: "Deploy the app",
      availability: {
        _tag: "Ready" as const,
        input: {
          acceptsArguments: true,
          revision: ToolingInputRevision.make("help-fixture"),
          flags: [{ name: "env", boolean: false, required: false, sensitive: false }],
          args: [
            { name: "target", order: 0, required: true, sensitive: false },
            { name: "tag", order: 1, required: false, sensitive: false },
          ],
        },
      },
    };

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then USAGE names the positionals instead of a generic args placeholder
    expect(sectionBody(help, "USAGE")).toContain("lando deploy [flags] <TARGET> [TAG]");
    expect(sectionBody(help, "USAGE")).not.toContain("[args...]");
  });

  test("omits FLAGS and ARGUMENTS for an empty declaration", () => {
    const entry = {
      id: "app:greet",
      summary: "Echo hello",
      availability: { _tag: "Ready" as const, input: rawToolingInput, service: "appserver" },
    };

    // When tooling help is rendered
    const help = renderTask(entry);

    // Then the page matches today's shape with no FLAGS or ARGUMENTS sections
    expect(help).not.toContain("\nFLAGS\n");
    expect(help).not.toContain("\nARGUMENTS\n");
    expect(help).toContain("lando greet [args...]");
  });
});

describe("command help color", () => {
  test("includes SGR when style is forced on", () => {
    // Given start help with style forced
    const entry = requireBuiltIn("start");

    // When the helper renders a styled page
    const help = renderHelp(entry, { styled: true });

    // Then the returned string carries CSI bytes around headings or tokens
    expect(help).toContain("\x1b[");
    expect(typeof help).toBe("string");
  });

  test("omits SGR when style is off", () => {
    // Given start help with style forced off
    const entry = requireBuiltIn("start");

    // When the helper renders an unstyled page
    const help = renderHelp(entry, { styled: false });

    // Then the page is plain text
    expect(help).not.toContain("\x1b[");
  });

  test("follows shouldStyleHelp for NO_COLOR", () => {
    // Given the same style gate the helpers must honor
    const styled = shouldStyleHelp({
      isTTY: true,
      colorMode: helpColorMode({ NO_COLOR: "1" }),
      rendererMode: "lando",
    });

    // When command help uses that decision
    const help = renderHelp(requireBuiltIn("start"), { styled });

    // Then NO_COLOR suppresses CSI
    expect(styled).toBe(false);
    expect(help).not.toContain("\x1b[");
  });
});

describe("tooling ownership hints", () => {
  const declaring = (
    id: string,
    flags: ReadonlyArray<{ readonly name: string; readonly alias?: string; readonly boolean: boolean }>,
  ) =>
    ({
      id,
      summary: "Hint fixture",
      availability: {
        _tag: "Ready" as const,
        input: {
          acceptsArguments: true,
          revision: ToolingInputRevision.make("hint-fixture"),
          flags: flags.map((flag) => ({ ...flag, required: false, sensitive: false })),
          args: [],
        },
      },
    }) satisfies ToolingHelpEntry;

  test("a wrapper's hint shows where Lando's flags go and how to reach this page", () => {
    const help = renderTask({
      id: "app:wrap",
      summary: "Wrap a CLI",
      availability: { _tag: "Ready" as const, input: rawToolingInput, wrapper: true },
    });
    expect(help).toContain("`lando --verbose wrap`");
    expect(help).toContain("`lando help wrap`");
  });

  test("a declared flag Lando also has gets the before-the-name placement", () => {
    const help = renderTask(declaring("app:build", [{ name: "verbose", boolean: true }]));
    expect(help.match(/`[^`]+`/g)).toEqual(["`--verbose`", "`build`", "`lando --verbose build`"]);
  });

  test("the placement example gives a value-taking Lando flag a value", () => {
    const help = renderTask(
      declaring("app:report", [
        { name: "format", boolean: false },
        { name: "jobs", alias: "j", boolean: false },
      ]),
    );
    expect(help.match(/`[^`]+`/g)).toEqual([
      "`--format`",
      "`-j`",
      "`report`",
      "`lando --format=<value> report`",
    ]);
  });

  test("a reserved renderer flag and an unrelated flag get no placement hint", () => {
    const help = renderTask(
      declaring("app:follow", [
        { name: "tail", boolean: true },
        { name: "loud", boolean: true },
      ]),
    );
    expect(help.match(/`[^`]+`/g) ?? []).toEqual([]);
  });
});

test("command help distinguishes flag tokens from their descriptions without changing plain text", () => {
  const spec = {
    id: "demo",
    summary: "Show a preview.",
    flags: { brief: { type: "boolean", char: "b", description: "Use one line." } },
  } as const;
  const names = { primary: "demo", extras: [] };
  const page = commandHelpPage(spec, names);
  const styled = renderHelpPage(page, { styled: true });
  expect(styled).toContain("\x1b[2mFLAGS\x1b[0m");
  expect(styled).toContain("\x1b[36m--brief, -b\x1b[0m  Use one line.\n");
  expect(Bun.stripANSI(styled)).toBe(renderHelpPage(page, { styled: false }));
});
