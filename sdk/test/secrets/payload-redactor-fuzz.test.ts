import { describe, expect, test } from "bun:test";
import { REDACTED, createPayloadRedactor, isRedactionTokenBoundaryUnit } from "@lando/sdk/secrets";
import { type Values, chunk, generated, mulberry32, replay } from "./payload-fuzz-support.ts";

const sentinel = Buffer.from(REDACTED);
const empty: Values = { substring: [], wholeToken: [] };

const render = (values: Values, chunks: readonly Buffer[]) => {
  const redactor = createPayloadRedactor(() => values);
  return Buffer.concat([...chunks.map((bytes) => redactor.write(bytes)), redactor.flush()]);
};

const batchOracle = (input: Buffer, values: Values) => {
  const tokens = values.wholeToken.map((value) => ({ bytes: Buffer.from(value), token: true }));
  const literals = values.substring.map((value) => ({ bytes: Buffer.from(value), token: false }));
  const candidates = [...tokens, ...literals];
  const output: number[] = [];
  let maskedUntil = 0;
  for (const [start, byte] of input.entries()) {
    let end = start;
    for (const { bytes, token } of candidates) {
      const next = start + bytes.length;
      if (
        token &&
        !(isRedactionTokenBoundaryUnit(input[start - 1]) && isRedactionTokenBoundaryUnit(input[next]))
      )
        continue;
      if (input.subarray(start, next).equals(bytes)) end = Math.max(end, next);
    }
    if (start >= maskedUntil) output.push(...(end > start ? sentinel : [byte]));
    maskedUntil = Math.max(maskedUntil, end);
  }
  return Buffer.from(output);
};

describe("seeded payload redaction", () => {
  test("random chunking and one write give the same bytes after flush", () => {
    for (let seed = 0x61e1_0000; seed < 0x61e1_00c0; seed += 1) {
      const { values, input, steps } = generated(seed);
      const writes = steps.map(({ bytes }) => chunk(bytes));
      const context = replay(seed, values, writes);
      const single = render(values, [input]).toString("hex");
      expect(
        render(
          values,
          writes.map(({ bytes }) => bytes),
        ).toString("hex"),
        context,
      ).toBe(single);
      expect(single, context).toBe(batchOracle(input, values).toString("hex"));
    }
  });

  test("unregistered bytes pass through writes and expiry unchanged", () => {
    for (let seed = 0x61e2_0000; seed < 0x61e2_0060; seed += 1) {
      const { input, steps } = generated(seed);
      const writes = steps.map(({ bytes, after }) => chunk(bytes, after === "expire" ? after : "write"));
      const redactor = createPayloadRedactor(() => empty);
      const context = replay(seed, empty, writes);
      const output: Uint8Array[] = [];
      for (const { bytes, after } of writes) {
        output.push(redactor.write(bytes));
        if (after === "expire") output.push(redactor.expire().bytes);
      }
      output.push(redactor.flush());
      expect(Buffer.concat(output).toString("hex"), context).toBe(input.toString("hex"));
    }
  });

  test("substring holds leave at most a proper prefix waiting and release unrelated bytes immediately", () => {
    for (let seed = 0x61e6_0000; seed < 0x61e6_0060; seed += 1) {
      const { base } = generated(seed);
      const value = Buffer.from(base);
      const size = 1 + mulberry32(seed)(value.length - 1);
      const values: Values = { substring: [base], wholeToken: [] };
      const safe = Buffer.from("#".repeat(1 + size));
      const first = Buffer.concat([safe, value.subarray(0, size)]);
      const second = value.subarray(size);
      const context = replay(seed, values, [chunk(first), chunk(second)]);
      const redactor = createPayloadRedactor(() => values);
      const output = Buffer.from(redactor.write(first));
      // No match has completed, so no sentinel adjustment is necessary for this byte count.
      expect(first.length - output.length, context).toBeLessThanOrEqual(value.length - 1);
      expect(output.toString("hex"), context).toBe(safe.toString("hex"));
      expect(Buffer.from(redactor.write(second)).toString("hex"), context).toBe(sentinel.toString("hex"));
      expect(redactor.retainedBytes(), context).toBeLessThanOrEqual(value.length - 1);
    }
  });

  test("holds at most the longest registered value after each write, including token lookahead", () => {
    for (let seed = 0x61e5_0000; seed < 0x61e5_0060; seed += 1) {
      const { values, steps, token, base } = generated(seed);
      const longest = `${token}!${base}`;
      const limit = Math.max(
        ...[...values.substring, ...values.wholeToken].map((value) => Buffer.byteLength(value)),
      );
      const writes = [...steps.map(({ bytes }) => chunk(bytes)), chunk("#"), chunk(longest)];
      const context = replay(seed, values, writes);
      const redactor = createPayloadRedactor(() => values);
      for (const [index, { bytes }] of writes.entries()) {
        const output = redactor.write(bytes);
        if (index === writes.length - 2)
          expect(Buffer.from(output).at(-1), `${context} write=${index}`).toBe(35);
        expect(redactor.retainedBytes(), `${context} write=${index}`).toBeLessThanOrEqual(limit);
      }
    }
  });
});
