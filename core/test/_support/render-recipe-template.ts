import { landoTemplateEngine } from "@lando/sdk/template";
import { Effect } from "effect";

export const renderRecipeTemplate = (source: string, name: string): Promise<string> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const template = yield* landoTemplateEngine.compile({ id: "fixture.tmpl", source });
      return yield* landoTemplateEngine.render(template, {
        bootstrapLevel: "app",
        scope: "recipe",
        env: {},
        vars: { app: { name }, options: {} },
      });
    }),
  );
