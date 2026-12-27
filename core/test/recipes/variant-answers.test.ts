import { expect, test } from "bun:test";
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
  const max = 256 + extra;
  const optionTypes = { n: { kind: "number", min: 1, max, integer: true } } as const;
  const plan = variantAnswers({ optionTypes, defaults: { n: max } }, []);
  expect(plan.answers).toHaveLength(256 - 1);
  expect(plan.answers).not.toContainEqual({ n: max });
  expect(plan.truncated).toBe(extra > 0);
  const missing = variantAnswers({ optionTypes, defaults: {} }, ["n"]);
  expect(missing.answers).toHaveLength(256);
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

test.each([100, 10000])("single changes precede joint conditions with %d versions", (max) => {
  const plan = variantAnswers(
    {
      optionTypes: {
        version: { kind: "number", integer: true, min: 1, max },
        cache: { kind: "boolean" },
        docs: { kind: "boolean" },
        extra: { kind: "boolean" },
      },
      defaults: { version: 1, cache: false, docs: false, extra: false },
    },
    [],
    ["{{ recipe.docs }}", "{{ recipe.extra }}"],
  );
  expect(plan.truncated).toBe(true);
  expect(plan.answers).toHaveLength(256 - 1);
  expect(new Set(plan.answers.map((answer) => JSON.stringify(answer))).size).toBe(plan.answers.length);
  expect(plan.answers).toContainEqual({ version: 1, cache: true, docs: false, extra: false });
  const versions = plan.answers.slice(3, 3 + max - 1);
  expect(versions).toEqual(
    Array.from({ length: Math.min(max - 1, 252) }, (_, index) => ({
      version: index + 2,
      cache: false,
      docs: false,
      extra: false,
    })),
  );
  if (max === 100) expect(plan.answers[102]).toEqual({ version: 1, cache: false, docs: true, extra: true });
});

test("condition selectors still get a turn when there are more options than slots", () => {
  const flags = Array.from({ length: 256 }, (_, i) => `flag${i}`);
  const plan = variantAnswers(
    {
      optionTypes: Object.fromEntries(flags.map((name) => [name, { kind: "boolean" } as const])),
      defaults: Object.fromEntries(flags.map((name) => [name, false])),
    },
    [],
    ["{{ recipe.flag255 }}"],
  );
  expect(plan.answers[0]?.flag255).toBe(true);
  expect(plan.truncated).toBe(true);
});

test("omits constrained-out combinations and promotes dependent defaults for single changes", () => {
  const plan = variantAnswers(
    {
      optionTypes: {
        drupal: { kind: "enum", values: ["11", "12"] },
        php: { kind: "enum", values: ["8.3", "8.4", "8.5"] },
        composer: { kind: "enum", values: ["2", "2.7.7"] },
      },
      defaults: { drupal: "11", php: "8.4", composer: "2" },
    },
    [],
    [],
    [
      { name: "drupal", type: "select", message: "Drupal", choices: ["11", "12"], default: "11" },
      {
        name: "php",
        type: "select",
        message: "PHP",
        choices: ["8.3", "8.4", "8.5"],
        default: "8.4",
        constraints: [{ when: '{{ eq(options.drupal, "12") }}', exclude: ["8.3", "8.4"] }],
      },
      {
        name: "composer",
        type: "select",
        message: "Composer",
        choices: ["2", "2.7.7"],
        default: "2",
        constraints: [{ when: '{{ eq(options.php, "8.5") }}', exclude: ["2.7.7"] }],
      },
    ],
  );
  // Valid combinations:
  // drupal 11: php 8.3 (2, 2.7.7), php 8.4 (2 [default], 2.7.7), php 8.5 (2) => 5 (4 non-default)
  // drupal 12: php 8.5 (2) => 1
  expect(plan.truncated).toBe(false);
  expect(plan.answers).toHaveLength(5);
  expect(plan.answers).toContainEqual({ drupal: "12", php: "8.5", composer: "2" });
  expect(plan.answers).not.toContainEqual({ drupal: "12", php: "8.4", composer: "2" });
  expect(plan.answers).not.toContainEqual({ drupal: "11", php: "8.5", composer: "2.7.7" });
});

test("retains dead-end combinations when multiple constraints exclude every choice", () => {
  const plan = variantAnswers(
    {
      optionTypes: {
        mode: { kind: "enum", values: ["a", "b"] },
        target: { kind: "enum", values: ["x", "y"] },
      },
      defaults: { mode: "a", target: "x" },
    },
    [],
    [],
    [
      { name: "mode", type: "select", message: "Mode", choices: ["a", "b"], default: "a" },
      {
        name: "target",
        type: "select",
        message: "Target",
        choices: ["x", "y"],
        default: "x",
        constraints: [
          { when: '{{ eq(options.mode, "b") }}', exclude: ["x"] },
          { when: '{{ eq(options.mode, "b") }}', exclude: ["y"] },
        ],
      },
    ],
  );
  expect(plan.answers).toContainEqual({ mode: "b", target: "x" });
});
