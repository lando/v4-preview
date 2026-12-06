import { expect, test } from "bun:test";
import {
  CONTEXTS,
  DIFFERENCE_APPLIES,
  RESTRICTIONS,
  type ScalarContext,
  YAML_DIFFERENCES,
  type YamlDifference,
} from "./dialect.ts";
import { READERS, type Reader, read, readYaml, sameValue } from "./readers.ts";

const SPELLING_COUNT = 400;
const SEED = 0x5eed;

/** A 31-bit linear congruential generator; its low bits cycle quickly, so draws use the high ones. */
const lcg = (seed: number) => {
  let state = seed;
  return (bound: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * bound);
  };
};

const PLAIN_PIECES = [
  ..."aZ079-+._e:# ,[]{}'\"\\@`%!&*?|>~/$",
  "\u00a0",
  "\t",
  "null",
  "true",
  "false",
  "True",
  "NULL",
  "~",
  "1e3",
  "0x1F",
  "-0o17",
  ".5",
  "+1",
  "007",
  "-0",
  "1.5",
  "yes",
  ".inf",
  ".NaN",
  "8080:80",
  "http://h:1",
  "${V}",
  "C:\\Users",
  "a: b",
  ": ",
  " #c",
] as const;

const DOUBLE_PIECES = [
  ..."ab1 #:,[]{}'",
  ...[
    String.raw`\n`,
    String.raw`\t`,
    String.raw`\x41`,
    String.raw`\u00e9`,
    String.raw`\U0001F600`,
    String.raw`\\`,
    String.raw`\"`,
    String.raw`\/`,
    String.raw`\ `,
    String.raw`\_`,
    String.raw`\N`,
    String.raw`\q`,
    String.raw`\x4`,
    String.raw`\uD800`,
    String.raw`\U00110000`,
  ],
  "\u00a0",
] as const;

const SINGLE_PIECES = [...'ab1 #:,[]{}"\\', "''", "\u00a0"] as const;

const spellings = (count: number): ReadonlyArray<string> => {
  const draw = lcg(SEED);
  const pieces = (pool: ReadonlyArray<string>, min: number): string =>
    Array.from({ length: min + draw(3) }, () => pool[draw(pool.length)] ?? "").join("");
  const found = new Set<string>();
  while (found.size < count) {
    const style = draw(10);
    found.add(
      style < 6
        ? pieces(PLAIN_PIECES, 1)
        : style < 8
          ? `"${pieces(DOUBLE_PIECES, 0)}"`
          : `'${pieces(SINGLE_PIECES, 0)}'`,
    );
  }
  return [...found];
};

const restrictedReaders = (context: ScalarContext, spelling: string): ReadonlySet<Reader> =>
  new Set(RESTRICTIONS.filter(({ applies }) => applies(context, spelling)).flatMap(({ readers }) => readers));

const recordedDifferences = (context: ScalarContext, spelling: string): ReadonlyArray<YamlDifference> =>
  (Object.keys(YAML_DIFFERENCES) as YamlDifference[]).filter((difference) =>
    DIFFERENCE_APPLIES[difference](context, spelling),
  );

test(`${SPELLING_COUNT} generated scalar spellings read alike in every context and match YAML 1.2`, () => {
  // Given
  const inputs = spellings(SPELLING_COUNT).flatMap((spelling) =>
    (Object.keys(CONTEXTS) as ScalarContext[]).map((context) => ({
      context,
      spelling,
      input: CONTEXTS[context](spelling),
    })),
  );
  const failures: string[] = [];
  let acceptedInputs = 0;
  // When
  for (const { context, spelling, input } of inputs) {
    const outcomes = READERS.map((reader) => ({ reader, outcome: read[reader](input) }));
    const yaml = readYaml(input);
    const report = (problem: string) =>
      `${context} ${JSON.stringify(spelling)}: ${problem} ${JSON.stringify(
        Object.fromEntries(outcomes.map(({ reader, outcome }) => [reader, outcome])),
      )}`;

    if (outcomes.some(({ outcome }) => "ok" in outcome)) acceptedInputs += 1;
    for (const { reader, outcome } of outcomes) {
      if (!("ok" in outcome)) continue;
      if ("ok" in yaml && sameValue(yaml.ok, outcome.ok)) continue;
      if (recordedDifferences(context, spelling).length === 0)
        failures.push(report(`${reader} differs from Bun.YAML ${JSON.stringify(yaml)}:`));
    }

    const restricted = restrictedReaders(context, spelling);
    const applicable = outcomes.filter(({ reader }) => !restricted.has(reader));
    const values = applicable.flatMap(({ outcome }) => ("ok" in outcome ? [outcome.ok] : []));
    const [first] = values;
    if (values.length !== 0 && values.length !== applicable.length)
      failures.push(report("only some readers accept"));
    else if (values.some((value) => !sameValue(value, first))) failures.push(report("readers disagree"));
  }
  // Then
  expect(failures).toEqual([]);
  // A generator whose spellings every reader rejects would prove nothing.
  expect(acceptedInputs).toBeGreaterThan(inputs.length / 2);
});
