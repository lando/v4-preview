import { expect, test } from "bun:test";
import { encodeCommandResult } from "@lando/sdk/command-result";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { REDACTED, createPayloadRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import {
  type RedactionForProfileOptions,
  createPayloadValues,
  createStandaloneRedactor,
} from "../src/service.ts";

const pem = String.raw`-----BEGIN PRIVATE KEY-----\nMIIabc123\nxyz789==\n-----END PRIVATE KEY-----\n`;
// Each value as stored, beside what a program prints after it reads the escapes.
const stored: ReadonlyArray<readonly [name: string, value: string, printed: string]> = [
  ["quote", String.raw`p\"qrstu`, 'p"qrstu'],
  ["backslash", String.raw`p\\qrstu`, String.raw`p\qrstu`],
  ["slash", String.raw`p\/qrstu`, "p/qrstu"],
  ["tab", String.raw`p\tqrstu`, "p\tqrstu"],
  ["unicode", String.raw`a\u0001bcdef`, "a\u0001bcdef"],
  ["Windows path", String.raw`C:\new\tools`, "C:\new\tools"],
  ["PEM", pem, pem.replaceAll(String.raw`\n`, "\n")],
  ["PEM printed with CRLF", pem, pem.replaceAll(String.raw`\n`, "\r\n")],
];
const modes: ReadonlyArray<readonly [mode: string, options: (value: string) => RedactionForProfileOptions]> =
  [
    ["substring", (value) => ({ redactionTokens: [value] })],
    ["whole-token", (value) => ({ wholeTokenValues: [value] })],
    ["authoritative", (value) => ({ authoritativeTokens: [value] })],
  ];
const cases = modes.flatMap(([mode, options]) =>
  stored.map(([name, value, printed]) => ({ mode, name, options: options(value), value, printed })),
);

test.each(cases)(
  "$mode masks a stored $name in text and split payload bytes",
  ({ options, value, printed }) => {
    const redactor = createStandaloneRedactor("secrets", options);
    for (const spelling of [
      value,
      printed,
      JSON.stringify(printed).slice(1, -1),
      encodeURIComponent(printed),
    ]) {
      const text = `<>${spelling}<>`;
      expect(redactor.redactString(text)).toBe(`<>${REDACTED}<>`);
      const bytes = new TextEncoder().encode(text);
      for (let split = 0; split <= bytes.length; split += 1) {
        const payload = createPayloadRedactor(createPayloadValues([], options));
        const output = Buffer.concat([
          payload.write(bytes.subarray(0, split)),
          payload.write(bytes.subarray(split)),
          payload.flush(),
        ]).toString();
        expect(output).toBe(`<>${REDACTED}<>`);
      }
    }
  },
);

test.each(cases)("$mode masks a stored $name in JSON and YAML envelopes", ({ options, printed }) => {
  const input = {
    command: "test:result",
    resultSchema: Schema.Unknown,
    outcome: { _tag: "success" as const, value: { [`<>${printed}<>`]: `<>${printed}<>` } },
    redactor: createStandaloneRedactor("secrets", options),
  };
  const json: unknown = JSON.parse(Effect.runSync(encodeCommandResult(input)));
  const yaml: unknown = Bun.YAML.parse(Effect.runSync(encodeCommandResult({ ...input, format: "yaml" })));
  expect(Schema.decodeUnknownSync(CommandResultEnvelope)(json).result).toEqual({
    [`<>${REDACTED}<>`]: `<>${REDACTED}<>`,
  });
  expect(yaml).toEqual(json);
});

test("a decoded spelling keeps whole-token matching", () => {
  const redactor = createStandaloneRedactor("secrets", { wholeTokenValues: [String.raw`p\"qrstu`] });
  expect(redactor.redactString('p"qrstu p"qrstu-seo')).toBe(`${REDACTED} p"qrstu-seo`);
});

test.each([String.raw`\n`, String.raw`\u0031\u0032`, String.raw`se\u0063ond`])(
  "an unusable decoding of authoritative %s neither suppresses nor masks text",
  (value) => {
    const redactor = createStandaloneRedactor("secrets", { authoritativeTokens: [value] });
    const text = "first 12\nsecond";
    expect(redactor.redactString(text)).toBe(text);
    const payload = createPayloadRedactor(createPayloadValues([value]));
    const output = Buffer.concat([payload.write(new TextEncoder().encode(text)), payload.flush()]);
    expect(output.toString()).toBe(text);
  },
);

test.each([String.raw`C:\Users\web`, String.raw`left\u12`, 'say "a\\tb"'])(
  "a value that is not a JSON string body gains no spelling: %s",
  (value) => {
    const redactor = createStandaloneRedactor("secrets", { redactionTokens: [value] });
    expect(redactor.redactString(`<>${value}<>`)).toBe(`<>${REDACTED}<>`);
    expect(redactor.redactString('left\t say "a\tb" C:Usersweb')).toBe('left\t say "a\tb" C:Usersweb');
  },
);

test("a known value is not found across a real line break and the next word", () => {
  const input = {
    command: "test:result",
    resultSchema: Schema.Unknown,
    outcome: { _tag: "success" as const, value: { log: "build\nightly7x done, see docs" } },
    redactor: createStandaloneRedactor("secrets", { redactionTokens: ["nightly7x"] }),
  };
  const json: unknown = JSON.parse(Effect.runSync(encodeCommandResult(input)));
  expect(json).toMatchObject({ result: { log: "build\nightly7x done, see docs" } });
});
