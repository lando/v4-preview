import { invalidManifest } from "@lando/scaffold/template";
import type { TemplateManifestError } from "@lando/sdk/errors";
import { Effect } from "effect";

/**
 * Render every string in an authored value, keys included. Like an output path segment, a key that renders to
 * nothing drops its entry. `subject` names the value in a key error.
 */
export const renderTemplateValue = (
  value: unknown,
  render: (text: string) => Effect.Effect<unknown, TemplateManifestError>,
  subject: string,
): Effect.Effect<unknown, TemplateManifestError> =>
  Effect.suspend(() => {
    if (typeof value === "string") return render(value);
    if (Array.isArray(value))
      return Effect.forEach(value, (entry) => renderTemplateValue(entry, render, subject));
    if (value === null || typeof value !== "object") return Effect.succeed(value);
    return Effect.gen(function* () {
      const properties = new Map<string, unknown>();
      for (const [key, entry] of Object.entries(value)) {
        const name = yield* render(key);
        if (name === "" && key !== "") continue;
        if (typeof name !== "string" || properties.has(name))
          return yield* invalidManifest(`${subject} keys must render to distinct strings.`);
        properties.set(name, yield* renderTemplateValue(entry, render, subject));
      }
      return Object.fromEntries(properties);
    });
  });
