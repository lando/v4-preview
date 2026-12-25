import type {
  UiBlock,
  UiBuiltinNextCommand,
  UiCalloutBlock,
  UiCodeBlock,
  UiDiffBlock,
  UiDiffEntry,
  UiDocument,
  UiDocumentVariant,
  UiField,
  UiKvBlock,
  UiKvItem,
  UiListBlock,
  UiListItem,
  UiListStyle,
  UiRow,
  UiRowsBlock,
  UiSection,
  UiTableBlock,
  UiTableCell,
  UiTableColumn,
  UiTextBlock,
  UiTone,
} from "./schema.ts";

export const UI_BUILTIN_NEXT_COMMANDS: Readonly<Record<UiBuiltinNextCommand, string>> = Object.freeze({
  info: "lando info",
  logs: "lando logs",
  exec: "lando exec <service> -- <command>",
});

/** Highest-severity tone across a set of status tones. */
export const worstUiTone = (tones: ReadonlyArray<UiTone>): UiTone => {
  if (tones.includes("error")) return "error";
  if (tones.includes("warn")) return "warn";
  if (tones.includes("pending")) return "warn";
  if (tones.includes("skipped")) return "warn";
  if (tones.includes("ok")) return "ok";
  return "info";
};

const redactField = (field: UiField, redact: (text: string) => string): UiField => ({
  label: redact(field.label),
  value: redact(field.value),
  ...(field.href === undefined ? {} : { href: redact(field.href) }),
});

const redactRow = (row: UiRow, redact: (text: string) => string): UiRow => ({
  label: redact(row.label),
  ...(row.tone === undefined ? {} : { tone: row.tone }),
  ...(row.value === undefined ? {} : { value: redact(row.value) }),
  ...(row.detail === undefined ? {} : { detail: redact(row.detail) }),
  ...(row.remedy === undefined ? {} : { remedy: redact(row.remedy) }),
  ...(row.href === undefined ? {} : { href: redact(row.href) }),
  ...(row.muted === undefined ? {} : { muted: row.muted }),
  ...(row.fieldLayout === undefined ? {} : { fieldLayout: row.fieldLayout }),
  ...(row.fields === undefined ? {} : { fields: row.fields.map((field) => redactField(field, redact)) }),
});

const redactTableCell = (cell: UiTableCell, redact: (text: string) => string): UiTableCell =>
  typeof cell === "string"
    ? redact(cell)
    : {
        text: redact(cell.text),
        ...(cell.tone === undefined ? {} : { tone: cell.tone }),
        ...(cell.glyph === undefined ? {} : { glyph: cell.glyph }),
        ...(cell.href === undefined ? {} : { href: redact(cell.href) }),
        ...(cell.muted === undefined ? {} : { muted: cell.muted }),
        ...(cell.codeSpans === undefined ? {} : { codeSpans: cell.codeSpans }),
      };

const redactKvItem = (item: UiKvItem, redact: (text: string) => string): UiKvItem => ({
  label: redact(item.label),
  value: redact(item.value),
  ...(item.tone === undefined ? {} : { tone: item.tone }),
  ...(item.href === undefined ? {} : { href: redact(item.href) }),
  ...(item.detail === undefined ? {} : { detail: redact(item.detail) }),
  ...(item.remedy === undefined ? {} : { remedy: redact(item.remedy) }),
  ...(item.muted === undefined ? {} : { muted: item.muted }),
  ...(item.codeSpans === undefined ? {} : { codeSpans: item.codeSpans }),
});

const redactListItem = (item: UiListItem, redact: (text: string) => string): UiListItem =>
  typeof item === "string"
    ? redact(item)
    : {
        text: redact(item.text),
        ...(item.tone === undefined ? {} : { tone: item.tone }),
        ...(item.href === undefined ? {} : { href: redact(item.href) }),
        ...(item.detail === undefined ? {} : { detail: redact(item.detail) }),
        ...(item.remedy === undefined ? {} : { remedy: redact(item.remedy) }),
        ...(item.muted === undefined ? {} : { muted: item.muted }),
        ...(item.codeSpans === undefined ? {} : { codeSpans: item.codeSpans }),
      };

const redactBlock = (block: UiBlock, redact: (text: string) => string): UiBlock => {
  switch (block._tag) {
    case "rows":
      return {
        _tag: "rows",
        rows: block.rows.map((row) => redactRow(row, redact)),
        ...(block.empty === undefined ? {} : { empty: redact(block.empty) }),
      };
    case "table":
      return {
        _tag: "table",
        columns: block.columns.map((column) => ({
          label: redact(column.label),
          ...(column.align === undefined ? {} : { align: column.align }),
        })),
        rows: block.rows.map((row) => row.map((cell) => redactTableCell(cell, redact))),
        ...(block.empty === undefined ? {} : { empty: redact(block.empty) }),
      };
    case "kv":
      return {
        _tag: "kv",
        items: block.items.map((item) => redactKvItem(item, redact)),
        ...(block.empty === undefined ? {} : { empty: redact(block.empty) }),
      };
    case "list":
      return {
        _tag: "list",
        items: block.items.map((item) => redactListItem(item, redact)),
        ...(block.style === undefined ? {} : { style: block.style }),
        ...(block.empty === undefined ? {} : { empty: redact(block.empty) }),
      };
    case "text":
      return {
        _tag: "text",
        text: redact(block.text),
        ...(block.tone === undefined ? {} : { tone: block.tone }),
        ...(block.dim === undefined ? {} : { dim: block.dim }),
        ...(block.codeSpans === undefined ? {} : { codeSpans: block.codeSpans }),
      };
    case "code":
      return {
        _tag: "code",
        content: redact(block.content),
        ...(block.language === undefined ? {} : { language: redact(block.language) }),
      };
    case "diff":
      return {
        _tag: "diff",
        entries: block.entries.map((entry) => ({
          kind: entry.kind,
          path: redact(entry.path),
          ...(entry.before === undefined ? {} : { before: redact(entry.before) }),
          ...(entry.after === undefined ? {} : { after: redact(entry.after) }),
          ...(entry.detail === undefined ? {} : { detail: redact(entry.detail) }),
        })),
        ...(block.empty === undefined ? {} : { empty: redact(block.empty) }),
      };
    case "callout":
      return {
        _tag: "callout",
        tone: block.tone,
        ...(block.title === undefined ? {} : { title: redact(block.title) }),
        body: redact(block.body),
        ...(block.remedy === undefined ? {} : { remedy: redact(block.remedy) }),
      };
    default:
      return block satisfies never;
  }
};

/** Redact every arbitrary text field in a UI document before terminal painting. */
export const redactUiDocument = (doc: UiDocument, redact: (text: string) => string): UiDocument => ({
  title: redact(doc.title),
  ...(doc.tone === undefined ? {} : { tone: doc.tone }),
  ...(doc.variant === undefined ? {} : { variant: doc.variant }),
  ...(doc.subtitle === undefined ? {} : { subtitle: redact(doc.subtitle) }),
  ...(doc.blocks === undefined ? {} : { blocks: doc.blocks.map((block) => redactBlock(block, redact)) }),
  ...(doc.sections === undefined
    ? {}
    : {
        sections: doc.sections.map((section) => ({
          title: redact(section.title),
          ...(section.tone === undefined ? {} : { tone: section.tone }),
          blocks: section.blocks.map((block) => redactBlock(block, redact)),
        })),
      }),
  ...(doc.nextSteps === undefined ? {} : { nextSteps: doc.nextSteps.map(redact) }),
  ...(doc.nextCommands === undefined ? {} : { nextCommands: doc.nextCommands }),
  ...(doc.footer === undefined ? {} : { footer: redact(doc.footer) }),
});

/** Expand finite built-in next command ids onto `nextSteps` after redaction. */
export const expandUiNextCommands = (doc: UiDocument): UiDocument => {
  const commands = (doc.nextCommands ?? []).flatMap((command) =>
    Object.hasOwn(UI_BUILTIN_NEXT_COMMANDS, command) ? [UI_BUILTIN_NEXT_COMMANDS[command]] : [],
  );
  if (commands.length === 0) return doc;
  const { nextCommands: _consumed, ...rest } = doc;
  return {
    ...rest,
    nextSteps: [...(doc.nextSteps ?? []), ...commands],
  };
};

// ====
// Ergonomic block & document builders.

export const uiRows = (rows: ReadonlyArray<UiRow>, options?: { readonly empty?: string }): UiRowsBlock => ({
  _tag: "rows",
  rows,
  ...(options?.empty === undefined ? {} : { empty: options.empty }),
});

export const uiTable = (
  columns: ReadonlyArray<string | UiTableColumn>,
  rows: ReadonlyArray<ReadonlyArray<UiTableCell>>,
  options?: { readonly empty?: string },
): UiTableBlock => ({
  _tag: "table",
  columns: columns.map((column) => (typeof column === "string" ? { label: column } : column)),
  rows,
  ...(options?.empty === undefined ? {} : { empty: options.empty }),
});

export const uiKv = (items: ReadonlyArray<UiKvItem>, options?: { readonly empty?: string }): UiKvBlock => ({
  _tag: "kv",
  items,
  ...(options?.empty === undefined ? {} : { empty: options.empty }),
});

export const uiList = (
  items: ReadonlyArray<UiListItem>,
  options?: { readonly style?: UiListStyle; readonly empty?: string },
): UiListBlock => ({
  _tag: "list",
  items,
  ...(options?.style === undefined ? {} : { style: options.style }),
  ...(options?.empty === undefined ? {} : { empty: options.empty }),
});

export const uiText = (
  text: string,
  options?: { readonly tone?: UiTone; readonly dim?: boolean; readonly codeSpans?: boolean },
): UiTextBlock => ({
  _tag: "text",
  text,
  ...(options?.tone === undefined ? {} : { tone: options.tone }),
  ...(options?.dim === undefined ? {} : { dim: options.dim }),
  ...(options?.codeSpans === undefined ? {} : { codeSpans: options.codeSpans }),
});

export const uiCode = (content: string, options?: { readonly language?: string }): UiCodeBlock => ({
  _tag: "code",
  content,
  ...(options?.language === undefined ? {} : { language: options.language }),
});

export const uiDiff = (
  entries: ReadonlyArray<UiDiffEntry>,
  options?: { readonly empty?: string },
): UiDiffBlock => ({
  _tag: "diff",
  entries,
  ...(options?.empty === undefined ? {} : { empty: options.empty }),
});

export const uiCallout = (
  body: string,
  options?: { readonly tone?: UiTone; readonly title?: string; readonly remedy?: string },
): UiCalloutBlock => ({
  _tag: "callout",
  tone: options?.tone ?? "info",
  body,
  ...(options?.title === undefined ? {} : { title: options.title }),
  ...(options?.remedy === undefined ? {} : { remedy: options.remedy }),
});

export const uiSection = (
  title: string,
  blocks: ReadonlyArray<UiBlock>,
  options?: { readonly tone?: UiTone },
): UiSection => ({
  title,
  blocks,
  ...(options?.tone === undefined ? {} : { tone: options.tone }),
});

export const uiDocument = (doc: UiDocument): UiDocument => doc;

export interface UiVerdictInput {
  readonly title: string;
  readonly tone?: UiTone;
  readonly variant?: UiDocumentVariant;
  readonly subtitle?: string;
  readonly callout?: UiCalloutBlock;
  readonly rows?: ReadonlyArray<UiRow>;
  readonly diff?: ReadonlyArray<UiDiffEntry>;
  readonly kv?: ReadonlyArray<UiKvItem>;
  readonly notes?: ReadonlyArray<UiListItem>;
  readonly nextSteps?: ReadonlyArray<string>;
  readonly nextCommands?: ReadonlyArray<UiBuiltinNextCommand>;
  readonly footer?: string;
}

/** Concise builder for action/mutation outcome documents. */
export const uiVerdict = (input: UiVerdictInput): UiDocument => {
  const blocks: UiBlock[] = [];
  if (input.callout !== undefined) blocks.push(input.callout);
  if (input.rows !== undefined && input.rows.length > 0) blocks.push(uiRows(input.rows));
  if (input.diff !== undefined && input.diff.length > 0) blocks.push(uiDiff(input.diff));
  if (input.kv !== undefined && input.kv.length > 0) blocks.push(uiKv(input.kv));
  if (input.notes !== undefined && input.notes.length > 0) blocks.push(uiList(input.notes));
  return {
    title: input.title,
    ...(input.tone === undefined ? {} : { tone: input.tone }),
    ...(input.variant === undefined ? {} : { variant: input.variant }),
    ...(input.subtitle === undefined ? {} : { subtitle: input.subtitle }),
    ...(blocks.length === 0 ? {} : { blocks }),
    ...(input.nextSteps === undefined || input.nextSteps.length === 0 ? {} : { nextSteps: input.nextSteps }),
    ...(input.nextCommands === undefined || input.nextCommands.length === 0
      ? {}
      : { nextCommands: input.nextCommands }),
    ...(input.footer === undefined ? {} : { footer: input.footer }),
  };
};
