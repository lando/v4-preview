import { expect, test } from "bun:test";
import { encodeLandofileSourceValue, override } from "@lando/sdk/landofile";
import { compileRecipeSource, renderCompiledRecipeSnapshot, renderRecipeSnapshot } from "@lando/sdk/recipes";
import { AbsolutePath } from "@lando/sdk/schema";
import { Result } from "effect";

const context = { sourceKind: "local", packageName: "example", assets: [] } as const;
const base = { id: "example", title: "Example", description: "Example", version: "1.0.0" };
const booleanOption = { type: { kind: "boolean" }, default: false };

test("emits shared recipe configuration once across independent variants", () => {
  const flags = ["a", "b", "c", "d", "e", "f"];
  const source = {
    ...base,
    options: Object.fromEntries(flags.map((flag) => [flag, booleanOption])),
    config: {
      "x-shared": ["shared-sentinel", ...Array.from({ length: 200 }, (_, i) => `value-${i}`)],
      "x-flags": Object.fromEntries(flags.map((flag) => [flag, false])),
    },
    variants: flags.map((flag) => ({
      when: `options.${flag}`,
      config: { "x-flags": { [flag]: true } },
    })),
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  const serialized = JSON.stringify(snapshot.template);
  expect(serialized.split('"shared-sentinel"')).toHaveLength(2);
  expect(serialized.length).toBeLessThan(16_000);
});

test("renders each assignment with ordered merges and preserves authored expression sites", () => {
  const config = {
    "x-shared": "{{ recipe.name }}",
    "x-map": { first: "base", second: "base" },
    "x-list": ["base", "tail"],
  };
  const variants = [
    { when: "options.a", config: { "x-map": { first: "a" }, "x-list": ["a", "tail"] } },
    { when: "options.b", config: { "x-map": { added: "b" }, "x-list": ["b"] } },
    { when: "options.c", config: { "x-map": { second: "c" } } },
  ];
  const source = {
    ...base,
    options: { a: booleanOption, b: booleanOption, c: booleanOption },
    config,
    variants,
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  for (const a of [false, true]) {
    for (const b of [false, true]) {
      for (const c of [false, true]) {
        const options = { a, b, c };
        const expected = {
          "x-shared": "{{ recipe.name }}",
          "x-map": { first: a ? "a" : "base", second: c ? "c" : "base", ...(b ? { added: "b" } : {}) },
          "x-list": b ? ["b"] : [a ? "a" : "base", "tail"],
        };
        expect(JSON.stringify(Result.getOrThrow(renderRecipeSnapshot(snapshot, options)))).toBe(
          JSON.stringify(expected),
        );
        const compiled = Result.getOrThrow(
          renderCompiledRecipeSnapshot(snapshot, options, { appRoot: AbsolutePath.make("/app"), env: {} }),
        );
        expect(compiled.document).toEqual(expected);
        expect(compiled.pendingSites.map((site) => site.path)).toEqual([["x-shared"]]);
      }
    }
  }
});

test.each(["array", "object"] as const)("does not enlarge an all-different %s replacement", (kind) => {
  const before = Array.from({ length: 100 }, (_, i) => `before-${i}`);
  const after = Array.from({ length: 100 }, (_, i) => `after-${i}`);
  const replacement = (values: string[]) =>
    kind === "array" ? values : Object.fromEntries(values.map((value, i) => [`key-${i}`, value]));
  const source = {
    ...base,
    options: { enabled: booleanOption },
    config: { "x-value": replacement(before) },
    variants: [{ when: "options.enabled", config: { "x-value": replacement(after) } }],
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  expect(JSON.stringify(snapshot.template).split('"Conditional"')).toHaveLength(2);
  for (const enabled of [false, true]) {
    expect(Result.getOrThrow(renderRecipeSnapshot(snapshot, { enabled }))).toEqual({
      "x-value": replacement(enabled ? after : before),
    });
  }
});

test("preserves key order when a variant replaces an object with reordered keys", () => {
  const before = { first: "one", second: "two" };
  const after = { second: "two", first: "one" };
  const source = {
    ...base,
    options: { enabled: booleanOption },
    config: { "x-value": before },
    variants: [
      {
        when: "options.enabled",
        config: encodeLandofileSourceValue({ "x-value": override(after) }),
      },
    ],
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  expect(JSON.stringify(snapshot.template).split('"Conditional"')).toHaveLength(2);
  for (const enabled of [false, true]) {
    expect(JSON.stringify(Result.getOrThrow(renderRecipeSnapshot(snapshot, { enabled })))).toBe(
      JSON.stringify({ "x-value": enabled ? after : before }),
    );
  }
});

test("renders overlapping nested conditions in every combination", () => {
  const source = {
    ...base,
    options: { a: booleanOption, b: booleanOption },
    config: { "x-value": { left: "base", right: "base", shared: "unchanged" } },
    variants: [
      { when: "options.a", config: { "x-value": { left: "a" } } },
      { when: "options.b", config: { "x-value": { left: "b", right: "b" } } },
    ],
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  for (const a of [false, true]) {
    for (const b of [false, true]) {
      expect(Result.getOrThrow(renderRecipeSnapshot(snapshot, { a, b }))).toEqual({
        "x-value": { left: b ? "b" : a ? "a" : "base", right: b ? "b" : "base", shared: "unchanged" },
      });
    }
  }
});
