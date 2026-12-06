import { DuplicateYamlKeyError, MinimalYamlError, parseMinimalYaml } from "@lando/paths/yaml-min";
import { parseLandofile } from "@lando/sdk/landofile";
import { Effect, Result } from "effect";
import { parseRecipeYaml } from "../../src/recipes/manifest/parser.ts";

/** Where a reader says the input went wrong, with the source text from that column to the end of its line. */
export interface ErrorLocation {
  readonly fragment: string;
  readonly line: number;
  readonly column: number | undefined;
}

export type Outcome = { readonly ok: unknown } | { readonly error: ErrorLocation };

export const READERS = ["landofile", "config", "recipe"] as const;
export type Reader = (typeof READERS)[number];

// A leading byte order mark is not document content, so it never counts as a column.
const sourceLines = (input: string): ReadonlyArray<string> => input.replace(/^\uFEFF/, "").split(/\r?\n/);

const located = (input: string, line: number, column: number | undefined): Outcome => {
  const text = sourceLines(input)[line - 1] ?? "";
  return { error: { fragment: column === undefined ? text : text.slice(column - 1), line, column } };
};

const failure = (
  input: string,
  at: { readonly line?: number | undefined; readonly column?: number | undefined },
): Outcome => located(input, at.line ?? 0, at.column);

const configFailure = (input: string, error: MinimalYamlError): Outcome => {
  if (error instanceof DuplicateYamlKeyError) return failure(input, error.repeated);
  // config.yml carries its location only in the message, which never repeats the rejected text.
  const [, line, column] = /at line (\d+), column (\d+)/.exec(error.message) ?? [];
  return failure(input, {
    line: Number(line ?? 0),
    column: column === undefined ? undefined : Number(column),
  });
};

export const read: Readonly<Record<Reader, (input: string) => Outcome>> = {
  landofile: (input) => {
    const result = Effect.runSync(
      Effect.result(parseLandofile({ file: ".lando.yml", cwd: "/app", content: input })),
    );
    return Result.isSuccess(result) ? { ok: result.success } : failure(input, result.failure);
  },
  config: (input) => {
    try {
      return { ok: parseMinimalYaml(input) };
    } catch (error) {
      if (error instanceof MinimalYamlError) return configFailure(input, error);
      throw error;
    }
  },
  recipe: (input) => {
    const result = Effect.runSync(Effect.result(parseRecipeYaml({ source: "recipe.yml", content: input })));
    return Result.isSuccess(result) ? { ok: result.success } : failure(input, result.failure);
  },
};

export type YamlReading = { readonly ok: unknown } | { readonly rejected: true };

/** Bun's YAML 1.2 parser is the reference reading for every input a Lando reader accepts. */
export const readYaml = (input: string): YamlReading => {
  try {
    return { ok: Bun.YAML.parse(input) };
  } catch {
    return { rejected: true };
  }
};

/** Strict equality keeps `-0` apart from `0`. */
export const sameValue = (left: unknown, right: unknown): boolean => Bun.deepEquals(left, right, true);

export type Expected = Outcome | ((input: string) => Outcome);

export const ok = (value: unknown): Outcome => ({ ok: value });

const locate = (input: string, fragment: string, after: boolean): Outcome => {
  for (const [index, text] of sourceLines(input).entries()) {
    const offset = text.indexOf(fragment);
    if (offset >= 0) return located(input, index + 1, offset + 1 + (after ? fragment.length : 0));
  }
  throw new Error(`${JSON.stringify(fragment)} does not occur in ${JSON.stringify(input)}`);
};

/** An error located at the first occurrence of `fragment`. */
export const err =
  (fragment: string): Expected =>
  (input) =>
    locate(input, fragment, false);

/** An error located just past the first occurrence of `prefix`. */
export const errAfter =
  (prefix: string): Expected =>
  (input) =>
    locate(input, prefix, true);

/** An error that names its line but no column. */
export const errLine =
  (line: number): Expected =>
  (input) =>
    located(input, line, undefined);

export const resolveExpected = (expected: Expected, input: string): Outcome =>
  typeof expected === "function" ? expected(input) : expected;
