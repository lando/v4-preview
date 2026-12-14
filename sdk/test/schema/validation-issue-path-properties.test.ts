import { expect, test } from "bun:test";
import {
  type ConfigSelectorSegment,
  formatValidationIssuePath,
  parseConfigSelector,
  parseValidationIssuePath,
} from "@lando/sdk/schema";
import { Arbitrary, Schema } from "effect";
import { checkProperty } from "../../../test/property.ts";

const fragment = Arbitrary.schema(
  Schema.Literals([
    "",
    "a",
    "A",
    "_",
    "-",
    ".",
    "[",
    "]",
    '"',
    "\\",
    "=",
    "+",
    "0",
    "01",
    "10",
    " ",
    "\t",
    "\n",
    "\r",
    "\0",
    "services",
    "web-app",
    "x.dotted",
    "8.3",
    "8web",
    "name=x",
    "[+]",
    "é",
    "日本",
    "🌿",
    "__proto__",
    "constructor",
  ]),
);
const choose = <A>(first: Arbitrary.Arbitrary<A>, ...rest: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: rest.length }))).pipe(
    Arbitrary.flatMap((index) => rest[index - 1] ?? first),
  );
const string = choose(
  Arbitrary.schema(Schema.String),
  Arbitrary.array(fragment, { maxLength: 5 }).pipe(Arbitrary.map((parts) => parts.join(""))),
);
const segment = choose<string | number>(
  string,
  Arbitrary.schema(
    Schema.Union([
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
      Schema.Literals([0, 1, 9, 10, Number.MAX_SAFE_INTEGER]),
    ]),
  ),
);
const bareField = Arbitrary.all([
  Arbitrary.schema(Schema.Literals(["a", "A", "_", "name"])),
  Arbitrary.array(Arbitrary.schema(Schema.Literals(["a", "B", "_", "-", "0", "9"])), { maxLength: 8 }),
]).pipe(Arbitrary.map(([head, tail]) => head + tail.join("")));
const bareValue = string.pipe(
  Arbitrary.map((value) => value.replaceAll("]", "").replaceAll('"', "").trim() || "a"),
);
const plainIdentifier = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const expectedSegment = (part: string | number): ConfigSelectorSegment =>
  typeof part === "number"
    ? { _tag: "Index", index: part }
    : { _tag: "Key", key: part, bare: plainIdentifier.test(part) };

test("formatValidationIssuePath round-trips every generated path through parseValidationIssuePath and parseConfigSelector", () =>
  checkProperty(Arbitrary.array(segment, { maxLength: 8 }), { seed: 2603, runs: 3000 }, (path) => {
    const formatted = formatValidationIssuePath(path);
    const parsed = parseValidationIssuePath(formatted);
    if (parsed === undefined) throw new Error(`Unparseable path ${JSON.stringify(formatted)}`);
    expect(parsed, formatted).toStrictEqual(path);
    expect(formatValidationIssuePath(parsed)).toBe(formatted);

    expect(parseConfigSelector(formatted), formatted).toStrictEqual(path.map(expectedSegment));
  }));

test("parseConfigSelector round-trips generated [field=value] entry selectors and parseValidationIssuePath rejects them", () =>
  checkProperty(
    Arbitrary.all([string, string, bareField, bareValue]),
    { seed: 2605, runs: 3000 },
    ([field, value, plainField, plainValue]) => {
      const cases = [
        [`[${JSON.stringify(field)}=${JSON.stringify(value)}]`, field, value],
        [`[${plainField}=${JSON.stringify(value)}]`, plainField, value],
        [`[${plainField}=${plainValue}]`, plainField, plainValue],
      ] as const;
      for (const [selector, expectedField, expectedValue] of cases) {
        expect(parseConfigSelector(selector), selector).toStrictEqual([
          { _tag: "Match", field: expectedField, value: expectedValue },
        ]);
        expect(parseValidationIssuePath(selector), selector).toBeUndefined();
      }
    },
  ));

test("composes generated matches with literal brackets and indices without accepting malformed boundaries", () =>
  checkProperty(
    Arbitrary.all([Arbitrary.array(segment, { minLength: 1, maxLength: 5 }), string, string, bareField]),
    { seed: 2608, runs: 128 },
    ([prefix, field, value, tail]) => {
      const key = `${field}=[${value}]`;
      const index = prefix.length;
      const match = `[${JSON.stringify(field)}=${JSON.stringify(value)}]`;
      const suffix = `[${JSON.stringify(key)}][${index}]${match}.${tail}`;
      const start = formatValidationIssuePath(prefix);
      const selector = `${start}${suffix}`;
      expect(parseConfigSelector(selector), selector).toStrictEqual([
        ...prefix.map(expectedSegment),
        { _tag: "Key", key, bare: false },
        { _tag: "Index", index },
        { _tag: "Match", field, value },
        { _tag: "Key", key: tail, bare: true },
      ]);
      expect(parseValidationIssuePath(selector), selector).toBeUndefined();
      for (const malformed of [
        `${start}.${suffix}`,
        `${start}${match.slice(0, -1)}`,
        `${start}${match}${tail}`,
        `${start}["\\q"=${JSON.stringify(value)}]`,
      ]) {
        expect(parseConfigSelector(malformed), malformed).toBeUndefined();
      }
    },
  ));
