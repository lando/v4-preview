import { describe, expect, test } from "bun:test";

import { stripAnsi } from "@lando/renderer/console-layout";
import { renderAppConfigResult } from "../../../src/cli/commands/app-config.ts";
import { renderConfigWriteResult } from "../../_support/config-write-text.ts";

describe("config write rendering", () => {
  test("renders a preview with propagated paths and effective provenance, without a value trailer", () => {
    const receipt = {
      subcommand: "set",
      key: "k",
      filePath: "/app/.lando.yml",
      changed: true,
      dryRun: true,
      affectedPaths: ["copy"],
      effective: { kind: "shadowed", layer: "local", file: "/app/.lando.local.yml" },
    } as const;
    const piped = renderAppConfigResult(receipt);
    const panel = stripAnsi(
      renderAppConfigResult(receipt, "table", {
        mode: "lando",
        format: "text",
        columns: 100,
        isTTY: true,
        colorMode: "always",
      }),
    );
    for (const text of [piped, panel]) {
      for (const part of ["k", "copy", receipt.filePath, receipt.effective.file, "would override"])
        expect(text).toContain(part);
      expect(text).not.toMatch(/→| = |\[redacted\]/u);
    }
  });

  test.each([
    {
      subcommand: "set",
      dryRun: true,
      changed: true,
      expected: "/f: would set k (dry run).",
    },
    { subcommand: "set", dryRun: false, changed: true, expected: "/f: set k." },
    {
      subcommand: "set",
      dryRun: true,
      changed: false,
      expected: "/f: k was already set as requested (no change).",
    },
    {
      subcommand: "set",
      dryRun: false,
      changed: false,
      expected: "/f: k was already set as requested (no change).",
    },
    { subcommand: "unset", dryRun: true, changed: false, expected: "/f: k was not present (no change)." },
    { subcommand: "unset", dryRun: false, changed: false, expected: "/f: k was not present (no change)." },
    { subcommand: "unset", dryRun: true, changed: true, expected: "/f: would unset k (dry run)." },
    { subcommand: "unset", dryRun: false, changed: true, expected: "/f: unset k." },
    {
      subcommand: "edit",
      dryRun: true,
      changed: true,
      expected: "/f: would save edited Landofile (dry run).",
    },
    { subcommand: "edit", dryRun: false, changed: true, expected: "/f: saved edited Landofile." },
    {
      subcommand: "edit",
      dryRun: true,
      changed: false,
      expected: "/f: no edits made to Landofile (no change).",
    },
    {
      subcommand: "edit",
      dryRun: false,
      changed: false,
      expected: "/f: no edits made to Landofile (no change).",
    },
    { subcommand: "validate", dryRun: false, changed: false, expected: "/f: valid." },
    { subcommand: "view", dryRun: false, changed: false, expected: undefined },
  ])("renders $subcommand (dryRun=$dryRun, changed=$changed)", ({ expected, ...input }) => {
    // Given
    const options = { ...input, file: "/f", key: "k", editSavedLabel: "Landofile" };
    // When
    const result = renderConfigWriteResult(options);
    // Then
    expect(result).toBe(expected);
  });

  test.each([
    {
      dryRun: false,
      expected:
        "Merged your edits with changes made to /f while the editor was open.\n/f: saved edited Landofile.",
    },
    {
      dryRun: true,
      expected:
        "Would merge your edits with changes made to /f while the editor was open.\n/f: would save edited Landofile (dry run).",
    },
  ])("says a merged edit (dryRun=$dryRun) combined changes", ({ dryRun, expected }) => {
    // Given
    const input = {
      file: "/f",
      subcommand: "edit",
      changed: true,
      merged: true,
      dryRun,
      editSavedLabel: "Landofile",
    };
    // When
    const result = renderConfigWriteResult(input);
    // Then
    expect(result).toBe(expected);
  });

  test.each([
    { editSavedLabel: "config", expected: "/f: saved edited config." },
    { editSavedLabel: "global-app Landofile", expected: "/f: saved edited global-app Landofile." },
  ])("preserves the $editSavedLabel edit label", ({ editSavedLabel, expected }) => {
    // Given
    const input = { file: "/f", subcommand: "edit", editSavedLabel };
    // When
    const result = renderConfigWriteResult(input);
    // Then
    expect(result).toBe(expected);
  });

  test.each([
    { editSavedLabel: "config", expected: "/f: no edits made to config (no change)." },
    {
      editSavedLabel: "global-app Landofile",
      expected: "/f: no edits made to global-app Landofile (no change).",
    },
  ])("names the $editSavedLabel surface when the editor made no edits", ({ editSavedLabel, expected }) => {
    // Given
    const input = { file: "/f", subcommand: "edit", changed: false, editSavedLabel };
    // When
    const result = renderConfigWriteResult(input);
    // Then
    expect(result).toBe(expected);
  });
});
