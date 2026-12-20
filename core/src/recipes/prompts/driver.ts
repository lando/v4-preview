/**
 * Interactive prompt driver seam.
 *
 * The recipe prompt runtime ({@link ./runtime.ts}) drives prompts through a
 * line-based {@link PromptIO} by default. When an `interactiveDriver` is
 * supplied AND the user-facing transcript is a real TTY, the runtime delegates
 * the raw-read step to a {@link PromptDriver} instead — a richer surface (e.g.
 * OpenTUI fields/selects) supplied by the bundled `@lando/renderer-lando`
 * plugin.
 *
 * The driver only renders the control and returns the RAW answer string; all
 * coercion, validation, default handling, and tagged non-interactive errors
 * stay in the runtime, so prompt schemas and answer semantics are unchanged.
 * This module is Effect-free and has no heavy imports so it never weighs on the
 * cold-start path; the actual OpenTUI implementation is loaded lazily via a
 * dynamic import behind the renderer plugin.
 */

import type { RecipePrompt, RecipePromptChoice } from "@lando/sdk/schema";

/**
 * Thrown by a {@link PromptDriver} when the user cancels an interactive prompt
 * (Ctrl-C / Esc). Unlike a generic driver failure (which the caller maps to a
 * line-based fallback), cancellation PROPAGATES so the command aborts.
 */
export class PromptCancelledError extends Error {
  readonly _tag = "PromptCancelledError";
  constructor(message = "Prompt cancelled by user.") {
    super(message);
    this.name = "PromptCancelledError";
  }
}

/**
 * Thrown by a {@link PromptDriver} when the user steps back to the previous
 * question in an interactive wizard (Shift+Tab). Handled by the prompt runtime
 * rather than degrading to line input.
 */
export class PromptGoBackError extends Error {
  readonly _tag = "PromptGoBackError";
  constructor(message = "Navigate to previous prompt.") {
    super(message);
    this.name = "PromptGoBackError";
  }
}

/** One previously answered step displayed in wizard breadcrumbs. */
export interface PromptStepSummaryItem {
  readonly label: string;
  readonly value: string;
}

/** Position and prior-answer context for a prompt inside an interactive wizard batch. */
export interface PromptStepContext {
  readonly index: number;
  readonly total: number;
  readonly canGoBack: boolean;
  readonly header?: string;
  readonly summary: ReadonlyArray<PromptStepSummaryItem>;
}

/**
 * Rendering mode for a single prompt request.
 *
 * - `normal`: the standard prompt for its type (text/secret/number/path/
 *   confirm/select/multiselect).
 * - `manual-choice`: free-text entry for an array answer whose elements are
 *   constrained by `validate.items` rather than enumerated choices.
 * - `confirm`: a yes/no confirmation rendered as a boolean control.
 */
export type PromptDriverMode = "normal" | "manual-choice" | "confirm";

/** A single interactive prompt rendering request. */
export interface PromptDriverRequest {
  /** The prompt being rendered. Schemas are never mutated. */
  readonly prompt: RecipePrompt;
  /** Rendering mode (see {@link PromptDriverMode}). */
  readonly mode: PromptDriverMode;
  /**
   * The recipe default rendered as a raw string (already stringified), when
   * the prompt declares one. An empty submission falls back to this value.
   */
  readonly defaultRaw?: string;
  /**
   * Prior answer pre-filled visually when the user steps back to revisit a
   * prompt. Unlike `defaultRaw`, clearing it and submitting empty does not
   * silently restore the previous answer.
   */
  readonly initialRaw?: string;
  /**
   * Validation issue from the previous attempt, shown inline so the user can
   * correct their input without losing the prompt context.
   */
  readonly issue?: string;
  /**
   * Effective choices for `select`/`multiselect`/`manual-choice` modes. For a
   * select/multiselect prompt the driver MUST return a 1-based index (or a
   * comma-separated list of 1-based indices) so the runtime's existing
   * selection coercion stays intact.
   */
  readonly choices?: ReadonlyArray<RecipePromptChoice>;
  /**
   * For a `normal`-mode select or multiselect: the 0-based indices into the
   * effective choices that the previous answer or default names, resolved the
   * way a typed answer is. A driver preselects these and never matches seed text
   * against the labels it shows, which may be masked.
   */
  readonly selected?: ReadonlyArray<number>;
  /** Static helper shown under the control. TTY chrome only. */
  readonly help?: string;
  /** Live footer lines derived from the current raw value. TTY chrome only. */
  readonly footer?: ReadonlyArray<PromptFooterLine>;
  /** True when the user may omit an answer (submit `""`) instead of choosing a value. */
  readonly omittable?: boolean;
  /** Wizard progress, back-navigation availability, and prior answered steps. */
  readonly step?: PromptStepContext;
}

/** One live-updating footer line owned by the caller, rendered by the driver. */
export interface PromptFooterLine {
  readonly id: string;
  readonly render: (raw: string) => string;
}

/** Optional TTY chrome attached to a named prompt. */
export interface PromptChrome {
  readonly help?: string;
  readonly footer?: ReadonlyArray<PromptFooterLine>;
}

/** One live renderer session shared across consecutive prompts in a batch. */
export interface PromptDriverSession {
  readonly readRaw: (request: PromptDriverRequest, signal?: AbortSignal) => Promise<string>;
  readonly close: () => Promise<void>;
}

/**
 * A pluggable interactive prompt surface. Implementations render a single
 * control and resolve to the RAW answer string the runtime will coerce.
 *
 * Contract:
 * - For `select`/`multiselect`, return a 1-based index string (or
 *   comma-separated indices) — never raw labels.
 * - For `confirm`, return an affirmative/negative token the runtime accepts
 *   (e.g. `"y"` / `"n"`).
 * - For `secret`, never echo, log, or persist the typed value.
 * - Throw {@link PromptCancelledError} on Ctrl-C / Esc to abort the command.
 * - Throw {@link PromptGoBackError} on Shift+Tab when `request.step?.canGoBack`
 *   is true to revisit the previous question.
 * - Throw any OTHER error to signal the driver is unusable; the runtime then
 *   falls back to the line-based {@link PromptIO}.
 */
export interface PromptDriver {
  readonly readRaw: (request: PromptDriverRequest, signal?: AbortSignal) => Promise<string>;
  /** Prompt types (or contextual modes) the driver never renders; a batch holding one uses line input. */
  readonly declines?: (type: string, mode?: PromptDriverMode) => boolean;
  /** True when the driver can represent omitted optional answers for select and confirm prompts. */
  readonly supportsOmission?: boolean;
  /** Open one renderer session shared across all prompts in a batch. */
  readonly openSession?: (signal?: AbortSignal) => Promise<PromptDriverSession>;
}
