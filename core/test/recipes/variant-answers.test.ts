import { expect, test } from "bun:test";
import { RECIPE_SOURCE_VARIANT_BUDGET } from "@lando/sdk/recipes";
import { variantAnswers } from "../../src/recipes/variant-answers";

test("enumerates typed combinations with optional absence, omitting only the prepared default", () => {
  const plan = variantAnswers(
    {
      optionTypes: {
        flag: { kind: "optional", inner: { kind: "boolean" } },
        mode: { kind: "enum", values: [false, "false"] },
        port: { kind: "number", integer: true, min: 1.5, max: 3 },
        root: { kind: "string" },
      },
      defaults: { mode: "false", port: 3, root: "web" },
    },
    [],
  );
  expect(plan.fixedOptions).toEqual(["root"]);
  expect(plan.truncated).toBe(false);
  expect(plan.answers).toHaveLength(11);
  expect(plan.answers).not.toContainEqual({ mode: "false", port: 3, root: "web" });
  expect(plan.answers).toContainEqual({ flag: true, mode: false, port: 2, root: "web" });
  expect(plan.answers).toContainEqual({ mode: false, port: 3, root: "web" });
});

test("bounded lists include every permitted length without repeating the default", () => {
  const plan = variantAnswers(
    {
      optionTypes: { flags: { kind: "array", items: { kind: "boolean" }, maxItems: 2 } },
      defaults: { flags: [false, true] },
    },
    [],
  );
  expect(plan.answers).toHaveLength(6);
  expect(plan.answers).toContainEqual({ flags: [] });
  expect(plan.answers).not.toContainEqual({ flags: [false, true] });
});

test.each([0, 1])("the shared limit counts the default and detects overflow of %d", (extra) => {
  const max = RECIPE_SOURCE_VARIANT_BUDGET + extra;
  const optionTypes = { n: { kind: "number", min: 1, max, integer: true } } as const;
  const plan = variantAnswers({ optionTypes, defaults: { n: max } }, []);
  expect(plan.answers).toHaveLength(RECIPE_SOURCE_VARIANT_BUDGET - 1);
  expect(plan.answers).not.toContainEqual({ n: max });
  expect(plan.truncated).toBe(extra > 0);
  const missing = variantAnswers({ optionTypes, defaults: {} }, ["n"]);
  expect(missing.answers).toHaveLength(RECIPE_SOURCE_VARIANT_BUDGET);
  expect(missing.truncated).toBe(extra > 0);
});

test("a secret or required free-form answer prevents speculative preparation", () => {
  const optionTypes = { flag: { kind: "boolean" } } as const;
  expect(variantAnswers({ optionTypes, defaults: {} }, ["flag", "secret"]).answers).toEqual([]);
  expect(
    variantAnswers({ optionTypes: { ...optionTypes, root: { kind: "string" } }, defaults: {} }, [
      "flag",
      "root",
    ]).answers,
  ).toEqual([]);
});

test("a large early option cannot starve later options or their joint condition", () => {
  const plan = variantAnswers(
    {
      optionTypes: {
        version: { kind: "number", integer: true, min: 1, max: 10000 },
        cache: { kind: "boolean" },
        docs: { kind: "boolean" },
        extra: { kind: "boolean" },
      },
      defaults: { version: 1, cache: false, docs: false, extra: false },
    },
    [],
    ["options.docs", "{{ options.extra }}"],
  );
  expect(plan.truncated).toBe(true);
  expect(plan.answers).toHaveLength(RECIPE_SOURCE_VARIANT_BUDGET - 1);
  expect(new Set(plan.answers.map((answer) => JSON.stringify(answer))).size).toBe(plan.answers.length);
  expect(plan.answers).toContainEqual({ version: 1, cache: true, docs: false, extra: false });
  expect(plan.answers).toContainEqual({ version: 1, cache: false, docs: true, extra: true });
  expect(plan.answers).toContainEqual({ version: 2, cache: false, docs: false, extra: false });
});

test("condition selectors still get a turn when there are more options than slots", () => {
  const flags = Array.from({ length: RECIPE_SOURCE_VARIANT_BUDGET }, (_, i) => `flag${i}`);
  const plan = variantAnswers(
    {
      optionTypes: Object.fromEntries(flags.map((name) => [name, { kind: "boolean" } as const])),
      defaults: Object.fromEntries(flags.map((name) => [name, false])),
    },
    [],
    ["options.flag255"],
  );
  expect(plan.answers[0]?.flag255).toBe(true);
  expect(plan.truncated).toBe(true);
});
