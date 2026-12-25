import { Schema } from "effect";

// ====
// Declarative terminal UI document contracts for built-in and plugin commands.

export const UiTone = Schema.Literals(["ok", "warn", "error", "info", "pending", "skipped"]).annotate({
  description: "Semantic severity tone for UI documents, sections, rows, callouts, and table cells.",
});
export type UiTone = typeof UiTone.Type;

export const UiBuiltinNextCommand = Schema.Literals(["info", "logs", "exec"]).annotate({
  description: "Finite built-in follow-up command identifiers expanded after document redaction.",
});
export type UiBuiltinNextCommand = typeof UiBuiltinNextCommand.Type;

export const UiFieldLayout = Schema.Literals(["packed", "aligned"]).annotate({
  description: "Sub-field layout mode under a UI row: packed inline or aligned two-column.",
});
export type UiFieldLayout = typeof UiFieldLayout.Type;

export const UiField = Schema.Struct({
  label: Schema.String.annotate({ description: "Field label." }),
  value: Schema.String.annotate({ description: "Field value." }),
  href: Schema.optionalKey(Schema.String).annotate({
    description: "Optional hyperlink target for TTY OSC 8 wrapping.",
  }),
}).annotate({ description: "A label/value metadata pair attached to a UI row." });
export type UiField = typeof UiField.Type;

export const UiRow = Schema.Struct({
  label: Schema.String.annotate({ description: "Primary row label." }),
  tone: Schema.optionalKey(UiTone).annotate({ description: "Optional status tone driving glyph and color." }),
  value: Schema.optionalKey(Schema.String).annotate({ description: "Primary status or value text." }),
  detail: Schema.optionalKey(Schema.String).annotate({ description: "Secondary explanatory detail." }),
  remedy: Schema.optionalKey(Schema.String).annotate({ description: "Actionable remediation hint." }),
  fields: Schema.optionalKey(Schema.Array(UiField)).annotate({
    description: "Structured key/value metadata fields nested under the row.",
  }),
  fieldLayout: Schema.optionalKey(UiFieldLayout).annotate({
    description: "Layout mode for nested fields (defaults to packed).",
  }),
  href: Schema.optionalKey(Schema.String).annotate({
    description: "Optional hyperlink target for the row label or value.",
  }),
  muted: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the row is visually de-emphasized.",
  }),
}).annotate({ description: "One status or item row inside a UI rows block." });
export type UiRow = typeof UiRow.Type;

export const UiRowsBlock = Schema.Struct({
  _tag: Schema.Literal("rows"),
  rows: Schema.Array(UiRow).annotate({ description: "Ordered list of status rows." }),
  empty: Schema.optionalKey(Schema.String).annotate({
    description: "Fallback text displayed when rows is empty.",
  }),
}).annotate({ description: "A block displaying status rows with optional nested fields and remedies." });
export type UiRowsBlock = typeof UiRowsBlock.Type;

export const UiTableAlign = Schema.Literals(["left", "right"]).annotate({
  description: "Horizontal text alignment for a UI table column.",
});
export type UiTableAlign = typeof UiTableAlign.Type;

export const UiTableColumn = Schema.Struct({
  label: Schema.String.annotate({ description: "Column header text." }),
  align: Schema.optionalKey(UiTableAlign).annotate({
    description: "Column alignment (defaults to left).",
  }),
}).annotate({ description: "Column definition for a UI table block." });
export type UiTableColumn = typeof UiTableColumn.Type;

export const UiTableCellObject = Schema.Struct({
  text: Schema.String.annotate({ description: "Cell text content." }),
  tone: Schema.optionalKey(UiTone).annotate({ description: "Optional semantic tone for the cell." }),
  glyph: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether to prefix the cell text with its tone glyph.",
  }),
  href: Schema.optionalKey(Schema.String).annotate({
    description: "Optional hyperlink target for TTY OSC 8 wrapping.",
  }),
  muted: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the cell is visually de-emphasized.",
  }),
  codeSpans: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether inline backtick spans should be highlighted as code.",
  }),
}).annotate({ description: "Styled cell object inside a UI table row." });
export type UiTableCellObject = typeof UiTableCellObject.Type;

export const UiTableCell = Schema.Union([Schema.String, UiTableCellObject]).annotate({
  description: "A plain string or styled cell object in a UI table.",
});
export type UiTableCell = typeof UiTableCell.Type;

export const UiTableBlock = Schema.Struct({
  _tag: Schema.Literal("table"),
  columns: Schema.Array(UiTableColumn).annotate({ description: "Ordered column definitions." }),
  rows: Schema.Array(Schema.Array(UiTableCell)).annotate({ description: "Table body rows." }),
  empty: Schema.optionalKey(Schema.String).annotate({
    description: "Fallback text displayed when rows is empty.",
  }),
}).annotate({
  description: "A tabular block that renders columns or stacks into cards on narrow terminals.",
});
export type UiTableBlock = typeof UiTableBlock.Type;

export const UiKvItem = Schema.Struct({
  label: Schema.String.annotate({ description: "Key label." }),
  value: Schema.String.annotate({ description: "Formatted value text." }),
  tone: Schema.optionalKey(UiTone).annotate({ description: "Optional tone for the value." }),
  href: Schema.optionalKey(Schema.String).annotate({
    description: "Optional hyperlink target for TTY OSC 8 wrapping.",
  }),
  detail: Schema.optionalKey(Schema.String).annotate({ description: "Secondary explanatory detail." }),
  remedy: Schema.optionalKey(Schema.String).annotate({ description: "Actionable remediation hint." }),
  muted: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the item is visually de-emphasized.",
  }),
  codeSpans: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether inline backtick spans should be highlighted as code.",
  }),
}).annotate({ description: "One key/value entry inside a UI kv block." });
export type UiKvItem = typeof UiKvItem.Type;

export const UiKvBlock = Schema.Struct({
  _tag: Schema.Literal("kv"),
  items: Schema.Array(UiKvItem).annotate({ description: "Ordered key/value items." }),
  empty: Schema.optionalKey(Schema.String).annotate({
    description: "Fallback text displayed when items is empty.",
  }),
}).annotate({ description: "An aligned key/value metadata block." });
export type UiKvBlock = typeof UiKvBlock.Type;

export const UiListStyle = Schema.Literals(["plain", "bullet"]).annotate({
  description: "List item marker style.",
});
export type UiListStyle = typeof UiListStyle.Type;

export const UiListItemObject = Schema.Struct({
  text: Schema.String.annotate({ description: "List item text." }),
  tone: Schema.optionalKey(UiTone).annotate({ description: "Optional semantic tone." }),
  href: Schema.optionalKey(Schema.String).annotate({
    description: "Optional hyperlink target for TTY OSC 8 wrapping.",
  }),
  detail: Schema.optionalKey(Schema.String).annotate({ description: "Secondary explanatory detail." }),
  remedy: Schema.optionalKey(Schema.String).annotate({ description: "Actionable remediation hint." }),
  muted: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the item is visually de-emphasized.",
  }),
  codeSpans: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether inline backtick spans should be highlighted as code.",
  }),
}).annotate({ description: "Styled list item inside a UI list block." });
export type UiListItemObject = typeof UiListItemObject.Type;

export const UiListItem = Schema.Union([Schema.String, UiListItemObject]).annotate({
  description: "A plain string or styled list item object.",
});
export type UiListItem = typeof UiListItem.Type;

export const UiListBlock = Schema.Struct({
  _tag: Schema.Literal("list"),
  items: Schema.Array(UiListItem).annotate({ description: "Ordered list items." }),
  style: Schema.optionalKey(UiListStyle).annotate({ description: "List marker style (defaults to plain)." }),
  empty: Schema.optionalKey(Schema.String).annotate({
    description: "Fallback text displayed when items is empty.",
  }),
}).annotate({ description: "A block displaying an ordered list of notes or items." });
export type UiListBlock = typeof UiListBlock.Type;

export const UiTextBlock = Schema.Struct({
  _tag: Schema.Literal("text"),
  text: Schema.String.annotate({ description: "Paragraph text content." }),
  tone: Schema.optionalKey(UiTone).annotate({ description: "Optional semantic tone." }),
  dim: Schema.optionalKey(Schema.Boolean).annotate({ description: "Whether to dim the paragraph text." }),
  codeSpans: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether inline backtick spans should be highlighted as code.",
  }),
}).annotate({ description: "A prose paragraph block inside a UI document." });
export type UiTextBlock = typeof UiTextBlock.Type;

export const UiCodeBlock = Schema.Struct({
  _tag: Schema.Literal("code"),
  content: Schema.String.annotate({ description: "Verbatim code or log snippet content." }),
  language: Schema.optionalKey(Schema.String).annotate({
    description: "Optional syntax or format language hint.",
  }),
}).annotate({ description: "A preformatted code or log output block." });
export type UiCodeBlock = typeof UiCodeBlock.Type;

export const UiDocumentVariant = Schema.Literals(["panel", "compact"]).annotate({
  description: "Visual chrome variant: framed open-right rail panel or compact glyph-led verdict.",
});
export type UiDocumentVariant = typeof UiDocumentVariant.Type;

export const UiDiffKind = Schema.Literals(["add", "change", "remove", "unchanged"]).annotate({
  description: "Kind of mutation represented by a UI diff entry.",
});
export type UiDiffKind = typeof UiDiffKind.Type;

export const UiDiffEntry = Schema.Struct({
  kind: UiDiffKind,
  path: Schema.String.annotate({ description: "Target path, key, or resource identifier." }),
  before: Schema.optionalKey(Schema.String).annotate({ description: "Previous value before the change." }),
  after: Schema.optionalKey(Schema.String).annotate({ description: "New value after the change." }),
  detail: Schema.optionalKey(Schema.String).annotate({ description: "Optional concise context detail." }),
}).annotate({ description: "One change entry in a UI diff block." });
export type UiDiffEntry = typeof UiDiffEntry.Type;

export const UiDiffBlock = Schema.Struct({
  _tag: Schema.Literal("diff"),
  entries: Schema.Array(UiDiffEntry).annotate({ description: "Ordered diff entries." }),
  empty: Schema.optionalKey(Schema.String).annotate({
    description: "Fallback text displayed when entries is empty.",
  }),
}).annotate({ description: "A structured before/after mutation diff block." });
export type UiDiffBlock = typeof UiDiffBlock.Type;

export const UiCalloutBlock = Schema.Struct({
  _tag: Schema.Literal("callout"),
  tone: UiTone,
  title: Schema.optionalKey(Schema.String).annotate({ description: "Optional callout heading." }),
  body: Schema.String.annotate({ description: "Callout message body." }),
  remedy: Schema.optionalKey(Schema.String).annotate({ description: "Optional actionable remediation." }),
}).annotate({ description: "A prominent inline notice or warning callout block." });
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
]).annotate({ description: "Discriminated union of all declarative UI document content blocks." });
export type UiBlock = typeof UiBlock.Type;

export const UiSection = Schema.Struct({
  title: Schema.String.annotate({ description: "Section heading, in sentence case." }),
  tone: Schema.optionalKey(UiTone).annotate({ description: "Optional semantic tone for the section." }),
  blocks: Schema.Array(UiBlock).annotate({ description: "Ordered content blocks inside the section." }),
}).annotate({ description: "A titled subsection grouping one or more UI blocks." });
export type UiSection = typeof UiSection.Type;

export const UiDocument = Schema.Struct({
  title: Schema.String.annotate({ description: "Primary document title." }),
  tone: Schema.optionalKey(UiTone).annotate({
    description: "Overall status tone for the document. A panel title keeps the default color for `info`.",
  }),
  variant: Schema.optionalKey(UiDocumentVariant).annotate({
    description: "Layout variant (defaults to panel).",
  }),
  subtitle: Schema.optionalKey(Schema.String).annotate({
    description: "Optional secondary summary line under the title.",
  }),
  blocks: Schema.optionalKey(Schema.Array(UiBlock)).annotate({
    description: "Top-level content blocks rendered before sections.",
  }),
  sections: Schema.optionalKey(Schema.Array(UiSection)).annotate({
    description: "Ordered titled subsections.",
  }),
  nextSteps: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Recommended follow-up commands or instructions.",
  }),
  /** Finite public command hints; arbitrary text belongs in redacted nextSteps. */
  nextCommands: Schema.optionalKey(Schema.Array(UiBuiltinNextCommand)).annotate({
    description: "Finite built-in follow-up command ids expanded after redaction.",
  }),
  footer: Schema.optionalKey(Schema.String).annotate({
    description: "Optional concise footer summary such as counts or elapsed timing.",
  }),
}).annotate({
  description: "Composition-only declarative terminal UI document rendered through Renderer.output.document.",
});
export type UiDocument = typeof UiDocument.Type;
