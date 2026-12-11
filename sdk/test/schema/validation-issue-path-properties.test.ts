import { expect, test } from "bun:test";
import { formatValidationIssuePath, parseConfigSelector, parseValidationIssuePath } from "@lando/sdk/schema";
import { Arbitrary, Effect, Schema } from "effect";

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

test("formatValidationIssuePath round-trips every generated path through parseValidationIssuePath and parseConfigSelector", async () => {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      Arbitrary.array(segment, { maxLength: 8 }),
      (path) =>
        Effect.try({
          try: () => {
            const formatted = formatValidationIssuePath(path);
            const parsed = parseValidationIssuePath(formatted);
            if (parsed === undefined) throw new Error(`Unparseable path ${JSON.stringify(formatted)}`);
            expect(parsed, formatted).toStrictEqual(path);
            expect(formatValidationIssuePath(parsed)).toBe(formatted);

            const written = parseConfigSelector(formatted);
            expect(written).toStrictEqual(
              path.map((part) =>
                typeof part === "number"
                  ? { _tag: "Index", index: part }
                  : { _tag: "Key", key: part, bare: plainIdentifier.test(part) },
              ),
            );
            return true;
          },
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      { seed: 2603, runs: 3000, concurrency: 1 },
    ),
  );
  expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  expect(result).toMatchObject({ runs: 3000, discards: 0 });
});

test("parseConfigSelector round-trips generated [field=value] entry selectors and parseValidationIssuePath rejects them", async () => {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      Arbitrary.all([string, string, bareField, bareValue]),
      ([field, value, plainField, plainValue]) =>
        Effect.try({
          try: () => {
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
            return true;
          },
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      { seed: 2605, runs: 3000, concurrency: 1 },
    ),
  );
  expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  expect(result).toMatchObject({ runs: 3000, discards: 0 });
});
