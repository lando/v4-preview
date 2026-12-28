import { expect, test } from "bun:test";
import { encodeLandofileSourceValue, override, reset } from "@lando/sdk/landofile";
import {
  compileRecipeSource,
  renderCompiledRecipeSnapshot,
  renderRecipeSnapshot,
  selectRecipeVariants,
} from "@lando/sdk/recipes";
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
      when: `{{ recipe.${flag} }}`,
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
    { when: "{{ recipe.a }}", config: { "x-map": { first: "a" }, "x-list": ["a", "tail"] } },
    { when: "{{ recipe.b }}", config: { "x-map": { added: "b" }, "x-list": ["b"] } },
    { when: "{{ recipe.c }}", config: { "x-map": { second: "c" } } },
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
        const rendered = Result.getOrThrow(renderRecipeSnapshot(snapshot, options));
        expect(rendered).toEqual({ ...config, variants });
        expect(JSON.stringify(Result.getOrThrow(selectRecipeVariants(rendered, options)))).toBe(
          JSON.stringify(expected),
        );
        const compiled = Result.getOrThrow(
          renderCompiledRecipeSnapshot(snapshot, options, { appRoot: AbsolutePath.make("/app"), env: {} }),
        );
        expect(compiled.document).toEqual({ ...config, variants });
        expect(compiled.pendingSites.map((site) => site.path)).toEqual([
          ["x-shared"],
          ...variants.map((_, index) => ["variants", index, "when"]),
        ]);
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
    variants: [{ when: "{{ recipe.enabled }}", config: { "x-value": replacement(after) } }],
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  expect(JSON.stringify(snapshot.template).split('"after-99"')).toHaveLength(2);
  for (const enabled of [false, true]) {
    expect(
      Result.getOrThrow(
        selectRecipeVariants(Result.getOrThrow(renderRecipeSnapshot(snapshot, { enabled })), { enabled }),
      ),
    ).toEqual({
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
        when: "{{ recipe.enabled }}",
        config: encodeLandofileSourceValue({ "x-value": override(after) }),
      },
    ],
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  for (const enabled of [false, true]) {
    expect(
      JSON.stringify(
        Result.getOrThrow(
          selectRecipeVariants(Result.getOrThrow(renderRecipeSnapshot(snapshot, { enabled })), { enabled }),
        ),
      ),
    ).toBe(JSON.stringify({ "x-value": enabled ? after : before }));
  }
});

const buildArgs = (args: unknown) => ({ services: { web: { build: { args } } } });

test.each([
  ["overrides", override(["A={{ recipe.value }}"]), buildArgs({ A: "{{ recipe.value }}" })],
  ["clears", [], buildArgs([])],
  ["resets", reset(), { services: { web: { build: {} } } }],
] as const)("drops malformed build arguments when a selected variant %s the list", (_, args, expected) => {
  const fragment = encodeLandofileSourceValue({
    ...buildArgs(["BROKEN"]),
    variants: [{ config: buildArgs(args) }],
  });
  expect(Result.getOrThrow(selectRecipeVariants(fragment, { value: "resolved" }))).toEqual(expected);
});

test("rejects a malformed build argument that survives an ordinary variant merge", () => {
  const fragment = encodeLandofileSourceValue({
    ...buildArgs(["BROKEN"]),
    variants: [{ config: buildArgs(["A=1"]) }],
  });
  expect(Result.isFailure(selectRecipeVariants(fragment, {}))).toBe(true);
});

test("renders overlapping nested conditions in every combination", () => {
  const source = {
    ...base,
    options: { a: booleanOption, b: booleanOption },
    config: { "x-value": { left: "base", right: "base", shared: "unchanged" } },
    variants: [
      { when: "{{ recipe.a }}", config: { "x-value": { left: "a" } } },
      { when: "{{ recipe.b }}", config: { "x-value": { left: "b", right: "b" } } },
    ],
  };
  const { snapshot } = Result.getOrThrow(compileRecipeSource(source, context));
  for (const a of [false, true]) {
    for (const b of [false, true]) {
      expect(
        Result.getOrThrow(
          selectRecipeVariants(Result.getOrThrow(renderRecipeSnapshot(snapshot, { a, b })), { a, b }),
        ),
      ).toEqual({
        "x-value": { left: b ? "b" : a ? "a" : "base", right: b ? "b" : "base", shared: "unchanged" },
      });
    }
  }
});
