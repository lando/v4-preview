import { truncateToWidth, wrapWordsToWidth } from "../terminal-width.ts";

export const SELECT_PREVIEW_LAYOUT = {
  PANEL_MIN: 24,
  PANEL_MAX: 110,
  PANEL_GUTTER: 2,
  INNER_PAD: 4,
  CHROME_ROWS: 6,
  LIST_MIN_COLS: 24,
  PREVIEW_MIN_COLS: 40,
  COL_GAP: 1,
  LIST_VISIBLE_MIN: 8,
  LIST_VISIBLE_MAX: 12,
  PREVIEW_STACK_ROWS: 4,
  ROW_GAP: 1,
} as const;

export type SelectPreviewLayoutInput = {
  readonly cols: number;
  readonly rows: number;
  readonly hasPreview: boolean;
  readonly optionCount: number;
  readonly issueRows: number;
  readonly searchRows: number;
};

export type SelectPreviewLayoutMode = "side" | "stack" | "hide";

export type SelectPreviewLayout = {
  readonly mode: SelectPreviewLayoutMode;
  readonly listRows: number;
  readonly previewRows: number;
  readonly listCols: number;
  readonly previewCols: number;
};

const clamp = (min: number, value: number, max: number): number => Math.min(max, Math.max(min, value));

const assertNever = (value: never): never => {
  throw new Error(`Unexpected select preview mode: ${JSON.stringify(value)}`);
};

const listHeight = (optionCount: number, available: number): number => {
  const { LIST_VISIBLE_MAX } = SELECT_PREVIEW_LAYOUT;
  return clamp(Math.min(optionCount, LIST_VISIBLE_MAX), 2, available);
};

export const resolveSelectPreviewLayout = (input: SelectPreviewLayoutInput): SelectPreviewLayout => {
  const {
    PANEL_MIN,
    PANEL_MAX,
    PANEL_GUTTER,
    INNER_PAD,
    CHROME_ROWS,
    LIST_MIN_COLS,
    PREVIEW_MIN_COLS,
    COL_GAP,
    LIST_VISIBLE_MIN,
    PREVIEW_STACK_ROWS,
    ROW_GAP,
  } = SELECT_PREVIEW_LAYOUT;

  const panelCols = clamp(PANEL_MIN, input.cols - PANEL_GUTTER, PANEL_MAX);
  const innerCols = panelCols - INNER_PAD;
  const innerRows = Math.max(2, input.rows - (CHROME_ROWS + input.issueRows + input.searchRows));
  const sideFits = input.hasPreview && innerCols >= LIST_MIN_COLS + COL_GAP + PREVIEW_MIN_COLS;
  const requiredListRows = Math.min(LIST_VISIBLE_MIN, Math.max(2, input.optionCount));
  const stackFits = input.hasPreview && innerRows >= requiredListRows + ROW_GAP + PREVIEW_STACK_ROWS;
  const mode: SelectPreviewLayoutMode = sideFits ? "side" : stackFits ? "stack" : "hide";

  switch (mode) {
    case "side": {
      const listRows = listHeight(input.optionCount, innerRows);
      return {
        mode,
        listRows,
        previewRows: Math.min(innerRows, Math.max(listRows, PREVIEW_STACK_ROWS)),
        listCols: LIST_MIN_COLS,
        previewCols: innerCols - COL_GAP - LIST_MIN_COLS,
      };
    }
    case "stack": {
      const listRows = listHeight(input.optionCount, innerRows - ROW_GAP - PREVIEW_STACK_ROWS);
      return {
        mode,
        listRows,
        previewRows: PREVIEW_STACK_ROWS,
        listCols: innerCols,
        previewCols: innerCols,
      };
    }
    case "hide": {
      return {
        mode,
        listRows: listHeight(input.optionCount, innerRows),
        previewRows: 0,
        listCols: innerCols,
        previewCols: 0,
      };
    }
    default:
      return assertNever(mode);
  }
};

export type SelectDescriptionWindow = {
  readonly title: readonly string[];
  readonly body: readonly string[];
  readonly height: number;
  readonly offset: number;
  readonly pageSize: number;
  readonly maxOffset: number;
};

const wrapPreviewLines = (text: string, width: number): readonly string[] =>
  text === "" ? [] : text.split(/\r?\n/).flatMap((line) => wrapWordsToWidth(line, width));

/** Fit existing plain-text choice descriptions into the available preview, not the list. */
export const resolveSelectDescriptionWindow = (
  layout: SelectPreviewLayout,
  title: string,
  description: string,
  requestedOffset: number,
): SelectDescriptionWindow => {
  if (layout.mode === "hide" || layout.previewRows === 0) {
    return { title: [], body: [], height: 0, offset: requestedOffset, pageSize: 0, maxOffset: 0 };
  }

  const width = Math.max(1, layout.previewCols);
  const titleLines = layout.mode === "side" ? wrapPreviewLines(title, width) : [];
  const descriptionLines = wrapPreviewLines(description, width);
  const height =
    layout.mode === "side"
      ? Math.min(layout.previewRows, Math.max(layout.listRows, titleLines.length + descriptionLines.length))
      : layout.previewRows;
  // A repeated title must not consume the description's last row. When the
  // description overflows, leave room for at least one text row and the hint.
  let titleRows = Math.min(titleLines.length, Math.max(0, height - (descriptionLines.length > 0 ? 1 : 0)));
  if (descriptionLines.length > height - titleRows && height >= 2)
    titleRows = Math.min(titleRows, height - 2);
  const bodyRows = height - titleRows;
  const overflow = bodyRows > 0 && descriptionLines.length > bodyRows;
  const showHint = overflow && bodyRows > 1;
  const pageSize = showHint ? bodyRows - 1 : bodyRows;
  const maxOffset = overflow ? descriptionLines.length - pageSize : 0;
  const offset = clamp(0, requestedOffset, maxOffset);
  const visible = descriptionLines.slice(offset, offset + pageSize);
  const hint = showHint
    ? truncateToWidth(`PgUp/Dn ${offset + 1}-${offset + visible.length}/${descriptionLines.length}`, width)
    : undefined;
  return {
    title: titleLines.slice(0, titleRows),
    body: hint === undefined ? visible : [...visible, hint],
    height,
    offset,
    pageSize,
    maxOffset,
  };
};
