import { expect, test } from "bun:test";
import {
  encodeCommandResult,
  identityRedactor,
  redactValueWithPolicy,
  structuralRedaction,
} from "@lando/sdk/command-result";
import { DEFAULT_PASSWORD, REDACTED, createRedactor, isUsableExactRedactionValue } from "@lando/sdk/secrets";
import { Arbitrary, Effect, Schema } from "effect";

// Include JSON escapes, fragments of the sentinel, and a lone surrogate.
const FRAGMENTS = [
  "\\",
  "\\\\",
  '"',
  "n",
  "t",
  "u0041",
  "Q",
  "A",
  "x",
  "[",
  "redacted",
  "]",
  "\t",
  "\n",
  "🙂",
  "\ud800",
] as const;

const SEED = 2888;
const RUNS = 2_000;

const fragment = Arbitrary.schema(Schema.Literals(FRAGMENTS));
const text = Arbitrary.array(fragment, { maxLength: 8 }).pipe(Arbitrary.map((parts) => parts.join("")));
const registeredSecret = text.pipe(Arbitrary.filter(isUsableExactRedactionValue));
const secrets = Arbitrary.array(registeredSecret, { minLength: 1, maxLength: 3 });
const document = Arbitrary.all([text, text, text]).pipe(
  Arbitrary.map(([first, second, third]) => ({
    [first]: { nested: [second, third], secret: third },
    nested: { [second]: [first, third], list: [third] },
    token: second,
    password: DEFAULT_PASSWORD,
  })),
);
const generated = Arbitrary.all([document, secrets]).pipe(
  Arbitrary.map(([result, values]) => ({ result, values })),
);

type Generated = {
  readonly result: Record<string, unknown>;
  readonly values: ReadonlyArray<string>;
};

const check = async (property: (value: Generated) => boolean) => {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(generated, property, { seed: SEED, runs: RUNS }),
  );
  expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
};

const collectStrings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value !== null && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      collectStrings(item, out);
    }
  return out;
};

/** The registered value is allowed only inside an emitted sentinel marker. */
const outsideSentinel = (text: string): string => text.split(REDACTED).join("");
const jsonSpelling = (text: string): string => JSON.stringify(text).slice(1, -1);

const encode = (result: unknown, values: ReadonlyArray<string>) =>
  Effect.runSync(
    encodeCommandResult({
      command: "test:redaction",
      resultSchema: Schema.Unknown,
      outcome: { _tag: "success" as const, value: result },
      redactor: createRedactor("secrets", { values }),
    }),
  );

test("masks a public default credential whole when redaction would split it", () => {
  const line = Effect.runSync(
    encodeCommandResult({
      command: "test:result",
      resultSchema: Schema.Struct({ password: Schema.String }),
      outcome: { _tag: "success" as const, value: { password: DEFAULT_PASSWORD } },
      redactor: createRedactor("secrets", { values: ["lan"] }),
    }),
  );
  expect(JSON.parse(line)).toMatchObject({ result: { password: REDACTED } });
});

test("masks the field value when redaction makes its key secret-named", () => {
  const redactor = {
    ...identityRedactor,
    redactString: (text: string) => (text === "u0074oken" ? "[redacted]token" : text),
  };
  const policy = structuralRedaction(Schema.Record(Schema.String, Schema.String));
  const output = redactValueWithPolicy(redactor, policy, { u0074oken: "hunter2" });
  expect(output).toEqual({ "[redacted]token": REDACTED });
});

test("emitted schema-unknown strings carry no registered value and re-encode unchanged", async () => {
  await check(({ result, values }) => {
    const line = encode(result, values);
    const parsed = JSON.parse(line) as { result: unknown };
    for (const emitted of collectStrings(parsed.result)) {
      const decoded = outsideSentinel(emitted);
      if (decoded.length === 0) continue;
      const escaped = outsideSentinel(jsonSpelling(emitted));
      for (const secret of values) {
        if (decoded.includes(secret) || escaped.includes(secret)) return false;
      }
    }
    return encode(parsed.result, values) === line;
  });
});
