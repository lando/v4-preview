import { expect, test } from "bun:test";
import { override, parseLegacyLandofile, reset } from "@lando/sdk/landofile";
import { ConfigTranslateSourceId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { toMergedValue } from "../src/legacy-merge.ts";
import type { V4Wire } from "../src/lowering-contract.ts";
import { phpExtensionReviews } from "../src/php-extension-review.ts";

const file = ".lando.yml";
const merged = toMergedValue({
  document: Effect.runSync(
    parseLegacyLandofile({ mode: "legacy", file, content: "services: {web: {type: 'php:8.3'}}\n" }),
  ),
  sourceId: ConfigTranslateSourceId.make(file),
  layer: "canonical",
});

const selectorWith = (services: unknown): string | undefined => {
  const web = { type: "php:8.3", extensions: ["redis"] };
  const fragment: V4Wire = {
    services: { web },
    variants: [{ when: "{{ recipe.extra }}", config: { services } }],
    recipe: { id: "lamp", options: { extra: false } },
  };
  const [review] = phpExtensionReviews({
    phpExtensions: () => ({ loaded: new Set(["curl"]), installable: ["bz2", "redis", "soap"] }),
    merged,
    layers: [fragment],
    authored: new Map([["web", web]]),
    recipeCandidates: new Map(),
    legacyServices: { web: { type: "php:8.3" } },
    writableCanonical: fragment,
  });
  expect(review?.compatibility?.missing).toContain("soap");
  return review?.compatibility?.appendSelector;
};

test("an append path survives a variant that adds to the list, and not one that replaces it", () => {
  expect(selectorWith({ web: { extensions: ["bz2"] } })).toBe("services.web.extensions[+]");
  expect(selectorWith({ web: { extensions: override(["bz2"]) } })).toBeUndefined();
  expect(selectorWith({ web: { extensions: reset() } })).toBeUndefined();
  expect(selectorWith({ web: override({ type: "php:8.3" }) })).toBeUndefined();
  expect(selectorWith(reset())).toBeUndefined();
});
