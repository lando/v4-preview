import { Context, type Effect, type Redacted, type Scope } from "effect";

import type {
  InteractionCancelledError,
  InteractionRequiredError,
  InteractionUnavailableError,
  PromptValidationError,
} from "../errors/index.ts";
import type { PromptAnswer, PromptBatchOptions, PromptSpec } from "../schema/index.ts";

/** Errors any interaction method may raise. */
export type InteractionError =
  | InteractionRequiredError
  | PromptValidationError
  | InteractionCancelledError
  | InteractionUnavailableError;

/**
 * Classify an interaction failure for a confirmation prompt: a prompt that
 * could not be presented is `"non-interactive"`; a cancelled or invalid
 * answer is `"declined"`.
 */
export const interactionErrorConfirmationReason = (
  error: InteractionError,
): "declined" | "non-interactive" => {
  switch (error._tag) {
    case "InteractionRequiredError":
    case "InteractionUnavailableError":
      return "non-interactive";
    case "InteractionCancelledError":
    case "PromptValidationError":
      return "declined";
    default:
      return error satisfies never;
  }
};

type PromptScalar = string | number | boolean;

export type PromptAnswers = Readonly<Record<string, PromptAnswer>>;

export interface ConfirmSpec extends PromptBatchOptions {
  readonly name?: string;
  readonly message: string;
  readonly default?: boolean;
  /**
   * `registered-values` masks only known secret values in the question. Set it when the message is text
   * the user has to judge, where a masked pattern could hide what they agree to.
   */
  readonly masking?: "registered-values";
}

export interface SelectSpec<A extends PromptScalar = PromptScalar> extends PromptBatchOptions {
  readonly name?: string;
  readonly message: string;
  readonly choices: ReadonlyArray<
    | A
    | {
        readonly value: A;
        readonly label?: string;
        readonly description?: string;
      }
  >;
  readonly default?: A;
}

export interface SecretSpec extends PromptBatchOptions {
  readonly name?: string;
  readonly message: string;
}

export type ConfirmInteractionOptions = Omit<ConfirmSpec, "message">;
export type SelectInteractionOptions<A extends PromptScalar = PromptScalar> = Omit<
  SelectSpec<A>,
  "message" | "choices"
>;
export type SecretInteractionOptions = Omit<SecretSpec, "message">;

export class InteractionService extends Context.Service<
  InteractionService,
  {
    readonly id: string;
    readonly isInteractive: Effect.Effect<boolean>;
    readonly prompt: (spec: PromptSpec) => Effect.Effect<PromptAnswer, InteractionError, Scope.Scope>;
    readonly promptAll: (
      specs: ReadonlyArray<PromptSpec>,
      options?: PromptBatchOptions,
    ) => Effect.Effect<PromptAnswers, InteractionError, Scope.Scope>;
    readonly confirm: (spec: ConfirmSpec) => Effect.Effect<boolean, InteractionError, Scope.Scope>;
    readonly select: <A extends PromptScalar>(
      spec: SelectSpec<A>,
    ) => Effect.Effect<A, InteractionError, Scope.Scope>;
    readonly secret: (
      spec: SecretSpec,
    ) => Effect.Effect<Redacted.Redacted<string>, InteractionError, Scope.Scope>;
  }
>()("@lando/core/InteractionService") {}

/**
 * The single prompting chokepoint. Resolves the published {@link PromptSpec}
 * vocabulary with consistent answer-source precedence, interactivity
 * detection, and secret masking. Available at bootstrap level `minimal`,
 * host/test-overridable, and a plugin manifest contribution surface.
 */
export type InteractionServiceShape = InteractionService["Service"];
