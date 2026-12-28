import type { RecipeOptionValue, RecipeProducer } from "@lando/sdk/schema";
import { Context, type Effect } from "effect";

type OptionCheck =
  | { readonly accepted: true; readonly value: RecipeOptionValue }
  | { readonly accepted: false; readonly message: string; readonly suggestion: string };

export class RecipeOptionCheck extends Context.Service<
  RecipeOptionCheck,
  {
    readonly check: (
      producer: RecipeProducer,
      name: string,
      value: unknown,
      mode: "answer" | "authored",
      /** The value came from a file or stdin; a refusal must not echo it. */
      options?: { readonly redactValue?: boolean },
    ) => Effect.Effect<OptionCheck | undefined>;
  }
>()("@lando/engine/RecipeOptionCheck") {}
