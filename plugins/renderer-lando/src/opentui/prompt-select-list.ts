import { graphemes } from "../terminal-width.ts";

import { choiceDescription } from "./prompt-choice.ts";
import type {
  KeyEventLike,
  PromptDriverRequestLike,
  RenderableLike,
  RendererLike,
  SelectOptionLike,
} from "./prompt-driver-types.ts";
import { type PromptDisposer, removeListener } from "./prompt-listeners.ts";
import {
  TEXT_BOLD,
  applyMode,
  issueChromeRows,
  printableChar,
  selectFilterStatus,
  selectPanelWidth,
} from "./prompt-select-chrome.ts";
import {
  createSelectFilterState,
  filterSelectChoices,
  highlightSelectChoice,
} from "./prompt-select-state.ts";
import { type PromptModuleLike, promptSelectColors } from "./prompt-theme.ts";
import {
  SELECT_PREVIEW_LAYOUT,
  type SelectDescriptionWindow,
  resolveSelectDescriptionWindow,
  resolveSelectPreviewLayout,
} from "./select-preview-layout.ts";

export const addSelectList = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  panel: RenderableLike,
  request: PromptDriverRequestLike,
  done: (value: string) => void,
  hasPreview: boolean,
  extraChromeRows: () => number = () => 0,
): PromptDisposer => {
  const choices = request.choices ?? request.prompt.choices ?? [];
  const defaultRaw =
    request.initialRaw ??
    request.defaultRaw ??
    (request.prompt.default === undefined ? undefined : String(request.prompt.default));
  let state = createSelectFilterState(choices, defaultRaw, request.omittable === true);
  const catalog = state.catalog;
  const panelCols = () => selectPanelWidth(renderer, hasPreview ? SELECT_PREVIEW_LAYOUT.PANEL_MAX : 72);
  let previewChoice: string | undefined;
  let previewWindow: SelectDescriptionWindow | undefined;
  const resolveLayout = (issueRows: number) =>
    resolveSelectPreviewLayout({
      cols: renderer.width,
      rows: renderer.height,
      hasPreview,
      optionCount: catalog.length,
      issueRows,
      searchRows: extraChromeRows(),
    });
  let layout = resolveLayout(0);

  const body = new mod.BoxRenderable(renderer, {
    id: "lando-prompt-select-body",
    flexDirection: layout.mode === "side" ? "row" : "column",
    gap: 1,
    width: Math.max(10, panelCols() - SELECT_PREVIEW_LAYOUT.INNER_PAD),
  });
  const select = new mod.SelectRenderable(renderer, {
    id: "lando-prompt-select",
    width: layout.listCols,
    height: layout.listRows,
    options: catalog,
    showDescription: false,
    selectedIndex: state.selectedIndex,
    ...promptSelectColors(mod.theme),
    showScrollIndicator: false,
  });
  const preview = new mod.BoxRenderable(renderer, {
    id: "lando-prompt-select-preview",
    flexDirection: "column",
    width: Math.max(1, layout.previewCols),
    height: Math.max(0, layout.previewRows),
  });
  const previewTitle = new mod.TextRenderable(renderer, {
    id: "lando-prompt-select-preview-title",
    content: "",
    fg: mod.theme.text,
    attributes: TEXT_BOLD,
    width: Math.max(1, layout.previewCols),
  });
  const previewBody = new mod.TextRenderable(renderer, {
    id: "lando-prompt-select-preview-body",
    content: "",
    fg: mod.theme.muted,
    width: Math.max(1, layout.previewCols),
  });
  const search = new mod.TextRenderable(renderer, {
    id: "lando-prompt-select-search",
    content: "",
    fg: mod.theme.accent,
    height: 1,
  });
  const empty = new mod.TextRenderable(renderer, {
    id: "lando-prompt-select-empty",
    content: "No matches",
    fg: mod.theme.muted,
    visible: false,
  });
  preview.add?.(previewTitle);
  preview.add?.(previewBody);

  const descriptionFor = (option: SelectOptionLike | undefined): string => {
    if (option === undefined) return "";
    if (option.value === "") return "Leave this option unset.";
    const original = Number(option.value) - 1;
    const choice = choices[original];
    return choice === undefined ? "" : (choiceDescription(choice) ?? "");
  };

  const paintPreview = (index: number, requestedOffset = previewWindow?.offset ?? 0): void => {
    const option = select.options[index];
    const choiceId = option?.value === undefined ? undefined : String(option.value);
    const offset = choiceId === previewChoice ? requestedOffset : 0;
    previewChoice = choiceId;
    const window = resolveSelectDescriptionWindow(layout, option?.name ?? "", descriptionFor(option), offset);
    previewWindow = window;
    const width = Math.max(1, layout.previewCols);
    preview.height = window.height;
    previewTitle.visible = window.title.length > 0;
    previewTitle.content = window.title.join("\n");
    previewTitle.width = width;
    previewTitle.height = window.title.length;
    previewBody.content = window.body.join("\n");
    previewBody.width = width;
    previewBody.height = Math.max(0, window.height - window.title.length);
  };

  const applyLayout = (): void => {
    const issueRows = issueChromeRows(request, panelCols() - SELECT_PREVIEW_LAYOUT.INNER_PAD);
    const outerRows = extraChromeRows();
    const compact =
      issueRows > 0 && renderer.height < SELECT_PREVIEW_LAYOUT.CHROME_ROWS + issueRows + outerRows + 2;
    // Three panel children normally have two gap rows. Reclaim them before
    // sacrificing validation, filter feedback, or the last two choice rows.
    const budgetedIssueRows = compact ? issueRows - 2 : issueRows;
    panel.gap = compact ? 0 : 1;
    layout = resolveLayout(budgetedIssueRows);
    panel.width = panelCols();
    body.width = Math.max(10, panelCols() - SELECT_PREVIEW_LAYOUT.INNER_PAD);
    if (!hasPreview) {
      layout = {
        ...layout,
        listCols: Number(body.width),
        listRows: Math.max(
          2,
          Math.min(
            renderer.height - SELECT_PREVIEW_LAYOUT.CHROME_ROWS - budgetedIssueRows - outerRows,
            catalog.length + 1,
          ),
        ),
      };
    }
    search.width = Number(body.width);
    search.content = selectFilterStatus(
      state.query,
      state.options.length,
      catalog.length,
      Number(body.width),
    );
    select.visible = state.options.length > 0;
    if (select.visible) select.focus?.();
    empty.visible = state.options.length === 0;
    empty.width = layout.listCols;
    empty.height = layout.listRows;
    applyMode(layout, { body, select, preview });
    paintPreview(select.getSelectedIndex());
    renderer.requestRender?.();
  };

  const applyQuery = (query: string): void => {
    state = filterSelectChoices(state, query);
    select.options = state.options;
    if (state.options.length > 0) select.setSelectedIndex?.(state.selectedIndex);
    applyLayout();
  };

  body.add?.(select);
  body.add?.(empty);
  body.add?.(preview);
  panel.add?.(search);
  panel.add?.(body);
  applyLayout();

  const onSelection = (index: number): void => {
    state = highlightSelectChoice(state, index);
    paintPreview(index);
  };
  select.on(mod.SelectRenderableEvents.SELECTION_CHANGED, onSelection);
  select.on(mod.SelectRenderableEvents.ITEM_SELECTED, (index: number) => {
    const option = select.options[index];
    if (option?.value === undefined) return;
    done(String(option.value));
  });

  const onKey = (key: KeyEventLike): void => {
    if (key.defaultPrevented === true) return;
    if (key.name === "pageup" || key.name === "pagedown") {
      if (previewWindow !== undefined && previewWindow.maxOffset > 0) {
        key.preventDefault?.();
        const offset = previewWindow.offset + (key.name === "pageup" ? -1 : 1) * previewWindow.pageSize;
        paintPreview(select.getSelectedIndex(), offset);
        renderer.requestRender?.();
      }
      return;
    }
    if (state.query !== "" && key.name === "escape") {
      key.preventDefault?.();
      applyQuery("");
      return;
    }
    if (key.name === "backspace") {
      if (state.query === "") return;
      key.preventDefault?.();
      applyQuery(graphemes(state.query).slice(0, -1).join(""));
      return;
    }
    const character = printableChar(key);
    if (character === undefined) return;
    key.preventDefault?.();
    applyQuery(`${state.query}${character}`);
  };
  if (renderer.keyInput.prependListener !== undefined) {
    renderer.keyInput.prependListener("keypress", onKey);
  } else {
    renderer.keyInput.on("keypress", onKey);
  }
  const onResize = (): void => {
    applyLayout();
  };
  renderer.on?.("resize", onResize);

  return () => {
    removeListener(select, mod.SelectRenderableEvents.SELECTION_CHANGED, onSelection);
    removeListener(renderer.keyInput, "keypress", onKey);
    renderer.off?.("resize", onResize);
  };
};
