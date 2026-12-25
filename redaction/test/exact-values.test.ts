import { expect, test } from "bun:test";
import { LOG_LINE_TRUNCATED_MARKER } from "@lando/sdk/log-follow";
import { REDACTED, createPayloadRedactor } from "@lando/sdk/secrets";
import { LONGEST_MATCHED_VALUE, cutLongValues, expandRedactionValues } from "../src/exact-values.ts";
import { createOutputLineRedactor } from "../src/line-stream.ts";
import { createPayloadValues, createStandaloneRedactor } from "../src/service.ts";

test.each([
  ["\ud800private", "\\ud800private"],
  ["\udc00private", "\\udc00private"],
])("masks raw and JSON forms when %j contains a lone surrogate", (secret, escaped) => {
  // Given
  const options = { redactionTokens: [secret] };
  const text = `<>${secret}<>${escaped}<>`;
  const expected = `<>${REDACTED}<>${REDACTED}<>`;

  // When
  const strings = createStandaloneRedactor("secrets", options);
  const payload = createPayloadRedactor(createPayloadValues([], options));
  const stringOutput = strings.redactString(text);
  const payloadOutput = Buffer.concat([
    payload.write(new TextEncoder().encode(text)),
    payload.flush(),
  ]).toString();

  // Then
  expect(stringOutput).toBe(expected);
  expect(payloadOutput).toBe(expected);
});

test("derives a CRLF variant of an LF value and an LF variant of a CRLF value", () => {
  // Given a value registered with each line ending.
  const lf = expandRedactionValues(["left\nright"]);
  const crlf = expandRedactionValues(["left\r\nright"]);

  // Then both spellings are matchable from either registration.
  expect(lf).toContain("left\nright");
  expect(lf).toContain("left\r\nright");
  expect(crlf).toContain("left\r\nright");
  expect(crlf).toContain("left\nright");
});

test("applies every encoding to each line-ending variant", () => {
  // Given an LF value that will be printed with CRLF.
  const values = expandRedactionValues(["left\nright"]);

  // Then the JSON-escaped and URI-encoded forms of the CRLF spelling are present too.
  expect(values).toContain(JSON.stringify("left\r\nright").slice(1, -1));
  expect(values).toContain(encodeURIComponent("left\r\nright"));
  expect(values).toContain(Buffer.from("left\r\nright", "utf8").toString("base64"));
});

test("whole-token values inherit line-ending variants", () => {
  const values = expandRedactionValues(["left\nright"], "whole-token");

  expect(values).toContain("left\r\nright");
});

test("a single-line value gains no line-ending variant", () => {
  const values = expandRedactionValues(["plain-token"]);

  expect(values.filter((value) => value.includes("\n") || value.includes("\r"))).toEqual([]);
});

test("a CRLF-registered multi-line value masks LF output end to end", () => {
  // Given a value registered with CRLF and a stream that prints LF.
  const values = ["left\r\nright"];
  const output = createOutputLineRedactor({
    redactor: createStandaloneRedactor("secrets"),
    payloadValues: createPayloadValues(values),
  });
  const encoder = new TextEncoder();

  // When
  const lines = [...output.write(encoder.encode("before left\nright after\n")), ...output.end()];

  // Then neither half survives.
  expect(lines).toEqual(["before [redacted] after"]);
});

/** Repeatable numbers in [0, limit), so a failure names the split that caused it. */
const numbers = (seed: number) => {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
};
const textFrom = (alphabet: string, length: number): string => {
  const next = numbers(length);
  const characters = [...alphabet];
  let text = "";
  while (text.length < length) text += characters[next(characters.length)];
  return text;
};
const base64Text = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const longSecrets: ReadonlyArray<readonly [string, string]> = [
  ["just over the limit", textFrom(base64Text, LONGEST_MATCHED_VALUE + 1)],
  ["of key text", textFrom(base64Text, 5_000)],
  ["of JSON text", textFrom('ab"\\[]{}:, ', 5_000)],
  ["of two-unit characters", "😀".repeat(1_500)],
  ["of mixed-width characters", textFrom("a€é😀", 5_000)],
  ["just over the limit, starting with a two-unit character", `😀${textFrom("ab😀", LONGEST_MATCHED_VALUE)}`],
  ["of one character", "a".repeat(5_000)],
  ["of several lines", Array.from({ length: 60 }, (_, line) => textFrom(base64Text, 60 + line)).join("\n")],
  ["with a long blank run", `start${" ".repeat(3_000)}end`],
];

/** What each output path shows: whole text, and a stream split at the given byte offsets. */
const shown = (secret: string) => {
  const redactor = createStandaloneRedactor("secrets", { redactionTokens: [secret] });
  const values = createPayloadValues([secret]);
  return {
    whole: (text: string) => redactor.redactString(text),
    split: (text: string, offsets: Iterable<number>) => {
      const payload = createPayloadRedactor(values);
      const bytes = new TextEncoder().encode(text);
      const output: Uint8Array[] = [];
      let start = 0;
      for (const end of [...offsets, bytes.length]) {
        output.push(payload.write(bytes.subarray(start, end)));
        start = end;
      }
      return Buffer.concat([...output, payload.flush()]).toString();
    },
  };
};

test.each(longSecrets)("a long secret %s reads as one sentinel in every form", (_label, secret) => {
  const { whole, split } = shown(secret);
  for (const form of expandRedactionValues([secret])) {
    expect(whole(`<${form}>`)).toBe(`<${REDACTED}>`);
    expect(split(`<${form}>`, [])).toBe(`<${REDACTED}>`);
  }
});

test.each(longSecrets)("a long secret %s stays masked however its output is split", (_label, secret) => {
  const { split } = shown(secret);
  const text = `<${secret}>`;
  const { length } = new TextEncoder().encode(text);
  const next = numbers(7);
  for (let round = 0; round < 60; round += 1) {
    const offsets = Array.from({ length: 1 + next(8) }, () => next(length)).sort((a, b) => a - b);
    expect(split(text, offsets), `split at ${offsets}`).toBe(`<${REDACTED}>`);
  }
  // Around each cut, and one byte at a time.
  for (let cut = LONGEST_MATCHED_VALUE - 3; cut < length; cut += LONGEST_MATCHED_VALUE - 1)
    for (let offset = cut; offset < Math.min(cut + 6, length); offset += 1)
      expect(split(text, [offset]), `split at ${offset}`).toBe(`<${REDACTED}>`);
  expect(split(text, Array(length).keys())).toBe(`<${REDACTED}>`);
});

test("a line cut off inside a long secret stays masked", () => {
  const secret = textFrom(base64Text, 5_000);
  const { whole } = shown(secret);
  for (const kept of [1, 1_022, 1_023, 1_024, 1_025, 3_000, 4_999])
    expect(whole(`${secret.slice(0, kept)}${LOG_LINE_TRUNCATED_MARKER}`)).toBe(
      `${REDACTED}${LOG_LINE_TRUNCATED_MARKER}`,
    );
});

test("most of a long secret is masked when only a part of it is printed", () => {
  const secret = textFrom(base64Text, 5_000);
  const output = shown(secret).whole(secret.slice(100, 4_900));
  expect(output).toContain(REDACTED);
  expect(output.length).toBeLessThan(2 * LONGEST_MATCHED_VALUE);
});

test("a stream holds back at most one piece of a long secret", () => {
  const secret = textFrom(base64Text, 64 * 1_024);
  const payload = createPayloadRedactor(createPayloadValues([secret]));
  let held = 0;
  for (const byte of new TextEncoder().encode(secret)) {
    payload.write(new Uint8Array([byte]));
    held = Math.max(held, payload.retainedBytes());
  }
  expect(held).toBeLessThan(LONGEST_MATCHED_VALUE);
});

test("a repeated character costs one piece, and a value at the limit is not cut", () => {
  expect(cutLongValues(["a".repeat(64 * 1_024)])).toEqual(["a".repeat(LONGEST_MATCHED_VALUE)]);
  const atLimit = textFrom(base64Text, LONGEST_MATCHED_VALUE);
  expect(cutLongValues([atLimit])).toEqual([atLimit]);
});

test("a long secret with line breaks does not hold back the end of an ordinary line", () => {
  for (const newline of ["\n", "\r\n"])
    for (let width = 1; width < 80; width += 1) {
      const secret = Array(60)
        .fill(`${"k".repeat(width)}${newline}${newline}`)
        .join("")
        .trim();
      const payload = createPayloadRedactor(createPayloadValues([secret]));
      // An ordinary line can end in the character the secret's lines end in.
      const line = `${width < 8 ? "ready" : "desk"}${newline}`;
      expect(Buffer.from(payload.write(new TextEncoder().encode(line))).toString(), `width ${width}`).toBe(
        line,
      );
    }
});
