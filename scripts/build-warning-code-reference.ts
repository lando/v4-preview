#!/usr/bin/env bun
import { resolve } from "node:path";
import { COMMAND_WARNING_CODES, type CommandWarningDescriptor } from "@lando/sdk/schema";

const OUTPUT = resolve(import.meta.dirname, "../docs/reference/warning-codes.mdx");

const text = (value: string): string =>
  value.replace(/\s+/gu, " ").replace(/[&<>{}|`*_[\]\\"]/gu, (char) => `&#${char.charCodeAt(0)};`);

const code = (value: string): string => {
  const content = value.replaceAll("|", "\\|").replace(/\s+/gu, " ");
  const delimiter = "`".repeat(Math.max(0, ...(content.match(/`+/gu) ?? []).map((run) => run.length)) + 1);
  return `${delimiter} ${content} ${delimiter}`;
};

const prose = (value: string): string =>
  value
    .split(/(`[^`]+`)/u)
    .map((part, index) => (index % 2 === 1 ? code(part.slice(1, -1)) : text(part)))
    .join("");

export const renderWarningCodeReference = (
  table: Readonly<Record<string, CommandWarningDescriptor>> = COMMAND_WARNING_CODES,
): string => {
  const rows = Object.entries(table)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, descriptor]) => {
      const context = Object.entries(descriptor.context).map(
        ([key, meaning]) => `${code(key)}: ${prose(meaning)}`,
      );
      return `| <span id="${encodeURIComponent(id)}">${code(id)}</span> | ${prose(descriptor.summary)} | ${prose(descriptor.remediation)} | ${context.join("; ") || "No cataloged keys."} | ${code(descriptor.owner)} |`;
    });
  return [
    "---",
    "title: Warning codes",
    "description: Look up a Lando warning code to see when it occurs, what to do, and how to read its context.",
    "---",
    "",
    "{/* GENERATED FILE. Regenerate with `bun run codegen:warning-code-reference`. */}",
    "",
    "# Warning codes",
    "",
    "Look up the `code` from a command's `warnings` array. This table lists codes from Lando and its bundled plugins.",
    "",
    "| Code | When | What to do | Context keys | Raised by |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
};

if (import.meta.main) await Bun.write(OUTPUT, renderWarningCodeReference());
