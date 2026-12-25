import { choiceDescription } from "./prompt-choice.ts";
import type { PromptDriverRequestLike, RenderableLike, RendererLike } from "./prompt-driver-types.ts";
import type { PromptDisposer } from "./prompt-listeners.ts";
import { addSelectList } from "./prompt-select-list.ts";
import type { PromptModuleLike } from "./prompt-theme.ts";
import { SELECT_PREVIEW_LAYOUT } from "./select-preview-layout.ts";

export const hasDescribedChoices = (choices: ReadonlyArray<unknown>): boolean =>
  choices.some((choice) => (choiceDescription(choice) ?? "").trim() !== "");

export const selectPanelMaxCols = (request: PromptDriverRequestLike): number =>
  hasDescribedChoices(request.choices ?? request.prompt.choices ?? []) ? SELECT_PREVIEW_LAYOUT.PANEL_MAX : 72;

export const addSelectControl = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  panel: RenderableLike,
  request: PromptDriverRequestLike,
  done: (value: string) => void,
  extraChromeRows?: () => number,
): PromptDisposer => {
  const choices = request.choices ?? request.prompt.choices ?? [];
  return addSelectList(mod, renderer, panel, request, done, hasDescribedChoices(choices), extraChromeRows);
};
