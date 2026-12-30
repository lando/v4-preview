import { describe, expect, test } from "bun:test";

import { BUILT_IN_COMMAND_META, BUILT_IN_COMMAND_META_BY_ID } from "../../src/cli/built-in-command-meta.ts";
import { type CommandHelpSpec, commandHelpPage } from "../../src/cli/cli-help.ts";
import { builtInCommandNames } from "../../src/cli/cold-help.ts";
import { flagDefinitionsForCommand } from "../../src/cli/command-input.ts";
import {
  OPT_IN_RESULT_FORMATS,
  UNIVERSAL_RESULT_FORMATS,
  commandResultFormats,
  supportsResultFormat,
} from "../../src/cli/format-flags.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";
import { universalFormatFlagDefs } from "../../src/cli/spec/format-capabilities.ts";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";

/** Built-in help as dispatch renders it, with the names the command namespace gives the command. */
const renderHelp = (spec: CommandHelpSpec) =>
  renderHelpPage(commandHelpPage(spec, builtInCommandNames(spec.id)), { styled: false });

/**
 * Commands whose own render produces a table. Write-verb and prose-only
 * commands stay off this list even when they once defaulted `--format` to
 * `table`; advertising a format they do not emit is refused at the boundary.
 */
const TABLE_COMMANDS = [
  "app:config",
  "app:config:describe",
  "app:config:translate",
  "app:storage:list",
  "apps:list",
  "apps:scratch:list",
  "apps:workspace:list",
  "meta:config",
  "meta:global:config",
  "meta:global:config:describe",
  "meta:global:info",
  "meta:global:list",
  "meta:global:status",
  "meta:recipes:list",
] as const;

/** Commands that stream frames under `--format=json`, plus doctor's own report. */
const NDJSON_COMMANDS = [
  "app:exec",
  "app:logs",
  "app:rebuild",
  "app:ssh",
  "app:start",
  "app:storage:reset",
  "apps:scratch:logs",
  "apps:scratch:run",
  "meta:doctor",
  "meta:global:logs",
] as const;

const specForId = (id: string) => {
  const loaded = loadedBuiltIns.find((candidate) => candidate.spec.id === id);
  if (loaded === undefined) throw new Error(`No built-in command spec for ${id}`);
  return loaded.spec;
};

const metaFormatOptions = (id: string): ReadonlyArray<string> | undefined => {
  const meta = BUILT_IN_COMMAND_META_BY_ID[id];
  return meta === undefined ? undefined : flagDefinitionsForCommand(meta).format?.options;
};

describe("universal result-format advertisement", () => {
  test("only the formats the boundary honors for every command are universal", () => {
    expect([...UNIVERSAL_RESULT_FORMATS]).toEqual(["text", "json", "yaml"]);
    expect([...OPT_IN_RESULT_FORMATS]).toEqual(["table", "ndjson"]);
    expect(universalFormatFlagDefs.format.options).toEqual(["text", "json", "yaml"]);
  });

  test("a command declares nothing and gets exactly the universal set", () => {
    expect([...commandResultFormats(undefined)]).toEqual(["text", "json", "yaml"]);
    expect([...commandResultFormats({})]).toEqual(["text", "json", "yaml"]);
    expect(supportsResultFormat({}, "yaml")).toBe(true);
    expect(supportsResultFormat({}, "table")).toBe(false);
    expect(supportsResultFormat({}, "ndjson")).toBe(false);
  });

  test("an opt-in format extends the universal set rather than replacing it", () => {
    expect([...commandResultFormats({ rendersTable: true })]).toEqual(["text", "json", "yaml", "table"]);
    // advertisedFormats is the manifest-side pre-computed set
    expect(supportsResultFormat({ advertisedFormats: ["ndjson"] }, "ndjson")).toBe(true);
    expect(supportsResultFormat({ advertisedFormats: ["ndjson"] }, "table")).toBe(false);
  });

  test("a frame-streaming command offers ndjson without declaring it", () => {
    expect([...commandResultFormats({ streaming: {} })]).toEqual(["text", "json", "yaml", "ndjson"]);
    expect([...commandResultFormats({ streamingMode: "live" })]).toEqual(["text", "json", "yaml", "ndjson"]);
    expect([...commandResultFormats({ ndjsonReport: {} })]).toEqual(["text", "json", "yaml", "ndjson"]);
    // A per-input live mode alone does not stream frames for every input.
    expect(supportsResultFormat({ streamingMode: () => "live" }, "ndjson")).toBe(false);
  });
});

describe("per-command result-format capability", () => {
  test("exactly the commands that render a table declare it", () => {
    const declared = loadedBuiltIns
      .filter(
        ({ entry, spec }) =>
          spec.rendersTable === true &&
          entry.meta.unavailable === undefined &&
          entry.meta.embeddingExempt === undefined,
      )
      .map(({ spec }) => spec.id)
      .sort();
    expect(declared).toEqual([...TABLE_COMMANDS]);
  });

  test("exactly the frame-streaming commands and doctor's report offer ndjson", () => {
    const offered = loadedBuiltIns
      .filter(({ spec }) => supportsResultFormat(spec, "ndjson"))
      .map(({ spec }) => spec.id)
      .sort();
    expect(offered).toEqual([...NDJSON_COMMANDS]);
  });

  test("no spec carries a competing format option list of its own", () => {
    const offenders = loadedBuiltIns
      .filter(
        ({ spec }) =>
          (spec.flags as Readonly<Record<string, { readonly options?: readonly string[] }>> | undefined)
            ?.format?.options !== undefined,
      )
      .map(({ spec }) => spec.id);
    expect(offenders).toEqual([]);
  });
});

describe("compiled-mode argv definitions", () => {
  test("a command that implements neither opt-in format advertises neither", () => {
    expect(flagDefinitionsForCommand(specForId("meta:version")).format?.options).toEqual([
      "text",
      "json",
      "yaml",
    ]);
    expect(flagDefinitionsForCommand(specForId("app:info")).format?.options).toEqual([
      "text",
      "json",
      "yaml",
    ]);
    expect(flagDefinitionsForCommand(specForId("meta:recipes:validate")).format?.options).toEqual([
      "text",
      "json",
      "yaml",
    ]);
  });

  test("a table command advertises table on top of the universal set", () => {
    expect(flagDefinitionsForCommand(specForId("apps:list")).format?.options).toEqual([
      "text",
      "json",
      "yaml",
      "table",
    ]);
  });

  test("doctor advertises the ndjson stream it actually renders", () => {
    expect(flagDefinitionsForCommand(specForId("meta:doctor")).format?.options).toEqual([
      "text",
      "json",
      "yaml",
      "ndjson",
    ]);
  });
});

describe("pure built-in command metadata", () => {
  test("no command is offered a format it drops", () => {
    for (const meta of BUILT_IN_COMMAND_META) {
      const options = metaFormatOptions(meta.id);
      expect(options).toBeDefined();
      expect([...(options ?? [])]).toEqual([...commandResultFormats(meta)]);
    }
  });

  test("pure metadata offers exactly what each executable spec produces", () => {
    for (const { spec } of loadedBuiltIns) {
      expect(metaFormatOptions(spec.id)).toEqual([...commandResultFormats(spec)]);
    }
  });

  test("version drops table and ndjson; doctor and streaming commands keep ndjson", () => {
    expect(metaFormatOptions("meta:version")).toEqual(["text", "json", "yaml"]);
    expect(metaFormatOptions("app:logs")).toEqual(["text", "json", "yaml", "ndjson"]);
    expect(metaFormatOptions("meta:doctor")).toEqual(["text", "json", "yaml", "ndjson"]);
    expect(metaFormatOptions("apps:list")).toEqual(["text", "json", "yaml", "table"]);
    expect(metaFormatOptions("meta:recipes:validate")).toEqual(["text", "json", "yaml"]);
  });
});

describe("lando help", () => {
  test("names the formats the command supports, not the whole vocabulary", () => {
    const help = renderHelp(specForId("meta:version"));
    expect(help).toContain("--format (text, json, yaml)");
    expect(help).not.toContain("table");
    expect(help).not.toContain("ndjson");
  });

  test("names an opt-in format on the command that implements it", () => {
    expect(renderHelp(specForId("meta:doctor"))).toContain("--format (text, json, yaml, ndjson)");
    expect(renderHelp(specForId("apps:list"))).toContain("--format (text, json, yaml, table)");
    expect(renderHelp(specForId("app:exec"))).toContain("--format (text, json, yaml, ndjson)");
  });
});
