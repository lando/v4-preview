import { expect, test } from "bun:test";
import { reset } from "@lando/sdk/landofile";
import { mergeRecipeLayers } from "@lando/sdk/recipes";
import { Result } from "effect";

const lower = {
  recipe: { id: "example", options: { cache: false } },
  services: { web: { type: "php:8.4", environment: { CACHE: "off", KEEP: "yes" } } },
  variants: [
    {
      when: "{{ recipe.cache }}",
      config: { services: { web: { environment: { CACHE: "on" } }, cache: { type: "redis:7" } } },
    },
  ],
};
const services = (layers: readonly Record<string, unknown>[]) =>
  Result.getOrThrow(mergeRecipeLayers(layers)).services;

test("an option set in a higher layer selects the variants below it", () => {
  expect(services([lower])).toEqual(lower.services);
  expect(services([lower, { recipe: { options: { cache: true } } }])).toEqual({
    web: { type: "php:8.4", environment: { CACHE: "on", KEEP: "yes" } },
    cache: { type: "redis:7" },
  });
});

test("a higher layer's own settings and removals apply after the variants below it", () => {
  expect(
    services([
      lower,
      {
        recipe: { options: { cache: true } },
        services: { cache: reset(), web: { environment: { CACHE: "mine" } } },
      },
    ]),
  ).toEqual({ web: { type: "php:8.4", environment: { CACHE: "mine", KEEP: "yes" } } });
});

test("a condition recipe options cannot decide is not selected", () => {
  const variant = (when: string) => ({
    ...lower,
    variants: [{ when, config: { services: { web: { type: "node:24" } } } }],
  });
  expect(services([variant('{{ eq(env.PERSONAL, "yes") }}')])).toEqual(lower.services);
  expect(services([variant("{{ recipe.unknown }}")])).toEqual(lower.services);
});

test("a malformed variants list is refused", () => {
  expect(Result.isFailure(mergeRecipeLayers([{ variants: [{ when: "{{ recipe.a }}" }] }]))).toBe(true);
});
