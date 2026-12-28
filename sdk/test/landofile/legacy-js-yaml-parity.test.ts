import { expect, test } from "bun:test";
import { join } from "node:path";
import { inspect, isDeepStrictEqual } from "node:util";
import { isLegacyTagged, parseLegacyLandofile } from "@lando/sdk/landofile";
import { Effect, Result } from "effect";
import { CORE_SCHEMA, Type, YAMLException, load, types } from "js-yaml";

type Document = {
  readonly source: string;
  readonly content: string;
  readonly restriction?: string;
};

class TaggedValue {
  constructor(
    readonly tag: string,
    readonly value: unknown,
  ) {}
}

// Keep merge semantics but not timestamp typing. Local tags are data, not file loads.
const oracleSchema = CORE_SCHEMA.extend({
  implicit: [types.merge],
  explicit: (["scalar", "sequence", "mapping"] as const).map(
    (kind) => new Type("!", { kind, multi: true, construct: (value, tag) => new TaggedValue(tag, value) }),
  ),
});

const withoutSpans = (value: unknown): unknown => {
  if (isLegacyTagged(value)) return new TaggedValue(value.tag, withoutSpans(value.value));
  if (Array.isArray(value)) return value.map(withoutSpans);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, withoutSpans(member)]));
  return value;
};

const readOracle = (content: string): Result.Result<unknown, YAMLException> => {
  try {
    return Result.succeed(load(content, { schema: oracleSchema }));
  } catch (error) {
    if (!(error instanceof YAMLException)) throw error;
    return Result.fail(error);
  }
};

const compare = ({ source, content, restriction }: Document): void => {
  const expected = readOracle(content);
  const actual = Effect.runSync(
    parseLegacyLandofile({ mode: "legacy", file: source, content }).pipe(Effect.result),
  );
  if (Result.isSuccess(expected) && Result.isSuccess(actual)) {
    // Strict deep equality uses Object.is for scalar leaves, including -0 and NaN.
    if (restriction === undefined && isDeepStrictEqual(withoutSpans(actual.success.value), expected.success))
      return;
  }
  if (restriction !== undefined && Result.isSuccess(expected) && Result.isFailure(actual)) {
    if (actual.failure.line !== undefined && actual.failure.column !== undefined) return;
  }
  const show = (value: unknown) =>
    inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null });
  throw new Error(
    `${source}${restriction === undefined ? "" : ` (${restriction})`}\n${JSON.stringify(content)}\n` +
      `js-yaml: ${Result.isSuccess(expected) ? show(expected.success) : expected.failure.message}\n` +
      `Lando: ${Result.isSuccess(actual) ? show(withoutSpans(actual.success.value)) : actual.failure.message}`,
  );
};

test("matches Lando 3 values in every vendored YAML file", async () => {
  const yamlFiles = new Bun.Glob("**/*.{yml,yaml}");
  const roots = ["../../../plugins/lando3/test/fixtures/corpus", "../fixtures/lando3"];
  for (const root of roots) {
    const cwd = join(import.meta.dir, root);
    const files = [...yamlFiles.scanSync({ cwd, dot: true })].sort();
    expect(files.length, root).toBeGreaterThan(0);
    for (const file of files) {
      compare({ source: `${root}/${file}`, content: await Bun.file(join(cwd, file)).text() });
    }
  }
});

test.each([
  "path: !load 007\nother: !import true\nempty: !load\n",
  "items: [!load null, !custom ~, !load '', !import [007, true]]",
  "path:\n  !load 007\n",
  "path: &a\n  !load 007\ncopy: *a",
  "path: !load\n  &a true\ncopy: *a",
  "\ufeff---\nname: demo\n",
  "\ufeff\ufeffname: demo\n",
])("matches Lando 3 tag and stream semantics for %j", (content) => {
  compare({ source: "legacy input", content });
});

const picker = (seed: number) => {
  let state = seed;
  return <T>(choices: readonly [T, ...T[]]): T => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return choices[(state >>> 0) % choices.length] ?? choices[0];
  };
};
type Pick = ReturnType<typeof picker>;

const scalar = (pick: Pick) =>
  pick([
    "007",
    "-0",
    "-00",
    "-0.0",
    "0o17",
    "0x1F",
    "1e3",
    "1e700",
    "-.5",
    ".5",
    ".inf",
    ".nan",
    "True",
    "yes",
    "~",
    "1_000",
    "2020-01-01",
    "8080:80",
    "a#b",
    "https://a.test",
    "'007'",
    '"two words"',
    "café",
    "007\u00a0",
    "word\u00a0#text",
  ]);

const block = (pick: Pick): string => {
  const value = scalar(pick);
  const key = pick(["007", "-0", "~", "true", "'007'", '"service"', "x#y"]);
  // Nested lists always start with a nonempty inner item: js-yaml misreads `- -\n- a`.
  return pick([
    `${key}: ${value}\nitems:\n- ${scalar(pick)}\n- ${scalar(pick)}\n`,
    `- - ${value}\n  - ${scalar(pick)}\n- [${scalar(pick)}]\n`,
    `command: ${pick(["echo", "print"])}\n  ${pick(["hello", "there"])}\n\n  ${value}\n`,
    `a: &a {shared: ${value}, first: 1}\nb: &b {shared: other, second: 2}\n` +
      `out:\n  <<: *a\n  <<: *b\n  "<<": ${scalar(pick)}\n  first: 3\n`,
    `x: !load ${pick(["run.sh", "./setup.sh"])}\ny: !import [one, two]\n`,
  ]);
};

const flow = (pick: Pick): string => {
  const separator = pick([", ", ",\n  ", ", # comment\n  ", ",\r\n  "]);
  const entries = [
    `${pick(["007", "-0", "true", "'007'"])}: ${scalar(pick)}`,
    `items: [${scalar(pick)}${separator}${scalar(pick)}]`,
  ];
  const end = pick(["", "\n", " # end\n"]);
  return pick([
    `value: {${entries.join(separator)}}${end}`,
    `value: [${scalar(pick)}${separator}{${entries.join(separator)}}]${end}`,
    `a: &a {shared: ${scalar(pick)}, first: 1}\nb: &b {shared: other, second: 2}\n` +
      `value: {${["<<: *a", "<<: *b", '"<<": literal', "second: 3"].join(separator)}}${end}`,
  ]);
};

const quoted = (pick: Pick): string => {
  const line = pick(["\n", "\n\n", "\r\n", "\r\n\r\n"]);
  const body = pick([
    `'${pick(["two words", "it''s", "true"])} ${line}  ${pick(["café", "done"])}'`,
    `"${pick(["a\\ ", "a\\t", "\\x41\\u263a\\ ", "a\\N", "a\\e"])}  ${line}  b"`,
    `"${pick(["a", "a\\t", "\\x41"])}\\${line}  ${pick(["b", "café"])}"`,
  ]);
  return `value: ${body}${pick(["", "\n", "\nnext: 1\n"])}`;
};

const blockScalar = (pick: Pick): string => {
  const header = pick(["|", ">", "|-", ">-", "|+", ">+", "|2", ">2+", "|-2"]);
  const line = pick(["\n", "\r\n"]);
  const [prefix, indent, sibling] = pick([
    ["value: ", "  ", "next: 1"],
    ["- ", "  ", "- next"],
    ["outer:\n  value: ", "    ", "  next: 1"],
  ]);
  const body = [
    pick(["one", "# literal", "- x", "one  "]),
    ...pick([[], ["two"], ["", "two"], ["  more", "two", ""], ["\t"]]),
  ].map((text) => (text === "" ? text : `${indent}${text}`));
  return `${prefix}${header}${line}${body.join(line)}${pick(["", line, `${line}${sibling}${line}`])}`;
};

const generators = { block, flow, quoted, "block scalar": blockScalar };
for (const [name, generate] of Object.entries(generators)) {
  test(`generated ${name} documents match Lando 3 values`, () => {
    for (let index = 1; index <= 256; index++) {
      const seed = Math.imul(index, 0x9e3779b1) >>> 0;
      const pick = picker(seed);
      // Only real document markers; js-yaml misreads a bare `----` as a list.
      const content = `${pick(["", "---\n"])}${generate(pick)}`;
      compare({ source: `${name}, seed ${seed}`, content });
    }
  });
}

// The opt-out is attached to the constructed syntax, never inferred from error prose.
test.each([
  ["duplicate anchor", "a: &same x\nb: &same y\n"],
  ["anchor on a key", "{&key a: b}"],
  ["tag on a key", "{!!str a: b}"],
  ["alias on a key", "{a: &key x, *key : b}"],
  ["explicit ? key", "? a\n: b\n"],
  ["single-pair flow entry", "[a: b]"],
  ["flow key with no colon", "{a}"],
  ["tab indentation", "a: [\n\tb\n]"],
])("keeps the deliberate restriction: %s", (restriction, content) => {
  compare({ source: "restriction table", content, restriction });
});
