/**
 * Typed grouped-summary model and the decorated formatter for the default
 * `lando` TTY renderer. Commands build a {@link SummaryDocument} from their
 * typed result and hand it to {@link formatSummary}; the boundary calls this
 * only in the decorated path (`lando` mode on a TTY), so `plain`/`json`/non-TTY
 * keep their existing undecorated output.
 *
 * The formatter paints already-redacted values; callers may pass `options.redact` so fields are masked before SGR. Redaction never rewrites painted output.
 */

import {
  REMEDY_ARROW,
  type SummaryTone,
  boxBody,
  boxBottom,
  boxSeparator,
  boxTop,
  dimText,
  escapeTerminalControls,
  fieldLabelWidth,
  hyperlink,
  paintTone,
  resolveSummaryWidth,
  styleBoxBottom,
  styleBoxFooter,
  styleBoxSeparator,
  styleBoxTop,
  toneChip,
  wrapFieldToWidth,
  wrapToWidth,
} from "./console-layout.ts";

import { type TerminalPalette, terminalPalette } from "./palette.ts";
import { formatPreparedQuietSummary } from "./summary-quiet.ts";
import { formatPreparedRailSummary } from "./summary-rail.ts";

export type { SummaryTone };

export const worstSummaryTone = (tones: ReadonlyArray<SummaryTone>): SummaryTone => {
  if (tones.includes("error")) return "error";
  if (tones.includes("warn")) return "warn";
  if (tones.includes("pending")) return "warn";
  if (tones.includes("skipped")) return "warn";
  if (tones.includes("ok")) return "ok";
  return "info";
};

export interface SummaryField {
  readonly label: string;
  readonly value: string;
}

export interface SummaryRow {
  readonly label: string;
  readonly tone?: SummaryTone;
  readonly value?: string;
  readonly detail?: string;
  /** Suggested fix, painted as a hanging `↳` line after fields and detail. */
  readonly remedy?: string;
  readonly fields?: ReadonlyArray<SummaryField>;
  readonly href?: string;
  readonly muted?: boolean;
}

export interface SummarySection {
  readonly title: string;
  readonly tone?: SummaryTone;
  readonly rows: ReadonlyArray<SummaryRow>;
  readonly notes?: ReadonlyArray<string>;
}

const BUILTIN_NEXT_COMMANDS = {
  info: "lando info",
  logs: "lando logs",
  exec: "lando exec <service> -- <command>",
} as const;

export type SummaryBuiltinNextCommand = keyof typeof BUILTIN_NEXT_COMMANDS;

export interface SummaryDocument {
  readonly title: string;
  readonly tone?: SummaryTone;
  readonly subtitle?: string;
  readonly sections: ReadonlyArray<SummarySection>;
  readonly nextSteps?: ReadonlyArray<string>;
  /** Finite public command hints; arbitrary text belongs in redacted nextSteps. */
  readonly nextCommands?: ReadonlyArray<SummaryBuiltinNextCommand>;
  readonly footer?: string;
}

export interface FormatSummaryOptions {
  readonly color?: boolean;
  readonly hyperlinks?: boolean;
  readonly columns?: number | undefined;
  /** Applied to arbitrary document text before paint so SGR is never redacted. */
  readonly redact?: ((text: string) => string) | undefined;
}

export interface SummaryPaintOptions {
  readonly palette: TerminalPalette;
  readonly hyperlinks: boolean;
  readonly columns: number | undefined;
}

/** Redact arbitrary summary text, retaining tones and finite public command ids. */
export const redactSummaryDocument = (
  doc: SummaryDocument,
  redact: (text: string) => string,
): SummaryDocument => ({
  title: redact(doc.title),
  ...(doc.tone === undefined ? {} : { tone: doc.tone }),
  ...(doc.subtitle === undefined ? {} : { subtitle: redact(doc.subtitle) }),
  sections: doc.sections.map((section) => ({
    title: redact(section.title),
    ...(section.tone === undefined ? {} : { tone: section.tone }),
    rows: section.rows.map((row) => ({
      label: redact(row.label),
      ...(row.tone === undefined ? {} : { tone: row.tone }),
      ...(row.value === undefined ? {} : { value: redact(row.value) }),
      ...(row.detail === undefined ? {} : { detail: redact(row.detail) }),
      ...(row.remedy === undefined ? {} : { remedy: redact(row.remedy) }),
      ...(row.href === undefined ? {} : { href: redact(row.href) }),
      ...(row.muted === undefined ? {} : { muted: row.muted }),
      ...(row.fields === undefined
        ? {}
        : {
            fields: row.fields.map((field) => ({
              label: redact(field.label),
              value: redact(field.value),
            })),
          }),
    })),
    ...(section.notes === undefined ? {} : { notes: section.notes.map(redact) }),
  })),
  ...(doc.nextSteps === undefined ? {} : { nextSteps: doc.nextSteps.map(redact) }),
  ...(doc.nextCommands === undefined ? {} : { nextCommands: doc.nextCommands }),
  ...(doc.footer === undefined ? {} : { footer: redact(doc.footer) }),
});

// Expand only renderer-owned vocabulary after redacting every arbitrary string.
// A runtime caller outside TypeScript cannot turn this into a trusted-text escape.
const prepareSummaryDocument = (doc: SummaryDocument, options: FormatSummaryOptions): SummaryDocument => {
  const redact = options.redact;
  const prepared = redactSummaryDocument(doc, (text) =>
    escapeTerminalControls(redact === undefined ? text : redact(text)),
  );
  const commands = (prepared.nextCommands ?? []).flatMap((command) =>
    Object.hasOwn(BUILTIN_NEXT_COMMANDS, command) ? [BUILTIN_NEXT_COMMANDS[command]] : [],
  );
  return commands.length === 0
    ? prepared
    : { ...prepared, nextSteps: [...(prepared.nextSteps ?? []), ...commands] };
};

const headerTitle = (doc: SummaryDocument): string => {
  const chip = doc.tone === undefined ? "" : ` ${toneChip(doc.tone)}`;
  const subtitle = doc.subtitle === undefined ? "" : `  ${doc.subtitle}`;
  return `${doc.title}${chip}${subtitle}`;
};

const sectionTitle = (section: SummarySection): string =>
  section.tone === undefined ? section.title : `${section.title} ${toneChip(section.tone)}`;

const rowHead = (row: SummaryRow): string => {
  const chip = row.tone === undefined ? "" : `${toneChip(row.tone)} `;
  const value = row.value === undefined ? "" : ` · ${row.value}`;
  return `${chip}${row.label}${value}`;
};

const composeRowStyle = (
  row: SummaryRow,
  options: SummaryPaintOptions,
): ((line: string) => string) | undefined => {
  const tone = row.tone;
  const muted = row.muted === true;
  const href = options.hyperlinks === false ? undefined : row.href;
  if (tone === undefined && !muted && href === undefined) return undefined;
  return (line: string) => {
    const toned = tone === undefined ? line : paintTone(tone, line, options.palette);
    const dimmed = muted ? dimText(toned) : toned;
    return href === undefined ? dimmed : hyperlink(dimmed, href);
  };
};

export const formatSummary = (doc: SummaryDocument, options: FormatSummaryOptions = {}): string => {
  const prepared = prepareSummaryDocument(doc, options);
  const palette = terminalPalette(options.color !== false);
  const paint = { palette, hyperlinks: options.hyperlinks !== false, columns: options.columns };
  const detailStyle = (line: string) => styleBoxBottom(line, palette);
  const width = resolveSummaryWidth(options.columns);
  const innerWidth = width - 4;
  const lines: string[] = [];

  const pushBody = (raw: string, indent: number, style: ((line: string) => string) | undefined): void => {
    const pad = " ".repeat(indent);
    for (const segment of wrapToWidth(raw, Math.max(1, innerWidth - indent))) {
      lines.push(boxBody(`${pad}${segment}`, width, style, palette));
    }
  };

  lines.push(styleBoxTop(boxTop(headerTitle(prepared), width), palette));

  for (const section of prepared.sections) {
    lines.push(styleBoxSeparator(boxSeparator(sectionTitle(section), width), palette));
    if (section.rows.length === 0 && (section.notes === undefined || section.notes.length === 0))
      pushBody("(none)", 2, undefined);
    const labelWidth = fieldLabelWidth(
      section.rows.flatMap((row) => row.fields?.map((field) => field.label) ?? []),
      innerWidth - 2,
    );
    for (const row of section.rows) {
      pushBody(rowHead(row), 0, composeRowStyle(row, paint));
      if (row.fields !== undefined && row.fields.length > 0) {
        for (const field of row.fields) {
          for (const segment of wrapFieldToWidth(field.label, field.value, labelWidth, innerWidth - 2)) {
            lines.push(boxBody(`  ${segment}`, width, detailStyle, palette));
          }
        }
      }
      if (row.detail !== undefined) pushBody(row.detail, 2, detailStyle);
      if (row.remedy !== undefined) {
        const [first, ...rest] = wrapToWidth(row.remedy, Math.max(1, innerWidth - 2 - REMEDY_ARROW.length));
        pushBody(`${REMEDY_ARROW}${first ?? ""}`, 2, detailStyle);
        for (const segment of rest) pushBody(segment, 2 + REMEDY_ARROW.length, detailStyle);
      }
    }
    if (section.notes !== undefined) {
      for (const note of section.notes) pushBody(`• ${note}`, 2, detailStyle);
    }
  }

  if (prepared.nextSteps !== undefined && prepared.nextSteps.length > 0) {
    lines.push(styleBoxSeparator(boxSeparator("next steps", width), palette));
    for (const step of prepared.nextSteps) pushBody(`• ${step}`, 2, undefined);
  }

  lines.push(boxBottom(prepared.footer ?? "", width, (line) => styleBoxFooter(line, palette), palette));
  return lines.join("\n");
};

export const formatQuietSummary = (doc: SummaryDocument, options: FormatSummaryOptions = {}): string => {
  const prepared = prepareSummaryDocument(doc, options);
  return formatPreparedQuietSummary(prepared, {
    palette: terminalPalette(options.color !== false),
    hyperlinks: options.hyperlinks !== false,
    columns: options.columns,
  });
};

/** Task-tree rail framing for a static report printed under a live tree. */
export const formatRailSummary = (doc: SummaryDocument, options: FormatSummaryOptions = {}): string => {
  const prepared = prepareSummaryDocument(doc, options);
  return formatPreparedRailSummary(prepared, {
    palette: terminalPalette(options.color !== false),
    hyperlinks: options.hyperlinks !== false,
    columns: options.columns,
  });
};
