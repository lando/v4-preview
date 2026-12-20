import { displayWidth, truncateToWidth } from "../terminal-width.ts";
import type {
  PromptDriverRequestLike,
  PromptStepSummaryItemLike,
  SelectOptionLike,
} from "./prompt-driver-types.ts";

export const choiceLabel = (choice: unknown): string => {
  if (choice !== null && typeof choice === "object") {
    const record = choice as { label?: unknown; name?: unknown; value?: unknown; description?: unknown };
    const candidate = record.label ?? record.name ?? record.value;
    return String(candidate ?? "");
  }
  return String(choice);
};

export const choiceDescription = (choice: unknown): string | undefined => {
  if (choice !== null && typeof choice === "object") {
    const description = (choice as { description?: unknown }).description;
    return description === undefined ? undefined : String(description);
  }
  return undefined;
};

export const isYesDefault = (defaultRaw: string | undefined): boolean =>
  defaultRaw !== undefined && /^(y|yes|true|1|on)$/i.test(defaultRaw.trim());

// Secret prompts stay on the non-echoing line reader so secret bytes never enter OpenTUI's framebuffer.
// Contextual confirmations (`mode: "confirm"`) are also declined because main-screen prompts displace
// preceding terminal context; questionnaire boolean prompts (`type: "confirm"`, `mode: "normal"`) render in OpenTUI.
export const isDeclinedType = (type: string, mode?: string): boolean =>
  type === "secret" || mode === "confirm";

export const readPromptType = (request: PromptDriverRequestLike): string => {
  if (request.mode === "confirm") return "confirm";
  if (request.mode === "manual-choice") return "manual-choice";
  return request.prompt.type;
};

/**
 * Format answered wizard steps onto one line, preferring the most recent
 * answers behind `… · ` when the full trail overflows `width`.
 */
export const formatWizardBreadcrumbs = (
  summary: ReadonlyArray<PromptStepSummaryItemLike>,
  width: number,
): string => {
  if (summary.length === 0 || width <= 0) return "";
  const parts = summary.map(({ label, value }) => `${label}: ${value}`);
  const full = parts.join(" · ");
  if (displayWidth(full) <= width) return full;
  const prefix = "… · ";
  const kept: string[] = [];
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index] as string;
    const candidate = `${prefix}${[part, ...kept].join(" · ")}`;
    if (displayWidth(candidate) > width) break;
    kept.unshift(part);
  }
  if (kept.length > 0) return `${prefix}${kept.join(" · ")}`;
  return truncateToWidth(parts[parts.length - 1] as string, width);
};

export const checkboxOption = (choice: unknown, index: number, checked: boolean): SelectOptionLike => ({
  name: `${checked ? "[x]" : "[ ]"} ${choiceLabel(choice)}`,
  description: "",
  value: String(index + 1),
});
