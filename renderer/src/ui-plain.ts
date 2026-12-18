/**
 * Undecorated plain-text renderer for `@lando/sdk/ui` documents.
 *
 * Emits clean, script-friendly text with zero ANSI escapes, rail glyphs, or
 * OSC 8 hyperlinks for `--renderer=plain`, non-TTY streams, and CI.
 */

import type {
  UiBlock,
  UiCalloutBlock,
  UiDiffBlock,
  UiDiffKind,
  UiDocument,
  UiKvBlock,
  UiListBlock,
  UiRowsBlock,
  UiSection,
  UiTableBlock,
  UiTableCell,
} from "@lando/sdk/ui";
import { displayWidth, padEndToWidth } from "./console-layout.ts";

const cellText = (cell: UiTableCell): string => (typeof cell === "string" ? cell : cell.text);

const formatRowsPlain = (block: UiRowsBlock): ReadonlyArray<string> => {
  if (block.rows.length === 0) return [block.empty ?? "(none)"];
  const lines: string[] = [];
  for (const row of block.rows) {
    lines.push(row.value === undefined || row.value.length === 0 ? row.label : `${row.label}: ${row.value}`);
    for (const field of row.fields ?? []) lines.push(`  ${field.label}: ${field.value}`);
    if (row.detail !== undefined) lines.push(`  ${row.detail}`);
    if (row.remedy !== undefined) lines.push(`  ${row.remedy}`);
  }
  return lines;
};

const formatTablePlain = (block: UiTableBlock): ReadonlyArray<string> => {
  if (block.rows.length === 0) return [block.empty ?? "(none)"];
  if (block.columns.length === 0) return [];
  const header = block.columns.map((column) => column.label);
  const rows = block.rows.map((row) => block.columns.map((_, index) => cellText(row[index] ?? "")));
  const widths = header.map((label, colIndex) =>
    Math.max(displayWidth(label), ...rows.map((row) => displayWidth(row[colIndex] ?? ""))),
  );
  const formatLine = (cells: ReadonlyArray<string>): string =>
    cells
      .map((cell, index) => {
        const align = block.columns[index]?.align;
        if (index === cells.length - 1 && align !== "right") return cell;
        const pad = " ".repeat(Math.max(0, (widths[index] ?? 0) - displayWidth(cell)));
        return align === "right" ? `${pad}${cell}` : padEndToWidth(cell, widths[index] ?? 0);
      })
      .join("  ");
  return [formatLine(header), ...rows.map(formatLine)];
};

const formatKvPlain = (block: UiKvBlock): ReadonlyArray<string> => {
  if (block.items.length === 0) return [block.empty ?? "(none)"];
  const lines: string[] = [];
  for (const item of block.items) {
    lines.push(`${item.label}: ${item.value}`);
    if (item.detail !== undefined) lines.push(`  ${item.detail}`);
    if (item.remedy !== undefined) lines.push(`  ${item.remedy}`);
  }
  return lines;
};

const formatListPlain = (block: UiListBlock): ReadonlyArray<string> => {
  if (block.items.length === 0) return [block.empty ?? "(none)"];
  const prefix = block.style === "bullet" ? "- " : "";
  const lines: string[] = [];
  for (const raw of block.items) {
    const item = typeof raw === "string" ? { text: raw } : raw;
    lines.push(`${prefix}${item.text}`);
    if (item.detail !== undefined) lines.push(`  ${item.detail}`);
    if (item.remedy !== undefined) lines.push(`  ${item.remedy}`);
  }
  return lines;
};

const DIFF_PREFIX: Readonly<Record<UiDiffKind, string>> = {
  add: "+ ",
  change: "~ ",
  remove: "- ",
  unchanged: "  ",
};

const formatDiffPlain = (block: UiDiffBlock): ReadonlyArray<string> => {
  if (block.entries.length === 0) return [block.empty ?? "(none)"];
  const lines: string[] = [];
  for (const entry of block.entries) {
    const change =
      entry.before !== undefined && entry.after !== undefined
        ? `: ${entry.before} -> ${entry.after}`
        : entry.after !== undefined
          ? ` = ${entry.after}`
          : entry.before !== undefined
            ? ` (was ${entry.before})`
            : "";
    lines.push(`${DIFF_PREFIX[entry.kind]}${entry.path}${change}`);
    if (entry.detail !== undefined) lines.push(`  ${entry.detail}`);
  }
  return lines;
};

const formatCalloutPlain = (block: UiCalloutBlock): ReadonlyArray<string> => {
  const lines = [block.title === undefined ? block.body : `${block.title}: ${block.body}`];
  if (block.remedy !== undefined) lines.push(`  ${block.remedy}`);
  return lines;
};

const formatBlockPlain = (block: UiBlock): ReadonlyArray<string> => {
  switch (block._tag) {
    case "rows":
      return formatRowsPlain(block);
    case "table":
      return formatTablePlain(block);
    case "kv":
      return formatKvPlain(block);
    case "list":
      return formatListPlain(block);
    case "text":
      return [block.text];
    case "code":
      return block.content.split(/\r\n|\r|\n/u);
    case "diff":
      return formatDiffPlain(block);
    case "callout":
      return formatCalloutPlain(block);
    default:
      return block satisfies never;
  }
};

const formatSectionPlain = (section: UiSection): ReadonlyArray<string> => {
  const lines: string[] = [`${section.title}:`];
  if (section.blocks.length === 0) {
    lines.push("  (none)");
    return lines;
  }
  for (const block of section.blocks) {
    for (const line of formatBlockPlain(block)) lines.push(`  ${line}`);
  }
  return lines;
};

export const formatPreparedPlainDocument = (doc: UiDocument): string => {
  const groups: Array<ReadonlyArray<string>> = [];
  const header = [doc.title, ...(doc.subtitle === undefined ? [] : [doc.subtitle])];
  groups.push(header);

  for (const block of doc.blocks ?? []) {
    const lines = formatBlockPlain(block);
    if (lines.length > 0) groups.push(lines);
  }

  for (const section of doc.sections ?? []) {
    groups.push(formatSectionPlain(section));
  }

  if (doc.nextSteps !== undefined && doc.nextSteps.length > 0) {
    groups.push(["Next:", ...doc.nextSteps.map((step) => `  ${step}`)]);
  }

  if (doc.footer !== undefined && doc.footer.length > 0) {
    groups.push([doc.footer]);
  }

  return groups.map((group) => group.join("\n")).join("\n\n");
};
