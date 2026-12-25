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
  UiTableColumn,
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
  toneForeground,
  toneGlyph,
  truncateToWidth,
  wrapFieldToWidth,
  wrapIndentedToWidth,
  wrapToWidth,
  wrapVerbatimToWidth,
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
  const href = options.hyperlinks ? input.href : undefined;
  if (tone === undefined && !muted && href === undefined) return undefined;
  return (segment) => {
    const toned = tone === undefined ? segment : paintTone(tone, segment, options.palette);
    const dimmed = muted ? dimText(toned) : toned;
    return href === undefined ? dimmed : hyperlink(dimmed, href);
  };
};

const makeStyledSegments = (
  input: {
    readonly tone?: UiTone | undefined;
    readonly muted?: boolean | undefined;
    readonly href?: string | undefined;
    readonly dim?: boolean | undefined;
    readonly codeSpans?: boolean | undefined;
  },
  options: UiPaintOptions,
): ((segments: ReadonlyArray<string>) => ReadonlyArray<string>) => {
  const style = makeSegmentStyle(input, options);
  if (input.codeSpans !== true) return each(style);
  const restoreFg =
    input.tone === undefined ? options.palette.defaultFg : toneForeground(input.tone, options.palette);
  return (segments) => {
    const withCode = paintCodeSpans(segments, options.palette, restoreFg);
    return style === undefined ? withCode : withCode.map(style);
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

/** Paint one wrapped `label : value` field, dimming the label and styling only the value. */
const pushField = (
  lines: string[],
  label: string,
  value: string,
  labelWidth: number,
  indent: number,
  budget: number,
  paintValues: (segments: ReadonlyArray<string>) => ReadonlyArray<string>,
  ctx: PaintContext,
): void => {
  const pad = " ".repeat(indent);
  const prefix = `${padEndToWidth(label, labelWidth)} : `;
  const wrapped = wrapFieldToWidth(label, value, labelWidth, Math.max(1, budget - indent));
  const isInline = wrapped[0]?.startsWith(prefix) === true;
  const headerEnd = isInline ? -1 : wrapped.findIndex((segment) => segment.endsWith(" :"));
  const entries = wrapped.map((segment, index) => {
    if (isInline && index === 0) {
      return { kind: "inline" as const, text: segment.slice(prefix.length) };
    }
    if (!isInline && index <= headerEnd) {
      return { kind: "header" as const, text: segment };
    }
    const match = segment.match(/^(\s*)(.*)$/u);
    return { kind: "cont" as const, leading: match?.[1] ?? "", text: match?.[2] ?? segment };
  });
  const valueTexts = entries.filter((entry) => entry.kind !== "header").map((entry) => entry.text);
  const styledValues = paintValues(valueTexts);
  let valueIndex = 0;
  for (const entry of entries) {
    if (entry.kind === "header") {
      lines.push(bodyLine(`${pad}${dimText(entry.text)}`, ctx));
    } else if (entry.kind === "inline") {
      lines.push(bodyLine(`${pad}${dimText(prefix)}${styledValues[valueIndex++] ?? ""}`, ctx));
    } else {
      lines.push(bodyLine(`${pad}${entry.leading}${styledValues[valueIndex++] ?? ""}`, ctx));
    }
  }
};

const pushAlignedFields = (
  lines: string[],
  fields: ReadonlyArray<UiField>,
  labelWidth: number,
  indent: number,
  budget: number,
  ctx: PaintContext,
): void => {
  for (const field of fields) {
    const href = ctx.hyperlinks ? field.href : undefined;
    const paintValues = each(href === undefined ? undefined : (segment) => hyperlink(segment, href));
    pushField(lines, field.label, field.value, labelWidth, indent, budget, paintValues, ctx);
  }
};

const rowHasBody = (row: UiRow): boolean =>
  (row.fields !== undefined && row.fields.length > 0) || row.detail !== undefined || row.remedy !== undefined;

/**
 * Paint a tone-styled head with an optional dim secondary trailer (`  value`),
 * preserving the two-space gap and dim value color even when the trailer wraps.
 */
const pushTaggedValueLine = (
  lines: string[],
  head: string,
  trailer: string | undefined,
  hang: number,
  headStyle: Style | undefined,
  budget: number,
  ctx: PaintContext,
): void => {
  if (trailer === undefined || trailer.trim().length === 0) {
    pushWrapped(lines, head, budget, 0, hang, each(headStyle), ctx);
    return;
  }
  const paintedHead = headStyle === undefined ? head : headStyle(head);
  if (
    !hasLineBreak(head) &&
    !hasLineBreak(trailer) &&
    displayWidth(head) + 2 + displayWidth(trailer) <= budget
  ) {
    lines.push(bodyLine(`${paintedHead}${dimText(`  ${trailer}`)}`, ctx));
    return;
  }
  const valueIndent = Math.max(hang, DETAIL_INDENT);
  const inlineBudget = budget - displayWidth(head) - 2;
  if (!hasLineBreak(head) && inlineBudget > 0) {
    const rawLines = trailer.split(/\r\n|\r|\n/u).filter((part) => part.trim().length > 0);
    const firstRaw = rawLines[0];
    if (firstRaw !== undefined) {
      const tokens = firstRaw.split(/\s+/).filter((token) => token.length > 0);
      const firstToken = tokens[0];
      if (firstToken !== undefined && displayWidth(firstToken) <= inlineBudget) {
        let firstLine = firstToken;
        let consumed = 1;
        while (consumed < tokens.length) {
          const candidate = `${firstLine} ${tokens[consumed]}`;
          if (displayWidth(candidate) > inlineBudget) break;
          firstLine = candidate;
          consumed += 1;
        }
        lines.push(bodyLine(`${paintedHead}${dimText(`  ${firstLine}`)}`, ctx));
        const restFirst = tokens.slice(consumed).join(" ");
        const remaining = [...(restFirst.length > 0 ? [restFirst] : []), ...rawLines.slice(1)].join("\n");
        if (remaining.length > 0) {
          pushWrapped(lines, remaining, budget, valueIndent, 0, each(dimText), ctx);
        }
        return;
      }
    }
  }
  pushWrapped(lines, head, budget, 0, hang, each(headStyle), ctx);
  pushWrapped(lines, trailer, budget, valueIndent, 0, each(dimText), ctx);
};

const pushRowHead = (lines: string[], row: UiRow, budget: number, ctx: PaintContext): void => {
  const glyph = row.tone === undefined ? "" : `${toneGlyph(row.tone)} `;
  const head = `${glyph}${row.label}`;
  const labelStyle = makeSegmentStyle(row, ctx);
  pushTaggedValueLine(lines, head, row.value, displayWidth(glyph), labelStyle, budget, ctx);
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
  readonly codeSpans?: boolean | undefined;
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
    ...(cell.codeSpans === undefined ? {} : { codeSpans: cell.codeSpans }),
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
  const painted = makeStyledSegments(cell, options)([cell.text])[0] ?? cell.text;
  if (isLast && align !== "right") return painted;
  const pad = " ".repeat(Math.max(0, width - displayWidth(cell.text)));
  return align === "right" ? `${pad}${painted}` : `${painted}${pad}`;
};

const flattenLineBreaks = (text: string): string => text.replace(/\r\n|\r|\n/gu, " ");

const pushStackedTable = (
  lines: string[],
  columns: ReadonlyArray<UiTableColumn>,
  normalizedRows: ReadonlyArray<ReadonlyArray<NormalizedCell>>,
  budget: number,
  ctx: PaintContext,
): void => {
  const fieldLabels = columns.slice(1).map((column, index) => {
    const label = column.label.toLowerCase();
    return label.length > 0 ? label : `column ${index + 2}`;
  });
  const labelWidth = fieldLabelWidth(fieldLabels, Math.max(1, budget - DETAIL_INDENT));
  normalizedRows.forEach((row, rowIndex) => {
    if (rowIndex > 0) lines.push(bodyLine("", ctx));
    const head = row[0] ?? { text: "" };
    pushWrapped(lines, head.text, budget, 0, 0, makeStyledSegments(head, ctx), ctx);
    for (let col = 1; col < columns.length; col += 1) {
      const cell = row[col];
      if (cell === undefined || cell.text.length === 0) continue;
      pushField(
        lines,
        fieldLabels[col - 1] ?? `column ${col + 1}`,
        cell.text,
        labelWidth,
        DETAIL_INDENT,
        budget,
        makeStyledSegments(cell, ctx),
        ctx,
      );
    }
  });
};

const pushTableBlock = (lines: string[], block: UiTableBlock, budget: number, ctx: PaintContext): void => {
  if (block.rows.length === 0) {
    pushWrapped(lines, block.empty ?? "(none)", budget, 0, 0, each(dimText), ctx);
    return;
  }
  const colCount = Math.max(block.columns.length, ...block.rows.map((row) => row.length));
  if (colCount === 0) return;

  const columns: ReadonlyArray<UiTableColumn> = Array.from({ length: colCount }, (_, index) => {
    const column = block.columns[index];
    return column === undefined ? { label: "" } : { ...column, label: flattenLineBreaks(column.label) };
  });
  const headerLabels = columns.map((column) => column.label.toUpperCase());
  const hasHeader = headerLabels.some((label) => label.length > 0);
  const normalizedRows = block.rows.map((row) =>
    columns.map((_, index) => normalizeTableCell(row[index] ?? "")),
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
    if (hasHeader) {
      const header = columns
        .map((column, index) => {
          const label = headerLabels[index] ?? "";
          return index === colCount - 1 && column.align !== "right"
            ? label
            : padCell(label, widths[index] ?? 0, column.align);
        })
        .join(TABLE_GAP);
      lines.push(bodyLine(dimText(header), ctx));
    }
    for (const row of normalizedRows) {
      const rendered = row
        .map((cell, index) =>
          paintCell(cell, widths[index] ?? 0, columns[index]?.align, index === colCount - 1, ctx),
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
  const lastCol = columns[colCount - 1];
  const lastHeaderLabel = headerLabels[colCount - 1] ?? "";
  const minLast = Math.max(displayWidth(lastHeaderLabel), Math.min(MIN_LAST_COLUMN_WIDTH, budget));
  const prefixHasLineBreak = normalizedRows.some((row) =>
    row.slice(0, -1).some((cell) => hasLineBreak(cell.text)),
  );

  if (colCount > 1 && !prefixHasLineBreak && lastCol?.align !== "right" && lastBudget >= minLast) {
    if (hasHeader) {
      const header = [
        ...columns
          .slice(0, -1)
          .map((column, index) => padCell(headerLabels[index] ?? "", widths[index] ?? 0, column.align)),
        lastHeaderLabel,
      ].join(TABLE_GAP);
      lines.push(bodyLine(dimText(header), ctx));
    }
    const contPad = " ".repeat(prefixWidth);
    for (const row of normalizedRows) {
      const prefix = row
        .slice(0, -1)
        .map((cell, index) => paintCell(cell, widths[index] ?? 0, columns[index]?.align, false, ctx))
        .join(TABLE_GAP);
      const lastCell = row[colCount - 1] ?? { text: "" };
      const wrapped = wrapToWidth(lastCell.text, lastBudget);
      makeStyledSegments(
        lastCell,
        ctx,
      )(wrapped).forEach((painted, index) => {
        if (index === 0) lines.push(bodyLine(`${prefix}${TABLE_GAP}${painted}`, ctx));
        else lines.push(bodyLine(`${contPad}${painted}`, ctx));
      });
    }
    return;
  }

  pushStackedTable(lines, columns, normalizedRows, budget, ctx);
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
    pushField(lines, item.label, displayValue, labelWidth, 0, budget, makeStyledSegments(item, ctx), ctx);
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
    pushWrapped(
      lines,
      `${prefix}${item.text}`,
      budget,
      0,
      displayWidth(prefix),
      makeStyledSegments(item, ctx),
      ctx,
    );
    if (item.detail !== undefined)
      pushWrapped(lines, item.detail, budget, DETAIL_INDENT, 0, each(dimText), ctx);
    if (item.remedy !== undefined) pushRemedy(lines, item.remedy, budget, DETAIL_INDENT, ctx);
  }
};

const pushTextBlock = (lines: string[], block: UiTextBlock, budget: number, ctx: PaintContext): void => {
  pushWrapped(lines, block.text, budget, 0, 0, makeStyledSegments(block, ctx), ctx);
};

const YAML_COMMENT_LINE = /^(\s*)(#.*)$/u;
const YAML_DOC_MARKER = /^(\s*)(---|\.\.\.)(\s*)$/u;
const YAML_SEQ_PREFIX = /^(\s*)(-)(?:(\s+)(.*))?$/u;
const YAML_MAPPING_LINE =
  /^(\s*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^#\s"'[\]{}](?:[^:\n]|:(?!\s|$))*?)(:)(?:(\s+)(.*))?$/u;
const YAML_BLOCK_SCALAR = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:\s+#.*)?$/u;
const JSON_STRUCTURAL_LINE = /^(\s*)([[\]{}],?)(\s*)$/u;
const JSON_MAPPING_LINE = /^(\s*)("(?:[^"\\]|\\.)*")(\s*:)(\s*)(.*)$/u;

const normalizeTabs = (line: string): string => (line.includes("\t") ? line.replace(/\t/gu, "  ") : line);

const pushWrappedStructuredValue = (
  lines: string[],
  rawPrefix: string,
  paintedPrefix: string,
  value: string,
  baseIndent: number,
  budget: number,
  ctx: PaintContext,
): void => {
  const prefixWidth = displayWidth(rawPrefix);
  const inlineBudget = budget - prefixWidth;
  if (inlineBudget > 0 && displayWidth(value) <= inlineBudget) {
    lines.push(bodyLine(`${paintedPrefix}${value}`, ctx));
    return;
  }
  const contIndentWidth = Math.min(baseIndent + 2, Math.max(0, budget - 8));
  const contIndent = " ".repeat(contIndentWidth);
  const contBudget = Math.max(1, budget - contIndentWidth);
  const firstToken = value.split(" ")[0] ?? "";
  if (inlineBudget > 0 && firstToken.length > 0 && displayWidth(firstToken) <= inlineBudget) {
    const firstChunk = wrapVerbatimToWidth(value, inlineBudget)[0] ?? "";
    const rest = value.slice(firstChunk.length).trimStart();
    lines.push(bodyLine(`${paintedPrefix}${firstChunk}`, ctx));
    if (rest.length > 0) {
      for (const seg of wrapVerbatimToWidth(rest, contBudget)) {
        lines.push(bodyLine(`${contIndent}${seg}`, ctx));
      }
    }
    return;
  }
  lines.push(bodyLine(paintedPrefix.trimEnd(), ctx));
  for (const seg of wrapVerbatimToWidth(value, contBudget)) {
    lines.push(bodyLine(`${contIndent}${seg}`, ctx));
  }
};

const pushYamlCodeLines = (
  lines: string[],
  rawLines: ReadonlyArray<string>,
  budget: number,
  ctx: PaintContext,
): void => {
  let blockScalarIndent: number | undefined;
  for (const rawLine of rawLines) {
    const raw = normalizeTabs(rawLine);
    if (raw.trim().length === 0) {
      lines.push(bodyLine("", ctx));
      continue;
    }
    const lineIndent = raw.match(/^\s*/u)?.[0].length ?? 0;
    if (blockScalarIndent !== undefined) {
      if (lineIndent > blockScalarIndent) {
        for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
        continue;
      }
      blockScalarIndent = undefined;
    }
    const comment = raw.match(YAML_COMMENT_LINE);
    if (comment !== null) {
      const indent = comment[1] ?? "";
      const body = comment[2] ?? "";
      const indentW = displayWidth(indent);
      if (displayWidth(raw) <= budget) {
        lines.push(bodyLine(`${indent}${dimText(body)}`, ctx));
      } else {
        const prefix = indentW + 4 < budget ? indent : "";
        const segs = wrapVerbatimToWidth(body, Math.max(1, budget - displayWidth(prefix)));
        for (const seg of segs) lines.push(bodyLine(`${prefix}${dimText(seg)}`, ctx));
      }
      continue;
    }
    if (YAML_DOC_MARKER.test(raw)) {
      for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(dimText(seg), ctx));
      continue;
    }
    let rawLead = "";
    let paintedLead = "";
    let lastDashColumn = lineIndent;
    let rest = raw;
    let seqMatch = rest.match(YAML_SEQ_PREFIX);
    while (seqMatch !== null) {
      const indent = seqMatch[1] ?? "";
      const dash = seqMatch[2] ?? "-";
      const sep = seqMatch[3] ?? "";
      lastDashColumn = displayWidth(rawLead) + displayWidth(indent);
      rawLead += `${indent}${dash}${sep}`;
      paintedLead += `${indent}${dimText(dash)}${sep}`;
      rest = seqMatch[4] ?? "";
      seqMatch = rest.match(YAML_SEQ_PREFIX);
    }
    const mapMatch = rest.match(YAML_MAPPING_LINE);
    if (mapMatch !== null) {
      const indent = mapMatch[1] ?? "";
      const key = mapMatch[2] ?? "";
      const colon = mapMatch[3] ?? ":";
      const sep = mapMatch[4] ?? "";
      const value = mapMatch[5] ?? "";
      const fullRawPrefix = `${rawLead}${indent}${key}${colon}${sep}`;
      const fullPaintedPrefix = `${paintedLead}${indent}${cyanText(key, ctx.palette)}${dimText(colon)}${sep}`;
      if (value.length > 0 && YAML_BLOCK_SCALAR.test(value.trim())) {
        blockScalarIndent = displayWidth(`${rawLead}${indent}`);
      }
      if (value.length === 0) {
        if (displayWidth(fullRawPrefix) <= budget) {
          lines.push(bodyLine(fullPaintedPrefix, ctx));
        } else {
          for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
        }
      } else if (displayWidth(fullRawPrefix) + displayWidth(value) <= budget) {
        lines.push(bodyLine(`${fullPaintedPrefix}${value}`, ctx));
      } else if (displayWidth(fullRawPrefix.trimEnd()) <= budget) {
        pushWrappedStructuredValue(lines, fullRawPrefix, fullPaintedPrefix, value, lineIndent, budget, ctx);
      } else {
        for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
      }
      continue;
    }
    if (rawLead.length > 0) {
      if (rest.length > 0 && YAML_BLOCK_SCALAR.test(rest.trim())) {
        blockScalarIndent = lastDashColumn;
      }
      if (rest.length === 0) {
        if (displayWidth(rawLead) <= budget) lines.push(bodyLine(paintedLead, ctx));
        else for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
      } else if (displayWidth(rawLead) + displayWidth(rest) <= budget) {
        lines.push(bodyLine(`${paintedLead}${rest}`, ctx));
      } else if (displayWidth(rawLead.trimEnd()) <= budget) {
        pushWrappedStructuredValue(lines, rawLead, paintedLead, rest, lineIndent, budget, ctx);
      } else {
        for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
      }
      continue;
    }
    for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
  }
};

const pushJsonCodeLines = (
  lines: string[],
  rawLines: ReadonlyArray<string>,
  budget: number,
  ctx: PaintContext,
): void => {
  for (const rawLine of rawLines) {
    const raw = normalizeTabs(rawLine);
    if (raw.trim().length === 0) {
      lines.push(bodyLine("", ctx));
      continue;
    }
    const structural = raw.match(JSON_STRUCTURAL_LINE);
    if (structural !== null && displayWidth(raw) <= budget) {
      lines.push(
        bodyLine(`${structural[1] ?? ""}${dimText(structural[2] ?? "")}${structural[3] ?? ""}`, ctx),
      );
      continue;
    }
    const mapMatch = raw.match(JSON_MAPPING_LINE);
    if (mapMatch !== null) {
      const indent = mapMatch[1] ?? "";
      const key = mapMatch[2] ?? "";
      const colon = mapMatch[3] ?? ":";
      const sep = mapMatch[4] ?? "";
      const value = mapMatch[5] ?? "";
      const rawPrefix = `${indent}${key}${colon}${sep}`;
      const paintedPrefix = `${indent}${cyanText(key, ctx.palette)}${dimText(colon)}${sep}`;
      if (displayWidth(rawPrefix) + displayWidth(value) <= budget) {
        lines.push(bodyLine(`${paintedPrefix}${value}`, ctx));
      } else if (displayWidth(rawPrefix.trimEnd()) <= budget) {
        pushWrappedStructuredValue(lines, rawPrefix, paintedPrefix, value, indent.length, budget, ctx);
      } else {
        for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
      }
      continue;
    }
    for (const seg of wrapVerbatimToWidth(raw, budget)) lines.push(bodyLine(seg, ctx));
  }
};

const pushCodeBlock = (lines: string[], block: UiCodeBlock, budget: number, ctx: PaintContext): void => {
  const rawLines = block.content.split(/\r\n|\r|\n/u);
  const lang = block.language?.trim().toLowerCase();
  if (lang === "yaml" || lang === "yml") {
    pushYamlCodeLines(lines, rawLines, budget, ctx);
    return;
  }
  if (lang === "json") {
    pushJsonCodeLines(lines, rawLines, budget, ctx);
    return;
  }
  // Prose and other people's words keep to the box. Any other block stays whole, so it can be copied.
  const pieces = lang === "text" ? rawLines.flatMap((line) => wrapIndentedToWidth(line, budget)) : rawLines;
  for (const line of pieces) {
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
        ? `${entry.before} → ${entry.after}`
        : entry.after !== undefined
          ? entry.after
          : entry.before;
    const style = makeSegmentStyle({ tone: meta.tone, muted: meta.muted }, ctx);
    pushTaggedValueLine(lines, head, trailer, displayWidth(meta.prefix), style, budget, ctx);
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
      pushCodeBlock(lines, block, budget, ctx);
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
  if (ctx.compact) {
    pushWrapped(lines, title, budget, 0, 0, each(dimText), ctx);
  } else if (title.length === 0) {
    lines.push(paintRail("├─", ctx.palette));
  } else {
    const titleBudget = Math.max(1, budget - 1);
    wrapToWidth(title, titleBudget).forEach((segment, index) => {
      lines.push(
        index === 0
          ? `${paintRail("├─", ctx.palette)} ${dimText(segment)}`
          : bodyLine(` ${dimText(segment)}`, ctx),
      );
    });
  }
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
  const titleRaw = truncateToWidth(`${glyph}${flattenLineBreaks(doc.title)}`, Math.max(1, width));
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
  let footerInlined = false;

  if (
    inlineCandidate !== undefined &&
    !hasLineBreak(`${titleRaw}  ${inlineCandidate}`) &&
    displayWidth(titleRaw) + 2 + displayWidth(inlineCandidate) <= width
  ) {
    lines.push(`${styledTitle}  ${dimText(inlineCandidate)}`);
    footerInlined = doc.subtitle === undefined;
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

  const title = truncateToWidth(flattenLineBreaks(doc.title), Math.max(1, width - 3));
  // `info` reports no verdict, so the title keeps the default foreground.
  const styledTitle =
    doc.tone === undefined || doc.tone === "info"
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
    lines.push(`${paintRail("├─", options.palette)} ${dimText("Next")}`);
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
