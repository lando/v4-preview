import { truncateToWidth } from "../terminal-width.ts";
import { checkboxOption, formatWizardBreadcrumbs, isYesDefault, readPromptType } from "./prompt-choice.ts";
import type {
  KeyEventLike,
  PromptDriverRequestLike,
  RenderableLike,
  RendererLike,
  SelectOptionLike,
} from "./prompt-driver-types.ts";
import { type PromptDisposer, noopDisposer, removeListener } from "./prompt-listeners.ts";
import {
  TEXT_BOLD,
  issueChromeRows,
  messageBodyChromeRows,
  splitPromptMessage,
  wrapPromptMessageBody,
} from "./prompt-select-chrome.ts";
import { addSelectControl, selectPanelMaxCols } from "./prompt-select-control.ts";
import { type PromptModuleLike, promptSelectColors } from "./prompt-theme.ts";
import { SELECT_PREVIEW_LAYOUT } from "./select-preview-layout.ts";

const panelWidth = (renderer: RendererLike, maxCols = 72): number =>
  Math.max(24, Math.min(maxCols, renderer.width - 2));

const fitTitle = (message: string, width: number): string => truncateToWidth(message, Math.max(4, width - 4));

const formatStepHeader = (step: NonNullable<PromptDriverRequestLike["step"]>): string => {
  const progress = step.total > 1 ? `Step ${step.index} of ${step.total}` : "";
  if (step.header !== undefined && step.header.trim() !== "") {
    return progress === "" ? step.header : `${step.header} · ${progress}`;
  }
  return progress;
};

const controlHintText = (type: string, request: PromptDriverRequestLike): string | undefined => {
  const canGoBack = request.step?.canGoBack === true;
  if (type === "confirm") {
    const parts = ["←/→ toggle", "y/n", "Enter confirm"];
    if (request.omittable === true) parts.push("s skip");
    if (canGoBack) parts.push("Shift+Tab back");
    return parts.join(" · ");
  }
  if (request.step === undefined) return undefined;
  let primary: string;
  if (type === "select") primary = "↑/↓ move · Enter select";
  else if (type === "multiselect") primary = "Space toggle · Enter confirm";
  else if (type === "textarea") primary = "Alt+Enter submit";
  else primary = "Enter submit";
  return canGoBack ? `${primary} · Shift+Tab back · Esc cancel` : `${primary} · Esc cancel`;
};

const baseControlRows = (type: string, request: PromptDriverRequestLike, innerWidth: number): number => {
  const issueRows = issueChromeRows(request, innerWidth);
  const rawChoices = request.choices ?? request.prompt.choices ?? [];
  const choiceCount = rawChoices.length + (request.omittable === true ? 1 : 0);
  if (type === "select") {
    const desiredListRows = Math.min(SELECT_PREVIEW_LAYOUT.LIST_VISIBLE_MIN, Math.max(2, choiceCount));
    return SELECT_PREVIEW_LAYOUT.CHROME_ROWS + issueRows + desiredListRows;
  }
  if (type === "multiselect") {
    const desiredListRows = Math.min(SELECT_PREVIEW_LAYOUT.LIST_VISIBLE_MIN, Math.max(2, choiceCount));
    return 6 + issueRows + desiredListRows;
  }
  if (type === "textarea") return 6 + issueRows + 3;
  if (type === "confirm") return 4 + issueRows + 2;
  const helpRows = request.help !== undefined && request.help.length > 0 ? 2 : 0;
  const footerRows = (request.footer?.length ?? 0) * 2;
  return 5 + issueRows + helpRows + footerRows;
};

/** Reserve at least the control's minimum interactive rows so multi-line prompt text never pushes choices off-screen. */
const maxBodyLinesFor = (
  renderer: RendererLike,
  type: string,
  request: PromptDriverRequestLike,
  innerWidth: number,
): number => {
  const issueRows = issueChromeRows(request, innerWidth);
  const hardControlFloor =
    type === "select"
      ? SELECT_PREVIEW_LAYOUT.CHROME_ROWS + issueRows + 2
      : type === "multiselect"
        ? 6 + issueRows + 2
        : type === "textarea"
          ? 6 + issueRows + 3
          : type === "confirm"
            ? 4 + issueRows + 2
            : baseControlRows(type, request, innerWidth);
  // Subtract 1 for the panel gap row between body and the control below it.
  return Math.max(0, renderer.height - hardControlFloor - 1);
};

const minimumControlRows = (
  renderer: RendererLike,
  type: string,
  request: PromptDriverRequestLike,
  innerWidth: number,
): number =>
  baseControlRows(type, request, innerWidth) +
  messageBodyChromeRows(
    request.prompt.message,
    innerWidth,
    maxBodyLinesFor(renderer, type, request, innerWidth),
  );

type ChromeVisibility = {
  readonly header: boolean;
  readonly breadcrumbs: boolean;
  readonly hint: boolean;
  readonly extraRows: number;
};

/**
 * Budget optional wizard chrome (header, breadcrumbs, hint) strictly from
 * vertical surplus so optional rows hide before reducing list or input space.
 */
const resolveChromeVisibility = (
  renderer: RendererLike,
  type: string,
  request: PromptDriverRequestLike,
  headerRaw: string,
  hintRaw: string | undefined,
  innerWidth: number,
): ChromeVisibility => {
  let surplus = renderer.height - minimumControlRows(renderer, type, request, innerWidth);
  let extraRows = 0;
  const header = headerRaw !== "" && surplus >= 1;
  if (header) {
    surplus -= 1;
    extraRows += 1;
  }
  const breadcrumbs = request.step !== undefined && request.step.summary.length > 0 && surplus >= 1;
  if (breadcrumbs) {
    surplus -= 1;
    extraRows += 1;
  }
  const hint = hintRaw !== undefined && surplus >= 2;
  if (hint) {
    extraRows += 2;
  }
  return { header, breadcrumbs, hint, extraRows };
};

type PromptChromeNodes = {
  readonly panel: RenderableLike;
  readonly extraChromeRows: () => number;
  readonly addHint: () => void;
  readonly disposeChrome: PromptDisposer;
};

const addPromptChrome = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  request: PromptDriverRequestLike,
): PromptChromeNodes => {
  const type = readPromptType(request);
  const maxCols = type === "select" ? selectPanelMaxCols(request) : 72;
  const currentWidth = () => panelWidth(renderer, maxCols);
  const width = currentWidth();
  const innerWidthFor = (panelCols: number) => Math.max(10, panelCols - 4);
  const messageParts = splitPromptMessage(request.prompt.message);
  const panel = new mod.BoxRenderable(renderer, {
    id: `lando-prompt-${request.prompt.name}`,
    border: true,
    borderStyle: "rounded",
    borderColor: mod.theme.accent,
    title: fitTitle(messageParts.title, width),
    titleAlignment: "left",
    backgroundColor: mod.theme.background,
    padding: 1,
    flexDirection: "column",
    gap: 1,
    width,
  });
  const bodyLinesFor = (panelCols: number): readonly string[] => {
    if (messageParts.body === undefined) return [];
    const innerWidth = innerWidthFor(panelCols);
    return wrapPromptMessageBody(
      messageParts.body,
      innerWidth,
      maxBodyLinesFor(renderer, type, request, innerWidth),
    );
  };
  let bodyNode: RenderableLike | undefined;
  if (messageParts.body !== undefined) {
    const bodyWidth = innerWidthFor(width);
    const initialBodyLines = bodyLinesFor(width);
    bodyNode = new mod.TextRenderable(renderer, {
      id: "lando-prompt-body",
      content: initialBodyLines.join("\n"),
      fg: mod.theme.text,
      width: bodyWidth,
      visible: initialBodyLines.length > 0,
    });
    panel.add?.(bodyNode);
  }
  if (request.issue !== undefined && request.issue.length > 0) {
    panel.add?.(
      new mod.TextRenderable(renderer, {
        id: "lando-prompt-issue",
        content: request.issue,
        fg: mod.theme.issue,
        width: "100%",
      }),
    );
  }

  const headerRaw = request.step === undefined ? "" : formatStepHeader(request.step);
  const hintRaw = controlHintText(type, request);
  const visibility = () =>
    resolveChromeVisibility(renderer, type, request, headerRaw, hintRaw, innerWidthFor(currentWidth()));
  let hintNode: RenderableLike | undefined;
  const addHint = (): void => {
    if (hintRaw === undefined) return;
    const innerWidth = innerWidthFor(currentWidth());
    hintNode = new mod.TextRenderable(renderer, {
      id: "lando-prompt-hint",
      content: truncateToWidth(hintRaw, innerWidth),
      fg: mod.theme.muted,
      width: innerWidth,
      visible: visibility().hint,
    });
    panel.add?.(hintNode);
  };

  const resizePanel = (nextWidth: number, hintVisible: boolean): void => {
    const innerWidth = innerWidthFor(nextWidth);
    panel.width = nextWidth;
    panel.title = fitTitle(messageParts.title, nextWidth);
    if (bodyNode !== undefined && messageParts.body !== undefined) {
      const nextLines = bodyLinesFor(nextWidth);
      bodyNode.width = innerWidth;
      bodyNode.content = nextLines.join("\n");
      bodyNode.visible = nextLines.length > 0;
    }
    if (hintNode === undefined || hintRaw === undefined) return;
    hintNode.width = innerWidth;
    hintNode.content = truncateToWidth(hintRaw, innerWidth);
    hintNode.visible = hintVisible;
  };
  const mount = (root: RenderableLike, onResize: () => void): PromptChromeNodes => {
    renderer.root.add?.(root);
    renderer.on?.("resize", onResize);
    return {
      panel,
      extraChromeRows: () => {
        const panelCols = currentWidth();
        const innerWidth = innerWidthFor(panelCols);
        return (
          visibility().extraRows +
          messageBodyChromeRows(
            request.prompt.message,
            innerWidth,
            maxBodyLinesFor(renderer, type, request, innerWidth),
          )
        );
      },
      addHint,
      disposeChrome: () => {
        renderer.off?.("resize", onResize);
        renderer.root.remove?.(root);
        root.destroyRecursively?.();
      },
    };
  };

  const step = request.step;
  if (step === undefined) {
    return mount(panel, () => resizePanel(currentWidth(), visibility().hint));
  }

  const initialVis = visibility();
  const wizard = new mod.BoxRenderable(renderer, {
    id: "lando-prompt-wizard",
    flexDirection: "column",
    width,
  });
  const headerNode = new mod.TextRenderable(renderer, {
    id: "lando-prompt-wizard-header",
    content: truncateToWidth(headerRaw, width),
    fg: mod.theme.text,
    attributes: TEXT_BOLD,
    width,
    visible: initialVis.header,
  });
  const breadcrumbsNode = new mod.TextRenderable(renderer, {
    id: "lando-prompt-wizard-breadcrumbs",
    content: formatWizardBreadcrumbs(step.summary, width),
    fg: mod.theme.muted,
    width,
    visible: initialVis.breadcrumbs,
  });
  wizard.add?.(headerNode);
  wizard.add?.(breadcrumbsNode);
  wizard.add?.(panel);

  return mount(wizard, () => {
    const nextWidth = currentWidth();
    const nextVis = visibility();
    wizard.width = nextWidth;
    headerNode.width = nextWidth;
    headerNode.content = truncateToWidth(headerRaw, nextWidth);
    headerNode.visible = nextVis.header;
    breadcrumbsNode.width = nextWidth;
    breadcrumbsNode.content = formatWizardBreadcrumbs(step.summary, nextWidth);
    breadcrumbsNode.visible = nextVis.breadcrumbs;
    resizePanel(nextWidth, nextVis.hint);
  });
};

const addInputControl = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  panel: RenderableLike,
  request: PromptDriverRequestLike,
  done: (value: string) => void,
): PromptDisposer => {
  const defaultRaw =
    request.defaultRaw ?? (request.prompt.default === undefined ? undefined : String(request.prompt.default));
  const seedRaw = request.initialRaw ?? defaultRaw;
  const currentWidth = () => Math.max(10, panelWidth(renderer) - 4);
  const width = currentWidth();
  const input = new mod.InputRenderable(renderer, {
    id: "lando-prompt-input",
    width,
    value: seedRaw ?? "",
    placeholder: defaultRaw === undefined ? "Type an answer…" : `Default: ${defaultRaw}`,
    backgroundColor: mod.theme.inputBackground,
    textColor: mod.theme.text,
    cursorColor: mod.theme.accent,
    focusedBackgroundColor: mod.theme.inputFocusedBackground,
    focusedTextColor: mod.theme.focusedText,
    placeholderColor: mod.theme.placeholder,
  });
  input.on(mod.InputRenderableEvents.ENTER, () => done(input.value));
  panel.add?.(input);
  let helpNode: RenderableLike | undefined;
  if (request.help !== undefined && request.help.length > 0) {
    helpNode = new mod.TextRenderable(renderer, {
      id: "lando-prompt-help",
      content: request.help,
      fg: mod.theme.muted,
      width,
    });
    panel.add?.(helpNode);
  }
  const footerLines = request.footer ?? [];
  const footerRenderables = footerLines.map((line) => {
    const node = new mod.TextRenderable(renderer, {
      id: `lando-prompt-footer-${line.id}`,
      content: line.render(input.value),
      fg: mod.theme.muted,
      width,
    });
    panel.add?.(node);
    return { line, node };
  });
  if (footerRenderables.length > 0) {
    input.on(mod.InputRenderableEvents.INPUT, (value: string) => {
      for (const footer of footerRenderables) {
        footer.node.content = footer.line.render(value);
      }
      renderer.requestRender?.();
    });
  }
  const onResize = (): void => {
    const nextWidth = currentWidth();
    input.width = nextWidth;
    if (helpNode !== undefined) helpNode.width = nextWidth;
    for (const footer of footerRenderables) footer.node.width = nextWidth;
  };
  renderer.on?.("resize", onResize);
  input.focus?.();
  if (seedRaw !== undefined && seedRaw.length > 0) {
    input.selectAll?.();
  }
  return () => {
    renderer.off?.("resize", onResize);
    input.blur?.();
  };
};

const addTextareaControl = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  panel: RenderableLike,
  request: PromptDriverRequestLike,
  done: (value: string) => void,
  extraChromeRows: () => number,
): PromptDisposer => {
  const defaultRaw =
    request.defaultRaw ?? (request.prompt.default === undefined ? undefined : String(request.prompt.default));
  const seedRaw = request.initialRaw ?? defaultRaw;
  const currentWidth = () => Math.max(10, panelWidth(renderer) - 4);
  const currentHeight = () => Math.max(3, Math.min(8, renderer.height - 6 - extraChromeRows()));
  const textarea = new mod.TextareaRenderable(renderer, {
    id: "lando-prompt-textarea",
    width: currentWidth(),
    height: currentHeight(),
    initialValue: seedRaw ?? "",
    placeholder: defaultRaw === undefined ? "Type an answer…" : `Default: ${defaultRaw}`,
    backgroundColor: mod.theme.inputBackground,
    textColor: mod.theme.text,
    cursorColor: mod.theme.accent,
    focusedBackgroundColor: mod.theme.inputFocusedBackground,
    focusedTextColor: mod.theme.focusedText,
    placeholderColor: mod.theme.placeholder,
    onSubmit: () => done(textarea.plainText),
  });
  const onResize = (): void => {
    textarea.width = currentWidth();
    textarea.height = currentHeight();
  };
  renderer.on?.("resize", onResize);
  panel.add?.(textarea);
  textarea.focus?.();
  return () => {
    renderer.off?.("resize", onResize);
    textarea.blur?.();
  };
};

const addMultiselectControl = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  panel: RenderableLike,
  request: PromptDriverRequestLike,
  done: (value: string) => void,
  extraChromeRows: () => number,
): PromptDisposer => {
  const choices = request.choices ?? request.prompt.choices ?? [];
  const checked = new Set(request.selected);
  const buildOptions = (): SelectOptionLike[] =>
    choices.map((choice, index) => checkboxOption(choice, index, checked.has(index)));
  const currentWidth = () => Math.max(10, panelWidth(renderer) - 4);
  const currentHeight = () =>
    Math.max(2, Math.min(Math.max(2, renderer.height - 6 - extraChromeRows()), choices.length + 1));
  const select = new mod.SelectRenderable(renderer, {
    id: "lando-prompt-multiselect",
    width: currentWidth(),
    height: currentHeight(),
    options: buildOptions(),
    showDescription: false,
    selectedIndex: 0,
    ...promptSelectColors(mod.theme),
    showScrollIndicator: false,
  });
  const onResize = (): void => {
    select.width = currentWidth();
    select.height = currentHeight();
  };
  renderer.on?.("resize", onResize);
  // Space is not a SelectRenderable binding, so toggle the focused row's checked state here without submitting.
  const toggleListener = (key: KeyEventLike): void => {
    if (key.defaultPrevented === true || key.name !== "space") return;
    const focused = select.getSelectedIndex();
    if (checked.has(focused)) checked.delete(focused);
    else checked.add(focused);
    select.options = buildOptions();
    renderer.requestRender?.();
  };
  renderer.keyInput.on("keypress", toggleListener);
  select.on(mod.SelectRenderableEvents.ITEM_SELECTED, () => {
    const ascending = [...checked].sort((left, right) => left - right).map((index) => String(index + 1));
    done(ascending.join(","));
  });
  panel.add?.(select);
  select.focus?.();
  return () => {
    renderer.off?.("resize", onResize);
    select.blur?.();
    removeListener(renderer.keyInput, "keypress", toggleListener);
  };
};

const addConfirmControl = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  panel: RenderableLike,
  request: PromptDriverRequestLike,
  done: (value: string) => void,
): PromptDisposer => {
  const omittable = request.omittable === true;
  const yesNo: ReadonlyArray<SelectOptionLike & { readonly value: string }> = [
    { name: "Yes", description: "y", value: "y" },
    { name: "No", description: "n", value: "n" },
  ];
  const options = omittable ? [{ name: "Skip", description: "", value: "" }, ...yesNo] : yesNo;
  const seedRaw =
    request.initialRaw ??
    request.defaultRaw ??
    (request.prompt.default === undefined ? undefined : String(request.prompt.default));
  const yesIndex = omittable ? 1 : 0;
  let initialIndex = isYesDefault(seedRaw) ? yesIndex : yesIndex + 1;
  if (omittable && seedRaw === undefined) initialIndex = 0;
  const layoutTabs = () => {
    const innerWidth = Math.max(18, panelWidth(renderer) - 4);
    const tabWidth = Math.min(10, Math.max(6, Math.floor(innerWidth / options.length)));
    return { tabWidth, width: Math.min(innerWidth, options.length * tabWidth) };
  };
  const initialLayout = layoutTabs();
  const tabs = new mod.TabSelectRenderable(renderer, {
    id: "lando-prompt-confirm",
    width: initialLayout.width,
    options: [...options],
    tabWidth: initialLayout.tabWidth,
    ...promptSelectColors(mod.theme),
    showDescription: false,
    showUnderline: true,
    wrapSelection: true,
  });
  const onResize = (): void => {
    const next = layoutTabs();
    tabs.setTabWidth?.(next.tabWidth);
    tabs.width = next.width;
  };
  renderer.on?.("resize", onResize);
  tabs.setSelectedIndex?.(initialIndex);
  tabs.on(mod.TabSelectRenderableEvents.ITEM_SELECTED, (index: number) => {
    const picked = options[index];
    if (picked !== undefined) done(picked.value);
  });
  const onKey = (key: KeyEventLike): void => {
    if (key.defaultPrevented === true || key.ctrl === true || key.meta === true) return;
    const name = key.name?.toLowerCase();
    const sequence = key.sequence?.toLowerCase();
    if (name === "y" || sequence === "y") {
      key.preventDefault?.();
      done("y");
      return;
    }
    if (name === "n" || sequence === "n") {
      key.preventDefault?.();
      done("n");
      return;
    }
    if (omittable && (name === "s" || sequence === "s")) {
      key.preventDefault?.();
      done("");
      return;
    }
    if (name === "up" || name === "down" || (name === "tab" && key.shift !== true)) {
      key.preventDefault?.();
      const delta = name === "up" ? -1 : 1;
      const next = (tabs.getSelectedIndex() + delta + options.length) % options.length;
      tabs.setSelectedIndex?.(next);
      renderer.requestRender?.();
    }
  };
  renderer.keyInput.on("keypress", onKey);
  panel.add?.(tabs);
  tabs.focus?.();
  return () => {
    renderer.off?.("resize", onResize);
    tabs.blur?.();
    removeListener(renderer.keyInput, "keypress", onKey);
  };
};

export const buildPrompt = <R extends RendererLike>(
  mod: PromptModuleLike<R>,
  renderer: R,
  request: PromptDriverRequestLike,
  done: (value: string) => void,
): PromptDisposer => {
  const type = readPromptType(request);
  const chrome = addPromptChrome(mod, renderer, request);
  let disposeControl: PromptDisposer = noopDisposer;
  if (type === "select") {
    disposeControl = addSelectControl(mod, renderer, chrome.panel, request, done, chrome.extraChromeRows);
  } else if (type === "multiselect") {
    disposeControl = addMultiselectControl(
      mod,
      renderer,
      chrome.panel,
      request,
      done,
      chrome.extraChromeRows,
    );
  } else if (type === "confirm") {
    disposeControl = addConfirmControl(mod, renderer, chrome.panel, request, done);
  } else if (type === "textarea") {
    disposeControl = addTextareaControl(mod, renderer, chrome.panel, request, done, chrome.extraChromeRows);
  } else {
    disposeControl = addInputControl(mod, renderer, chrome.panel, request, done);
  }
  chrome.addHint();
  return () => {
    disposeControl();
    chrome.disposeChrome();
  };
};
