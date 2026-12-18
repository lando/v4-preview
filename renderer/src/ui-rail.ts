/**
 * Unified open-right pink rail renderer for `@lando/sdk/ui` documents.
 *
 * Applies the task-tree rail grammar (`╭─`, `│`, `├─`, `╰─`, single-cell
 * `✓ ! ✗ · ◌ –` glyphs, 16-color semantic tokens) to every static command
 * surface: status rows, tables, key-value lists, bulleted lists, prose, code
 * blocks, and verdicts.
 *
 * Callers go through {@link formatRailDocument} in `ui.ts`, which escapes
 * terminal controls, redacts user strings before paint, and expands finite
 * built-in next commands.
 */

import type {
  UiBlock,
  UiCalloutBlock,
  UiCodeBlock,
  UiDiffBlock,
  UiDiffKind,
  UiDocument,
  UiField,
  UiKvBlock,
  UiListBlock,
  UiRow,
  UiRowsBlock,
  UiSection,
  UiTableBlock,
  UiTableCell,
  UiTextBlock,
  UiTone,
} from "@lando/sdk/ui";
import {
  REMEDY_ARROW,
  cyanText,
  dimText,
  displayWidth,
  fieldLabelWidth,
  hasLineBreak,
  hyperlink,
  padEndToWidth,
  paintCodeSpans,
  paintRail,
  paintTone,
  paintToneBold,
  resolveSummaryWidth,
  toneGlyph,
  truncateToWidth,
  wrapFieldToWidth,
  wrapToWidth,
} from "./console-layout.ts";
import type { TerminalPalette } from "./palette.ts";

export interface UiPaintOptions {
  readonly palette: TerminalPalette;
  readonly hyperlinks: boolean;
  readonly columns: number | undefined;
}

/** `│ ` before every body line. */
const RAIL_WIDTH = 2;
/** Indentation for row details, fields, and remedies beneath a status glyph. */
const DETAIL_INDENT = 2;
const FIELD_SEPARATOR = " · ";
const TABLE_GAP = "  ";
const TABLE_GAP_WIDTH = 2;
const MIN_LAST_COLUMN_WIDTH = 12;

type Style = (segment: string) => string;

interface PaintContext extends UiPaintOptions {
  readonly compact: boolean;
}

const bodyLine = (content: string, ctx: PaintContext): string =>
  ctx.compact
    ? content.length === 0
      ? ""
      : `  ${content}`
    : `${paintRail("│", ctx.palette)}${content.length === 0 ? "" : ` ${content}`}`;

const each =
  (style: Style | undefined) =>
  (segments: ReadonlyArray<string>): ReadonlyArray<string> =>
    style === undefined ? segments : segments.map(style);

const makeSegmentStyle = (
  input: {
    readonly tone?: UiTone | undefined;
    readonly muted?: boolean | undefined;
    readonly href?: string | undefined;
    readonly dim?: boolean | undefined;
  },
  options: UiPaintOptions,
): Style | undefined => {
  const tone = input.tone;
  const muted = input.muted === true || input.dim === true;
  const href = options.hyperlinks === false ? undefined : input.href;
  if (tone === undefined && !muted && href === undefined) return undefined;
  return (segment) => {
    const toned = tone === undefined ? segment : paintTone(tone, segment, options.palette);
    const dimmed = muted ? dimText(toned) : toned;
    return href === undefined ? dimmed : hyperlink(dimmed, href);
  };
};

const pushWrapped = (
  lines: string[],
  raw: string,
  budget: number,
  indent: number,
  hang: number,
  paint: (segments: ReadonlyArray<string>) => ReadonlyArray<string>,
  ctx: PaintContext,
): void => {
  const segments = wrapToWidth(raw, Math.max(1, budget - indent - hang));
  paint(segments).forEach((segment, index) => {
    const pad = " ".repeat(index === 0 ? indent : indent + hang);
    lines.push(bodyLine(`${pad}${segment}`, ctx));
  });
};

const pushRemedy = (
  lines: string[],
  remedy: string,
  budget: number,
  indent: number,
  ctx: PaintContext,
): void => {
  pushWrapped(
    lines,
    remedy,
    budget,
    indent,
    displayWidth(REMEDY_ARROW),
    (segments) =>
      paintCodeSpans(segments, ctx.palette).map((segment, index) =>
        index === 0 ? `${dimText(REMEDY_ARROW)}${segment}` : segment,
      ),
    ctx,
  );
};

/** Pack `label: value` pairs onto lines whole, never stranding the separator. */
const packFields = (items: ReadonlyArray<string>, width: number): ReadonlyArray<string> => {
  const lines: string[] = [];
  let current = "";
  for (const item of items) {
    if (hasLineBreak(item)) {
      if (current.length > 0) lines.push(current);
      lines.push(...wrapToWidth(item, width));
      current = "";
      continue;
    }
    const candidate = current.length === 0 ? item : `${current}${FIELD_SEPARATOR}${item}`;
    if (displayWidth(candidate) <= width) {
      current = candidate;
      continue;
    }
    if (current.length > 0) lines.push(current);
    const pieces = wrapToWidth(item, width);
    lines.push(...pieces.slice(0, -1));
    current = pieces[pieces.length - 1] ?? "";
  }
  if (current.length > 0) lines.push(current);
  return lines;
};

const pushAlignedFields = (
  lines: string[],
  fields: ReadonlyArray<UiField>,
  labelWidth: number,
  indent: number,
  budget: number,
  ctx: PaintContext,
): void => {
  const fieldBudget = Math.max(1, budget - indent);
  const pad = " ".repeat(indent);
  for (const field of fields) {
    const wrapped = wrapFieldToWidth(field.label, field.value, labelWidth, fieldBudget);
    const href = ctx.hyperlinks ? field.href : undefined;
    const prefix = `${padEndToWidth(field.label, labelWidth)} : `;
    const stackedHeader = `${field.label} :`;
    wrapped.forEach((segment, index) => {
      if (index === 0 && segment.startsWith(prefix)) {
        const valuePart = segment.slice(prefix.length);
        const paintedValue = href === undefined ? valuePart : hyperlink(valuePart, href);
        lines.push(bodyLine(`${pad}${dimText(prefix)}${paintedValue}`, ctx));
        return;
      }
      if (index === 0 && (segment === stackedHeader || segment.endsWith(" :"))) {
        lines.push(bodyLine(`${pad}${dimText(segment)}`, ctx));
        return;
      }
      const trimmedLeading = segment.match(/^(\s*)(.*)$/u);
      const leading = trimmedLeading?.[1] ?? "";
      const rest = trimmedLeading?.[2] ?? segment;
      const paintedRest = href === undefined ? rest : hyperlink(rest, href);
      lines.push(bodyLine(`${pad}${leading}${paintedRest}`, ctx));
    });
  }
};

const rowHasBody = (row: UiRow): boolean =>
  (row.fields !== undefined && row.fields.length > 0) || row.detail !== undefined || row.remedy !== undefined;

const pushRowHead = (lines: string[], row: UiRow, budget: number, ctx: PaintContext): void => {
  const glyph = row.tone === undefined ? "" : `${toneGlyph(row.tone)} `;
  const head = `${glyph}${row.label}`;
  const value = row.value === undefined || row.value.length === 0 ? "" : `  ${row.value}`;
  const labelStyle = makeSegmentStyle(row, ctx);
  if (!hasLineBreak(`${head}${value}`) && displayWidth(head) + displayWidth(value) <= budget) {
    const paintedHead = labelStyle === undefined ? head : labelStyle(head);
    lines.push(bodyLine(`${paintedHead}${value.length === 0 ? "" : dimText(value)}`, ctx));
    return;
  }
  pushWrapped(lines, `${head}${value}`, budget, 0, displayWidth(glyph), each(labelStyle), ctx);
};

const pushRowsBlock = (lines: string[], block: UiRowsBlock, budget: number, ctx: PaintContext): void => {
  if (block.rows.length === 0) {
    pushWrapped(lines, block.empty ?? "(none)", budget, DETAIL_INDENT, 0, each(dimText), ctx);
    return;
  }
  const alignedLabelWidth = fieldLabelWidth(
    block.rows.flatMap((row) =>
      row.fieldLayout === "aligned" ? (row.fields?.map((field) => field.label) ?? []) : [],
    ),
    Math.max(1, budget - DETAIL_INDENT),
  );
  block.rows.forEach((row, index) => {
    pushRowHead(lines, row, budget, ctx);
    if (row.fields !== undefined && row.fields.length > 0) {
      if (row.fieldLayout === "aligned") {
        pushAlignedFields(lines, row.fields, alignedLabelWidth, DETAIL_INDENT, budget, ctx);
      } else {
        const items = row.fields.map((field) => `${field.label}: ${field.value}`);
        const pad = " ".repeat(DETAIL_INDENT);
        for (const line of packFields(items, Math.max(1, budget - DETAIL_INDENT))) {
          lines.push(bodyLine(`${pad}${dimText(line)}`, ctx));
        }
      }
    }
    if (row.detail !== undefined)
      pushWrapped(lines, row.detail, budget, DETAIL_INDENT, 0, each(dimText), ctx);
    if (row.remedy !== undefined) pushRemedy(lines, row.remedy, budget, DETAIL_INDENT, ctx);
    const next = block.rows[index + 1];
    if (next !== undefined && (rowHasBody(row) || rowHasBody(next))) lines.push(bodyLine("", ctx));
  });
};

interface NormalizedCell {
  readonly text: string;
  readonly tone?: UiTone | undefined;
  readonly href?: string | undefined;
  readonly muted?: boolean | undefined;
}

const normalizeTableCell = (cell: UiTableCell): NormalizedCell => {
  if (typeof cell === "string") return { text: cell };
  const text =
    cell.glyph === true && cell.tone !== undefined ? `${toneGlyph(cell.tone)} ${cell.text}` : cell.text;
  return {
    text,
    ...(cell.tone === undefined ? {} : { tone: cell.tone }),
    ...(cell.href === undefined ? {} : { href: cell.href }),
    ...(cell.muted === undefined ? {} : { muted: cell.muted }),
  };
};

const padCell = (text: string, width: number, align: "left" | "right" | undefined): string => {
  const pad = " ".repeat(Math.max(0, width - displayWidth(text)));
  return align === "right" ? `${pad}${text}` : `${text}${pad}`;
};

const paintCell = (
  cell: NormalizedCell,
  width: number,
  align: "left" | "right" | undefined,
  isLast: boolean,
  options: UiPaintOptions,
): string => {
  const style = makeSegmentStyle(cell, options);
  const painted = style === undefined ? cell.text : style(cell.text);
  if (isLast && align !== "right") return painted;
  const pad = " ".repeat(Math.max(0, width - displayWidth(cell.text)));
  return align === "right" ? `${pad}${painted}` : `${painted}${pad}`;
};

const pushStackedTable = (
  lines: string[],
  block: UiTableBlock,
  normalizedRows: ReadonlyArray<ReadonlyArray<NormalizedCell>>,
  budget: number,
  ctx: PaintContext,
): void => {
  const fieldLabels = block.columns.slice(1).map((column) => column.label.toLowerCase());
  const labelWidth = fieldLabelWidth(fieldLabels, Math.max(1, budget - DETAIL_INDENT));
  normalizedRows.forEach((row, rowIndex) => {
    if (rowIndex > 0) lines.push(bodyLine("", ctx));
    const head = row[0] ?? { text: "" };
    const headStyle = makeSegmentStyle(head, ctx);
    pushWrapped(lines, head.text, budget, 0, 0, each(headStyle), ctx);
    const fields: UiField[] = [];
    for (let col = 1; col < block.columns.length; col += 1) {
      const cell = row[col];
      if (cell === undefined || cell.text.length === 0) continue;
      fields.push({
        label: block.columns[col]?.label.toLowerCase() ?? String(col),
        value: cell.text,
        ...(cell.href === undefined ? {} : { href: cell.href }),
      });
    }
    if (fields.length > 0) {
      pushAlignedFields(lines, fields, labelWidth, DETAIL_INDENT, budget, ctx);
    }
  });
};

const pushTableBlock = (lines: string[], block: UiTableBlock, budget: number, ctx: PaintContext): void => {
  if (block.rows.length === 0) {
    pushWrapped(lines, block.empty ?? "(none)", budget, 0, 0, each(dimText), ctx);
    return;
  }
  const colCount = block.columns.length;
  if (colCount === 0) return;

  const headerLabels = block.columns.map((column) => column.label.toUpperCase());
  const normalizedRows = block.rows.map((row) =>
    block.columns.map((_, index) => normalizeTableCell(row[index] ?? "")),
  );
  const anyEmbeddedLineBreak = normalizedRows.some((row) => row.some((cell) => hasLineBreak(cell.text)));
  const widths = headerLabels.map((headerLabel, colIndex) =>
    Math.max(
      displayWidth(headerLabel),
      ...normalizedRows.map((row) => displayWidth(row[colIndex]?.text ?? "")),
    ),
  );
  const totalWidth = widths.reduce((sum, w) => sum + w, 0) + TABLE_GAP_WIDTH * Math.max(0, colCount - 1);

  if (!anyEmbeddedLineBreak && totalWidth <= budget) {
    const header = block.columns
      .map((column, index) => {
        const label = headerLabels[index] ?? "";
        return index === colCount - 1 && column.align !== "right"
          ? label
          : padCell(label, widths[index] ?? 0, column.align);
      })
      .join(TABLE_GAP);
    lines.push(bodyLine(dimText(header), ctx));
    for (const row of normalizedRows) {
      const rendered = row
        .map((cell, index) =>
          paintCell(cell, widths[index] ?? 0, block.columns[index]?.align, index === colCount - 1, ctx),
        )
        .join(TABLE_GAP);
      lines.push(bodyLine(rendered, ctx));
    }
    return;
  }

  // If all columns except the last fit with room to wrap the final column cleanly, wrap only the last column.
  const prefixWidth =
    colCount > 1 ? widths.slice(0, -1).reduce((sum, w) => sum + w, 0) + TABLE_GAP_WIDTH * (colCount - 1) : 0;
  const lastBudget = budget - prefixWidth;
  const lastCol = block.columns[colCount - 1];
  const lastHeaderLabel = headerLabels[colCount - 1] ?? "";
  const minLast = Math.max(displayWidth(lastHeaderLabel), Math.min(MIN_LAST_COLUMN_WIDTH, budget));
  const prefixHasLineBreak = normalizedRows.some((row) =>
    row.slice(0, -1).some((cell) => hasLineBreak(cell.text)),
  );

  if (colCount > 1 && !prefixHasLineBreak && lastCol?.align !== "right" && lastBudget >= minLast) {
    const header = [
      ...block.columns
        .slice(0, -1)
        .map((column, index) => padCell(headerLabels[index] ?? "", widths[index] ?? 0, column.align)),
      lastHeaderLabel,
    ].join(TABLE_GAP);
    lines.push(bodyLine(dimText(header), ctx));
    const contPad = " ".repeat(prefixWidth);
    for (const row of normalizedRows) {
      const prefix = row
        .slice(0, -1)
        .map((cell, index) => paintCell(cell, widths[index] ?? 0, block.columns[index]?.align, false, ctx))
        .join(TABLE_GAP);
      const lastCell = row[colCount - 1] ?? { text: "" };
      const lastStyle = makeSegmentStyle(lastCell, ctx);
      const wrapped = wrapToWidth(lastCell.text, lastBudget);
      wrapped.forEach((segment, index) => {
        const painted = lastStyle === undefined ? segment : lastStyle(segment);
        if (index === 0) lines.push(bodyLine(`${prefix}${TABLE_GAP}${painted}`, ctx));
        else lines.push(bodyLine(`${contPad}${painted}`, ctx));
      });
    }
    return;
  }

  pushStackedTable(lines, block, normalizedRows, budget, ctx);
};

const pushKvBlock = (lines: string[], block: UiKvBlock, budget: number, ctx: PaintContext): void => {
  if (block.items.length === 0) {
    pushWrapped(lines, block.empty ?? "(none)", budget, 0, 0, each(dimText), ctx);
    return;
  }
  const labelWidth = fieldLabelWidth(
    block.items.map((item) => item.label),
    budget,
  );
  block.items.forEach((item, index) => {
    const displayValue = item.tone === undefined ? item.value : `${toneGlyph(item.tone)} ${item.value}`;
    const valueStyle = makeSegmentStyle(item, ctx);
    const wrapped = wrapFieldToWidth(item.label, displayValue, labelWidth, budget);
    const prefix = `${padEndToWidth(item.label, labelWidth)} : `;
    const stackedHeader = `${item.label} :`;
    wrapped.forEach((segment, segIndex) => {
      if (segIndex === 0 && segment.startsWith(prefix)) {
        const valuePart = segment.slice(prefix.length);
        lines.push(
          bodyLine(`${dimText(prefix)}${valueStyle === undefined ? valuePart : valueStyle(valuePart)}`, ctx),
        );
        return;
      }
      if (segIndex === 0 && (segment === stackedHeader || segment.endsWith(" :"))) {
        lines.push(bodyLine(dimText(segment), ctx));
        return;
      }
      const match = segment.match(/^(\s*)(.*)$/u);
      const leading = match?.[1] ?? "";
      const rest = match?.[2] ?? segment;
      lines.push(bodyLine(`${leading}${valueStyle === undefined ? rest : valueStyle(rest)}`, ctx));
    });
    if (item.detail !== undefined)
      pushWrapped(lines, item.detail, budget, DETAIL_INDENT, 0, each(dimText), ctx);
    if (item.remedy !== undefined) pushRemedy(lines, item.remedy, budget, DETAIL_INDENT, ctx);
    const next = block.items[index + 1];
    if (
      next !== undefined &&
      (item.detail !== undefined ||
        item.remedy !== undefined ||
        next.detail !== undefined ||
        next.remedy !== undefined)
    ) {
      lines.push(bodyLine("", ctx));
    }
  });
};

const pushListBlock = (lines: string[], block: UiListBlock, budget: number, ctx: PaintContext): void => {
  if (block.items.length === 0) {
    pushWrapped(lines, block.empty ?? "(none)", budget, 0, 0, each(dimText), ctx);
    return;
  }
  const bullet = block.style === "bullet";
  for (const rawItem of block.items) {
    const item = typeof rawItem === "string" ? { text: rawItem } : rawItem;
    const prefix = item.tone !== undefined ? `${toneGlyph(item.tone)} ` : bullet ? "• " : "";
    const style = makeSegmentStyle(item, ctx);
    pushWrapped(lines, `${prefix}${item.text}`, budget, 0, displayWidth(prefix), each(style), ctx);
    if (item.detail !== undefined)
      pushWrapped(lines, item.detail, budget, DETAIL_INDENT, 0, each(dimText), ctx);
    if (item.remedy !== undefined) pushRemedy(lines, item.remedy, budget, DETAIL_INDENT, ctx);
  }
};

const pushTextBlock = (lines: string[], block: UiTextBlock, budget: number, ctx: PaintContext): void => {
  const style = makeSegmentStyle({ tone: block.tone, dim: block.dim }, ctx);
  const paint =
    block.codeSpans === true
      ? (segments: ReadonlyArray<string>) =>
          paintCodeSpans(segments, ctx.palette).map((segment) =>
            style === undefined ? segment : style(segment),
          )
      : each(style);
  pushWrapped(lines, block.text, budget, 0, 0, paint, ctx);
};

const pushCodeBlock = (lines: string[], block: UiCodeBlock, ctx: PaintContext): void => {
  for (const line of block.content.split(/\r\n|\r|\n/u)) {
    lines.push(bodyLine(line, ctx));
  }
};

const DIFF_META: Readonly<
  Record<UiDiffKind, { readonly prefix: string; readonly tone?: UiTone; readonly muted?: boolean }>
> = {
  add: { prefix: "+ ", tone: "ok" },
  change: { prefix: "~ ", tone: "warn" },
  remove: { prefix: "- ", tone: "error" },
  unchanged: { prefix: "· ", muted: true },
};

const pushDiffBlock = (lines: string[], block: UiDiffBlock, budget: number, ctx: PaintContext): void => {
  if (block.entries.length === 0) {
    pushWrapped(lines, block.empty ?? "(none)", budget, 0, 0, each(dimText), ctx);
    return;
  }
  for (const entry of block.entries) {
    const meta = DIFF_META[entry.kind];
    const head = `${meta.prefix}${entry.path}`;
    const trailer =
      entry.before !== undefined && entry.after !== undefined
        ? `  ${entry.before} → ${entry.after}`
        : entry.after !== undefined
          ? `  ${entry.after}`
          : entry.before !== undefined
            ? `  ${entry.before}`
            : "";
    const style = makeSegmentStyle({ tone: meta.tone, muted: meta.muted }, ctx);
    if (!hasLineBreak(`${head}${trailer}`) && displayWidth(head) + displayWidth(trailer) <= budget) {
      const paintedHead = style === undefined ? head : style(head);
      lines.push(bodyLine(`${paintedHead}${trailer.length === 0 ? "" : dimText(trailer)}`, ctx));
    } else {
      pushWrapped(lines, `${head}${trailer}`, budget, 0, displayWidth(meta.prefix), each(style), ctx);
    }
    if (entry.detail !== undefined)
      pushWrapped(lines, entry.detail, budget, DETAIL_INDENT, 0, each(dimText), ctx);
  }
};

const pushCalloutBlock = (
  lines: string[],
  block: UiCalloutBlock,
  budget: number,
  ctx: PaintContext,
): void => {
  const glyph = toneGlyph(block.tone);
  const glyphPrefix = `${glyph} `;
  const hang = displayWidth(glyphPrefix);
  if (block.title !== undefined) {
    const heading = `${glyphPrefix}${block.title}`;
    const inline = `${heading}  ${block.body}`;
    if (!hasLineBreak(inline) && displayWidth(inline) <= budget) {
      const paintedTitle = paintToneBold(block.tone, heading, ctx.palette);
      const paintedBody = paintCodeSpans([block.body], ctx.palette)[0] ?? block.body;
      lines.push(bodyLine(`${paintedTitle}  ${paintedBody}`, ctx));
    } else {
      pushWrapped(
        lines,
        heading,
        budget,
        0,
        hang,
        each((seg) => paintToneBold(block.tone, seg, ctx.palette)),
        ctx,
      );
      pushWrapped(
        lines,
        block.body,
        budget,
        DETAIL_INDENT,
        0,
        (segments) => paintCodeSpans(segments, ctx.palette),
        ctx,
      );
    }
  } else {
    const segments = wrapToWidth(block.body, Math.max(1, budget - hang));
    const painted = paintCodeSpans(segments, ctx.palette);
    const paintedGlyph = paintTone(block.tone, glyph, ctx.palette);
    const pad = " ".repeat(hang);
    painted.forEach((segment, index) => {
      lines.push(bodyLine(index === 0 ? `${paintedGlyph} ${segment}` : `${pad}${segment}`, ctx));
    });
  }
  if (block.remedy !== undefined) pushRemedy(lines, block.remedy, budget, DETAIL_INDENT, ctx);
};

const pushBlock = (lines: string[], block: UiBlock, budget: number, ctx: PaintContext): void => {
  switch (block._tag) {
    case "rows":
      pushRowsBlock(lines, block, budget, ctx);
      return;
    case "table":
      pushTableBlock(lines, block, budget, ctx);
      return;
    case "kv":
      pushKvBlock(lines, block, budget, ctx);
      return;
    case "list":
      pushListBlock(lines, block, budget, ctx);
      return;
    case "text":
      pushTextBlock(lines, block, budget, ctx);
      return;
    case "code":
      pushCodeBlock(lines, block, ctx);
      return;
    case "diff":
      pushDiffBlock(lines, block, budget, ctx);
      return;
    case "callout":
      pushCalloutBlock(lines, block, budget, ctx);
      return;
    default:
      block satisfies never;
  }
};

const pushSection = (lines: string[], section: UiSection, budget: number, ctx: PaintContext): void => {
  lines.push(bodyLine("", ctx));
  const title = section.tone === undefined ? section.title : `${toneGlyph(section.tone)} ${section.title}`;
  pushWrapped(lines, title, budget, 0, 0, each(dimText), ctx);
  if (section.blocks.length === 0) {
    pushWrapped(lines, "(none)", budget, DETAIL_INDENT, 0, each(dimText), ctx);
    return;
  }
  section.blocks.forEach((block, index) => {
    if (index > 0) lines.push(bodyLine("", ctx));
    pushBlock(lines, block, budget, ctx);
  });
};

const formatCompactDocument = (doc: UiDocument, options: UiPaintOptions): string => {
  const width = resolveSummaryWidth(options.columns);
  const budget = width - RAIL_WIDTH;
  const ctx: PaintContext = { ...options, compact: true };
  const lines: string[] = [];

  const blocks = doc.blocks ?? [];
  const nextSteps = doc.nextSteps ?? [];
  const glyph = doc.tone === undefined ? "" : `${toneGlyph(doc.tone)} `;
  const titleRaw = truncateToWidth(`${glyph}${doc.title}`, Math.max(1, width));
  const styledTitle =
    doc.tone === undefined
      ? `${options.palette.bold}${titleRaw}${options.palette.reset}`
      : paintToneBold(doc.tone, titleRaw, options.palette);

  const inlineCandidate =
    doc.subtitle !== undefined
      ? doc.subtitle
      : blocks.length === 0 && nextSteps.length === 0 && doc.footer !== undefined && doc.footer.length > 0
        ? doc.footer
        : undefined;
  const footerInlined = doc.subtitle === undefined && inlineCandidate !== undefined;

  if (
    inlineCandidate !== undefined &&
    !hasLineBreak(`${titleRaw}  ${inlineCandidate}`) &&
    displayWidth(titleRaw) + 2 + displayWidth(inlineCandidate) <= width
  ) {
    lines.push(`${styledTitle}  ${dimText(inlineCandidate)}`);
  } else {
    lines.push(styledTitle);
    if (doc.subtitle !== undefined) {
      pushWrapped(lines, doc.subtitle, budget, 0, 0, each(dimText), ctx);
    }
  }

  for (const block of blocks) {
    pushBlock(lines, block, budget, ctx);
  }

  for (const step of nextSteps) {
    pushWrapped(
      lines,
      step,
      budget,
      0,
      displayWidth(REMEDY_ARROW),
      (segments) =>
        segments.map((segment, index) =>
          index === 0
            ? `${dimText(REMEDY_ARROW)}${cyanText(segment, options.palette)}`
            : cyanText(segment, options.palette),
        ),
      ctx,
    );
  }

  if (!footerInlined && doc.footer !== undefined && doc.footer.length > 0) {
    pushWrapped(lines, doc.footer, budget, 0, 0, each(dimText), ctx);
  }

  return lines.join("\n");
};

export const formatPreparedRailDocument = (doc: UiDocument, options: UiPaintOptions): string => {
  if (doc.variant === "compact" && (doc.sections === undefined || doc.sections.length === 0)) {
    return formatCompactDocument(doc, options);
  }
  const width = resolveSummaryWidth(options.columns);
  const budget = width - RAIL_WIDTH;
  const ctx: PaintContext = { ...options, compact: false };
  const lines: string[] = [];

  const title = truncateToWidth(doc.title, Math.max(1, width - 3));
  const styledTitle =
    doc.tone === undefined
      ? `${options.palette.bold}${title}${options.palette.reset}`
      : paintToneBold(doc.tone, title, options.palette);
  lines.push(`${paintRail("╭─", options.palette)} ${styledTitle}`);

  if (doc.subtitle !== undefined) {
    pushWrapped(lines, doc.subtitle, budget, 0, 0, each(dimText), ctx);
  }

  const blocks = doc.blocks ?? [];
  if (blocks.length > 0) {
    if (doc.subtitle !== undefined) lines.push(bodyLine("", ctx));
    blocks.forEach((block, index) => {
      if (index > 0) lines.push(bodyLine("", ctx));
      pushBlock(lines, block, budget, ctx);
    });
  }

  for (const section of doc.sections ?? []) {
    pushSection(lines, section, budget, ctx);
  }

  const hasBody = doc.subtitle !== undefined || blocks.length > 0 || (doc.sections?.length ?? 0) > 0;
  if (doc.nextSteps !== undefined && doc.nextSteps.length > 0) {
    if (hasBody) lines.push(bodyLine("", ctx));
    lines.push(`${paintRail("├─", options.palette)} ${dimText("next")}`);
    for (const step of doc.nextSteps) {
      pushWrapped(
        lines,
        step,
        budget,
        0,
        0,
        each((line) => cyanText(line, options.palette)),
        ctx,
      );
    }
  }

  const footer = doc.footer ?? "";
  if (footer.length === 0) {
    lines.push(paintRail("╰─", options.palette));
  } else {
    wrapToWidth(footer, Math.max(1, width - 3)).forEach((segment, index) => {
      lines.push(
        index === 0 ? `${paintRail("╰─", options.palette)} ${dimText(segment)}` : `   ${dimText(segment)}`,
      );
    });
  }
  return lines.join("\n");
};
