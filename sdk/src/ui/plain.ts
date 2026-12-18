import { expandUiNextCommands, redactUiDocument } from "./helpers.ts";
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
} from "./schema.ts";

const escapeControls = (text: string): string =>
  text.replaceAll("\r\n", "\n").replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: neutralize terminal controls including bare CR in plain text.
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    (control) => `\\u${control.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const cellText = (cell: UiTableCell): string => (typeof cell === "string" ? cell : cell.text);

const formatRows = (block: UiRowsBlock): ReadonlyArray<string> => {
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

const formatTable = (block: UiTableBlock): ReadonlyArray<string> => {
  if (block.rows.length === 0) return [block.empty ?? "(none)"];
  const colCount = Math.max(block.columns.length, ...block.rows.map((row) => row.length));
  if (colCount === 0) return [];
  const columns = Array.from({ length: colCount }, (_, index) => {
    const column = block.columns[index];
    return column === undefined
      ? { label: "" }
      : { ...column, label: column.label.replace(/\r\n|\r|\n/gu, " ") };
  });
  const header = columns.map((column) => column.label);
  const rows = block.rows.map((row) => columns.map((_, index) => cellText(row[index] ?? "")));
  const widths = header.map((label, colIndex) =>
    Math.max(Bun.stringWidth(label), ...rows.map((row) => Bun.stringWidth(row[colIndex] ?? ""))),
  );
  const formatLine = (cells: ReadonlyArray<string>): string =>
    cells
      .map((cell, index) => {
        const align = columns[index]?.align;
        if (index === cells.length - 1 && align !== "right") return cell;
        const pad = " ".repeat(Math.max(0, (widths[index] ?? 0) - Bun.stringWidth(cell)));
        return align === "right" ? `${pad}${cell}` : `${cell}${pad}`;
      })
      .join("  ");
  return header.some((label) => label.length > 0)
    ? [formatLine(header), ...rows.map(formatLine)]
    : rows.map(formatLine);
};

const formatKv = (block: UiKvBlock): ReadonlyArray<string> => {
  if (block.items.length === 0) return [block.empty ?? "(none)"];
  const lines: string[] = [];
  for (const item of block.items) {
    lines.push(`${item.label}: ${item.value}`);
    if (item.detail !== undefined) lines.push(`  ${item.detail}`);
    if (item.remedy !== undefined) lines.push(`  ${item.remedy}`);
  }
  return lines;
};

const formatList = (block: UiListBlock): ReadonlyArray<string> => {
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

const formatDiff = (block: UiDiffBlock): ReadonlyArray<string> => {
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

const formatCallout = (block: UiCalloutBlock): ReadonlyArray<string> => {
  const lines = [block.title === undefined ? block.body : `${block.title}: ${block.body}`];
  if (block.remedy !== undefined) lines.push(`  ${block.remedy}`);
  return lines;
};

const formatBlock = (block: UiBlock): ReadonlyArray<string> => {
  switch (block._tag) {
    case "rows":
      return formatRows(block);
    case "table":
      return formatTable(block);
    case "kv":
      return formatKv(block);
    case "list":
      return formatList(block);
    case "text":
      return [block.text];
    case "code":
      return block.content.split(/\r\n|\r|\n/u);
    case "diff":
      return formatDiff(block);
    case "callout":
      return formatCallout(block);
    default:
      return block satisfies never;
  }
};

const formatSection = (section: UiSection): ReadonlyArray<string> => {
  const lines: string[] = [`${section.title}:`];
  if (section.blocks.length === 0) {
    lines.push("  (none)");
    return lines;
  }
  for (const block of section.blocks) {
    for (const line of formatBlock(block)) lines.push(`  ${line}`);
  }
  return lines;
};

/**
 * Undecorated plain formatter for a {@link UiDocument}: no ANSI, rail glyphs, or
 * OSC 8 links. Redacts and escapes terminal controls before formatting.
 * Third-party renderers and plugin test doubles can use this directly from `@lando/sdk/ui`.
 */
export const formatPlainUiDocument = (
  doc: UiDocument,
  options?: { readonly redact?: (text: string) => string },
): string => {
  const prepared = expandUiNextCommands(
    redactUiDocument(doc, (text) =>
      escapeControls(options?.redact === undefined ? text : options.redact(text)),
    ),
  );
  const groups: Array<ReadonlyArray<string>> = [];
  groups.push([prepared.title, ...(prepared.subtitle === undefined ? [] : [prepared.subtitle])]);
  for (const block of prepared.blocks ?? []) {
    const lines = formatBlock(block);
    if (lines.length > 0) groups.push(lines);
  }
  for (const section of prepared.sections ?? []) groups.push(formatSection(section));
  if (prepared.nextSteps !== undefined && prepared.nextSteps.length > 0) {
    groups.push(["Next:", ...prepared.nextSteps.map((step) => `  ${step}`)]);
  }
  if (prepared.footer !== undefined && prepared.footer.length > 0) groups.push([prepared.footer]);
  return groups.map((group) => group.join("\n")).join("\n\n");
};
