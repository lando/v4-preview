import { Context, type Effect } from "effect";

/** Per-invocation confirmation supplied by a non-terminal host. */
export class ConfirmationPrompt extends Context.Service<
  ConfirmationPrompt,
  {
    /** Whether `confirm` can present a message and collect an answer; when false it answers `unavailable`. */
    readonly canPresent: boolean;
    readonly confirm: (request: {
      readonly message: string;
    }) => Effect.Effect<"accepted" | "declined" | "unavailable">;
  }
>()("@lando/engine/ConfirmationPrompt") {}
