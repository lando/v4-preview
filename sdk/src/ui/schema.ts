import { Schema } from "effect";

// ====
// Declarative terminal UI document contracts for built-in and plugin commands.

export const UiTone = Schema.Literals(["ok", "warn", "error", "info", "pending", "skipped"]);
export type UiTone = typeof UiTone.Type;

export const UiBuiltinNextCommand = Schema.Literals(["info", "logs", "exec"]);
export type UiBuiltinNextCommand = typeof UiBuiltinNextCommand.Type;

export const UiFieldLayout = Schema.Literals(["packed", "aligned"]);
export type UiFieldLayout = typeof UiFieldLayout.Type;

export const UiField = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  href: Schema.optionalKey(Schema.String),
});
export type UiField = typeof UiField.Type;

export const UiRow = Schema.Struct({
  label: Schema.String,
  tone: Schema.optionalKey(UiTone),
  value: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  remedy: Schema.optionalKey(Schema.String),
  fields: Schema.optionalKey(Schema.Array(UiField)),
  fieldLayout: Schema.optionalKey(UiFieldLayout),
  href: Schema.optionalKey(Schema.String),
  muted: Schema.optionalKey(Schema.Boolean),
});
export type UiRow = typeof UiRow.Type;

export const UiRowsBlock = Schema.Struct({
  _tag: Schema.Literal("rows"),
  rows: Schema.Array(UiRow),
  empty: Schema.optionalKey(Schema.String),
});
export type UiRowsBlock = typeof UiRowsBlock.Type;

export const UiTableAlign = Schema.Literals(["left", "right"]);
export type UiTableAlign = typeof UiTableAlign.Type;

export const UiTableColumn = Schema.Struct({
  label: Schema.String,
  align: Schema.optionalKey(UiTableAlign),
});
export type UiTableColumn = typeof UiTableColumn.Type;

export const UiTableCellObject = Schema.Struct({
  text: Schema.String,
  tone: Schema.optionalKey(UiTone),
  glyph: Schema.optionalKey(Schema.Boolean),
  href: Schema.optionalKey(Schema.String),
  muted: Schema.optionalKey(Schema.Boolean),
});
export type UiTableCellObject = typeof UiTableCellObject.Type;

export const UiTableCell = Schema.Union([Schema.String, UiTableCellObject]);
export type UiTableCell = typeof UiTableCell.Type;

export const UiTableBlock = Schema.Struct({
  _tag: Schema.Literal("table"),
  columns: Schema.Array(UiTableColumn),
  rows: Schema.Array(Schema.Array(UiTableCell)),
  empty: Schema.optionalKey(Schema.String),
});
export type UiTableBlock = typeof UiTableBlock.Type;

export const UiKvItem = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  tone: Schema.optionalKey(UiTone),
  href: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  remedy: Schema.optionalKey(Schema.String),
  muted: Schema.optionalKey(Schema.Boolean),
});
export type UiKvItem = typeof UiKvItem.Type;

export const UiKvBlock = Schema.Struct({
  _tag: Schema.Literal("kv"),
  items: Schema.Array(UiKvItem),
  empty: Schema.optionalKey(Schema.String),
});
export type UiKvBlock = typeof UiKvBlock.Type;

export const UiListStyle = Schema.Literals(["plain", "bullet"]);
export type UiListStyle = typeof UiListStyle.Type;

export const UiListItemObject = Schema.Struct({
  text: Schema.String,
  tone: Schema.optionalKey(UiTone),
  href: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  remedy: Schema.optionalKey(Schema.String),
  muted: Schema.optionalKey(Schema.Boolean),
});
export type UiListItemObject = typeof UiListItemObject.Type;

export const UiListItem = Schema.Union([Schema.String, UiListItemObject]);
export type UiListItem = typeof UiListItem.Type;

export const UiListBlock = Schema.Struct({
  _tag: Schema.Literal("list"),
  items: Schema.Array(UiListItem),
  style: Schema.optionalKey(UiListStyle),
  empty: Schema.optionalKey(Schema.String),
});
export type UiListBlock = typeof UiListBlock.Type;

export const UiTextBlock = Schema.Struct({
  _tag: Schema.Literal("text"),
  text: Schema.String,
  tone: Schema.optionalKey(UiTone),
  dim: Schema.optionalKey(Schema.Boolean),
  codeSpans: Schema.optionalKey(Schema.Boolean),
});
export type UiTextBlock = typeof UiTextBlock.Type;

export const UiCodeBlock = Schema.Struct({
  _tag: Schema.Literal("code"),
  content: Schema.String,
  language: Schema.optionalKey(Schema.String),
});
export type UiCodeBlock = typeof UiCodeBlock.Type;

export const UiDocumentVariant = Schema.Literals(["panel", "compact"]);
export type UiDocumentVariant = typeof UiDocumentVariant.Type;

export const UiDiffKind = Schema.Literals(["add", "change", "remove", "unchanged"]);
export type UiDiffKind = typeof UiDiffKind.Type;

export const UiDiffEntry = Schema.Struct({
  kind: UiDiffKind,
  path: Schema.String,
  before: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
});
export type UiDiffEntry = typeof UiDiffEntry.Type;

export const UiDiffBlock = Schema.Struct({
  _tag: Schema.Literal("diff"),
  entries: Schema.Array(UiDiffEntry),
  empty: Schema.optionalKey(Schema.String),
});
export type UiDiffBlock = typeof UiDiffBlock.Type;

export const UiCalloutBlock = Schema.Struct({
  _tag: Schema.Literal("callout"),
  tone: UiTone,
  title: Schema.optionalKey(Schema.String),
  body: Schema.String,
  remedy: Schema.optionalKey(Schema.String),
});
export type UiCalloutBlock = typeof UiCalloutBlock.Type;

export const UiBlock = Schema.Union([
  UiRowsBlock,
  UiTableBlock,
  UiKvBlock,
  UiListBlock,
  UiTextBlock,
  UiCodeBlock,
  UiDiffBlock,
  UiCalloutBlock,
]);
export type UiBlock = typeof UiBlock.Type;

export const UiSection = Schema.Struct({
  title: Schema.String,
  tone: Schema.optionalKey(UiTone),
  blocks: Schema.Array(UiBlock),
});
export type UiSection = typeof UiSection.Type;

export const UiDocument = Schema.Struct({
  title: Schema.String,
  tone: Schema.optionalKey(UiTone),
  variant: Schema.optionalKey(UiDocumentVariant),
  subtitle: Schema.optionalKey(Schema.String),
  blocks: Schema.optionalKey(Schema.Array(UiBlock)),
  sections: Schema.optionalKey(Schema.Array(UiSection)),
  nextSteps: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Finite public command hints; arbitrary text belongs in redacted nextSteps. */
  nextCommands: Schema.optionalKey(Schema.Array(UiBuiltinNextCommand)),
  footer: Schema.optionalKey(Schema.String),
});
export type UiDocument = typeof UiDocument.Type;
