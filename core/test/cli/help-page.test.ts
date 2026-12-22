import { describe, expect, test } from "bun:test";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { type NormalizedToolingFlag, ToolingInputRevision } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import { resolveBuiltInCommand } from "../../src/cli/built-in-command-registry.ts";
import { type ToolingHelpEntry, commandHelpPage, toolingHelpPage } from "../../src/cli/cli-help.ts";
import { allHelpPage, builtInCommandNames, rootHelpPage } from "../../src/cli/cold-help.ts";
import { redactedHelpPage } from "../../src/cli/help-catalog.ts";
import { printToolingHelp } from "../../src/cli/help-dispatch.ts";
import { type HelpPage, renderHelpPage } from "../../src/cli/help-page.ts";
import { DEFAULT_CLI_OUTPUT_SELECTION } from "../../src/cli/invocation-selections.ts";
import { pluginCommandHelpPage } from "../../src/cli/plugin-owned-command-input.ts";
import { canonicalResolution } from "../../src/cli/token-resolution.ts";
import { processInvocationDefaults } from "../../src/runtime/invocation-context.ts";

const SECRET = "hunter2";
const names = { primary: "login", extras: ["app:login"] };
const WIDTHS = [undefined, 100, 60, 40, 24] as const;

const page = (rows: HelpPage["sections"][number]["rows"], rest: Partial<HelpPage> = {}): HelpPage => ({
  usage: "lando demo",
  sections: [{ title: "FLAGS", rows }],
  footer: [],
  ...rest,
});
const draw = (input: HelpPage, width?: number, styled = false) => renderHelpPage(input, { styled, width });
const flagLines = (text: string) => text.split("\nFLAGS\n")[1]?.split("\n\n")[0]?.split("\n") ?? [];

type StringFlag = Extract<NormalizedToolingFlag, { readonly sensitive: false; readonly boolean: false }>;
type SwitchFlag = Extract<NormalizedToolingFlag, { readonly sensitive: false; readonly boolean: true }>;
const flag = (name: string, fields: Partial<StringFlag> = {}): StringFlag => ({
  name,
  boolean: false,
  required: false,
  sensitive: false,
  ...fields,
});
const switchFlag = (name: string, fields: Partial<SwitchFlag> = {}): SwitchFlag => ({
  name,
  boolean: true,
  required: false,
  sensitive: false,
  ...fields,
});

const task = (summary: string, flags: readonly NormalizedToolingFlag[]): ToolingHelpEntry => ({
  id: "app:login",
  summary,
  availability: {
    _tag: "Ready",
    input: {
      acceptsArguments: true,
      args: [],
      flags,
      revision: ToolingInputRevision.make("help-page"),
    },
  },
});

const pluginCommand = (summary: string, description = "Region."): ExecutableCommandSpec => ({
  id: "fx:login",
  summary,
  namespace: "fx",
  bootstrap: "plugins",
  flags: { region: { type: "string", description } },
  resultSchema: Schema.Void,
  run: () => Effect.void,
});

describe("layout", () => {
  const rows = [
    { term: "--region <value>", summary: "Region to log in to, as listed by the hosting account." },
    { term: "--yes, -y", summary: "Skip the question." },
    { term: "--approve-every-empty-directory <value>", summary: "Approve one empty directory." },
  ];

  test("a pipe gets one aligned line per row, and a long term does not move the column", () => {
    expect(flagLines(draw(page(rows)))).toEqual([
      "  --region <value>  Region to log in to, as listed by the hosting account.",
      "  --yes, -y         Skip the question.",
      "  --approve-every-empty-directory <value>  Approve one empty directory.",
    ]);
  });

  test("a terminal wraps at the description column", () => {
    expect(flagLines(draw(page(rows), 60))).toEqual([
      "  --region <value>  Region to log in to, as listed by the",
      "                    hosting account.",
      "  --yes, -y         Skip the question.",
      "  --approve-every-empty-directory <value>",
      "                    Approve one empty directory.",
    ]);
  });

  test.each([60, 80])("long flags leave two thirds of a %d-column terminal to the descriptions", (width) => {
    const summary = "Save approved documentation from an existing project without running a template.";
    const flags = [
      { term: `--${"x".repeat(width / 3)}`, summary },
      { term: "--yes, -y", summary },
    ];
    const line = flagLines(draw(page(flags), width)).find((text) => text.startsWith("  --yes, -y"));
    expect(line?.indexOf("Save")).toBeLessThanOrEqual(width / 3 + 4);
  });

  test("a narrow terminal puts each description under its term", () => {
    expect(flagLines(draw(page(rows.slice(0, 2)), 40))).toEqual([
      "  --region <value>",
      "    Region to log in to, as listed by",
      "    the hosting account.",
      "  --yes, -y",
      "    Skip the question.",
    ]);
  });

  test.each([60, 100])("no line of `lando create --help` is wider than %d columns", (width) => {
    const create = resolveBuiltInCommand("create");
    if (create === undefined) throw new Error("Missing built-in create");
    const text = draw(commandHelpPage(create.meta, builtInCommandNames(create.id)), width);
    expect(text.split("\n").filter((line) => Bun.stringWidth(line) > width)).toEqual([]);
    expect(text.replace(/\s+/gu, " ")).toContain(
      "Conflicts with --trust, --describe, --dry-run, and checkpoint",
    );
  });

  test("line breaks an author wrote do not split a row in a pipe", () => {
    expect(flagLines(draw(page([{ term: "--region", summary: "First.\nSecond." }])))).toEqual([
      "  --region  First. Second.",
    ]);
  });

  test("columns and wrapping count wide characters as two columns", () => {
    const wide = [
      { term: "日本", summary: "説明文は空白なしで続くので文字の間で折り返す。" },
      { term: "ab", summary: "Short." },
    ];
    expect(flagLines(draw(page(wide), 50))).toEqual([
      "  日本  説明文は空白なしで続くので文字の間で折り返",
      "        す。",
      "  ab    Short.",
    ]);
  });

  test.each([
    ["a URL", "https://docs.example.com/hosting/regions/list"],
    ["a flag", "--approve-every-single-empty-directory=yes"],
    ["a code span", "`lando login --region us --verbose --debug`"],
  ])("%s that fits on a line of its own is never broken", (_name, token) => {
    const lines = flagLines(
      draw(page([{ term: "--region <value>", summary: `Read ${token} before use.` }]), 54),
    );
    expect(lines.filter((line) => line.includes(token))).toHaveLength(1);
    expect(lines.filter((line) => Bun.stringWidth(line) > 54)).toEqual([]);
  });

  test("usage wraps between its bracketed groups", () => {
    expect(
      draw({ usage: "lando reset --service SERVICE [--path PATH] [--yes]", sections: [], footer: [] }, 44),
    ).toBe("USAGE\n  lando reset --service SERVICE\n    [--path PATH] [--yes]");
  });

  test.each(WIDTHS)("color changes no text at width %p", (width) => {
    const input = rootHelpPage();
    const styled = draw(input, width, true);
    expect(styled).toContain("\x1b[36m");
    expect(Bun.stripANSI(styled)).toBe(draw(input, width));
  });
});

test.each([undefined, 100])("at width %p only headings, asides, and footers are dim", (width) => {
  const input = page([{ term: "start", summary: "Start it.", aside: "app:start" }], {
    title: "Lando",
    summary: "About this page.",
    resolution: "lando demo runs app:demo.",
    footer: ["Global flags."],
    notices: ["Plugin commands unavailable."],
  });
  expect(draw(input, width, true).split("\n\n")).toEqual([
    "\x1b[1mLando\x1b[0m",
    "About this page.",
    "\x1b[2mlando demo runs app:demo.\x1b[0m",
    "\x1b[2mUSAGE\x1b[0m\n  \x1b[36mlando demo\x1b[0m",
    "\x1b[2mFLAGS\x1b[0m\n  \x1b[36mstart\x1b[0m  Start it. \x1b[2m(app:start)\x1b[0m",
    "\x1b[2mGlobal flags.\x1b[0m",
    "Plugin commands unavailable.",
  ]);
});

describe("flag spelling", () => {
  const tokens = (flags: readonly NormalizedToolingFlag[]) =>
    toolingHelpPage(task("Log in", flags), { names }).sections.find(({ title }) => title === "FLAGS")?.rows;

  test("a switch shows its false form only when plain --name is not enough", () => {
    expect(
      tokens([
        switchFlag("loud"),
        switchFlag("quiet", { default: false }),
        switchFlag("strict", { default: true }),
        switchFlag("agree", { required: true, alias: "a" }),
      ])?.map(({ term }) => term),
    ).toEqual(["--loud", "--quiet", "--strict[=true|false]", "--agree[=true|false], -a"]);
  });

  test("tasks, plugin commands, and built-ins put [flags] in usage exactly when they list flags", () => {
    const usages = (withFlags: boolean) => {
      const { flags, ...spec } = pluginCommand("Log in");
      return [
        toolingHelpPage(task("Log in", withFlags ? [flag("region")] : []), { names }),
        pluginCommandHelpPage(withFlags && flags !== undefined ? { ...spec, flags } : spec),
        commandHelpPage(
          {
            id: "app:login",
            summary: "Log in",
            ...(withFlags ? { flags: { web: { type: "boolean" } } } : {}),
          },
          names,
        ),
      ].map(({ usage }) => usage);
    };
    expect(usages(true)).toEqual(["lando login [flags]", "lando fx:login [flags]", "lando login [flags]"]);
    expect(usages(false)).toEqual(["lando login [args...]", "lando fx:login", "lando login"]);
  });
});

describe("redaction", () => {
  test.each(["password", "token"])("a flag named %s keeps its <value> placeholder", async (name) => {
    const input = toolingHelpPage(task("Log in", [flag(name, { alias: "p", description: "Account." })]), {
      names,
    });
    expect(flagLines(draw(await redactedHelpPage(input)))).toEqual([`  --${name}, -p <value>  Account.`]);
  });

  const leaky = {
    "a task summary": toolingHelpPage(task(`Log in with password=${SECRET} first`, []), { names }),
    "a flag description": toolingHelpPage(
      task("Log in", [flag("region", { description: `Send token=${SECRET} with it.` })]),
      { names },
    ),
    "a flag default": toolingHelpPage(task("Log in", [flag("query", { default: `token=${SECRET}` })]), {
      names,
    }),
    "a flag choice": toolingHelpPage(
      task("Log in", [flag("query", { choices: ["none", `api_key=${SECRET}`] })]),
      { names },
    ),
    "a later line of a description": toolingHelpPage(
      task("Log in", [flag("region", { description: `Region.\npassword: ${SECRET}` })]),
      { names },
    ),
    "a value whose name and value carry color codes": toolingHelpPage(
      task("Log in", [
        flag("region", { description: `Send pass\x1b[1mword\x1b[0m=\x1b[31m${SECRET}\x1b[0m with it.` }),
      ]),
      { names },
    ),
    "a quoted value that crosses a wrap point": toolingHelpPage(
      task("Log in", [
        flag("region", { description: `Send password="one two three four ${SECRET} five six" with it.` }),
      ]),
      { names },
    ),
    "a plugin command summary": pluginCommandHelpPage(pluginCommand(`Log in with token=${SECRET} first`)),
    "a plugin flag description": pluginCommandHelpPage(pluginCommand("Log in", `Send token=${SECRET}.`)),
    "a plugin row in help --all": allHelpPage({
      pluginRows: [
        { canonicalId: "fx:login", primary: "fx:login", extras: [], summary: `Log in with token=${SECRET}` },
      ],
    }),
    "a task row in root help": rootHelpPage({
      thisAppRows: [
        { canonicalId: "app:login", primary: "login", extras: [], summary: `Log in with token=${SECRET}` },
      ],
    }),
    "a plugin notice": allHelpPage({ pluginNotice: `Plugin commands unavailable: token=${SECRET}` }),
  };

  test.each(Object.entries(leaky))("masks a secret in %s at every width", async (_name, input) => {
    expect(draw(input)).toContain(SECRET);
    const redacted = await redactedHelpPage(input);
    for (const width of WIDTHS) {
      const plain = draw(redacted, width);
      expect(plain).not.toContain(SECRET);
      expect(plain).toContain("[redacted]");
      expect(Bun.stripANSI(draw(redacted, width, true))).toBe(plain);
    }
  });

  test("a description that starts with a secret-like label is prose, not a YAML value", async () => {
    const input = toolingHelpPage(
      task("Log in", [flag("user", { description: "Password: ask your team." })]),
      { names },
    );
    expect(flagLines(draw(await redactedHelpPage(input)))).toEqual([
      "  --user <value>  Password: ask your team.",
    ]);
  });
});

test.each([
  { stdoutIsTTY: true, wrapped: true },
  { stdoutIsTTY: false, wrapped: false },
])(
  "dispatched task help wraps only on a terminal (terminal: $stdoutIsTTY)",
  async ({ stdoutIsTTY, wrapped }) => {
    const io = createBufferedRendererIO({ stdoutIsTTY, stdoutColumns: 60 });
    await printToolingHelp(
      task("Log in", [
        flag("region", {
          description: `Send password="one two three four ${SECRET}" to the nearest region.`,
        }),
      ]),
      { names, resolution: canonicalResolution("app:login") },
      { ...processInvocationDefaults, io },
      DEFAULT_CLI_OUTPUT_SELECTION,
    );
    const lines = flagLines(Bun.stripANSI(io.stdout().trimEnd()));
    expect(lines.length > 1).toBe(wrapped);
    expect(lines.map((line) => line.trim()).join(" ")).toBe(
      "--region <value>  Send password=[redacted] to the nearest region.",
    );
  },
);
