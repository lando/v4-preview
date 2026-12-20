import { describe, expect, test } from "bun:test";
import { REDACTED, createPayloadRedactor, isRedactionTokenBoundaryUnit } from "@lando/sdk/secrets";
import { type Chunk, type Values, chunk, generated, mulberry32, replay } from "./payload-fuzz-support.ts";

const marker = Buffer.from("\n| notice |\n");
const sentinel = Buffer.from(REDACTED);

const assertSafe = (seed: number, values: Values, steps: readonly Chunk[]) => {
  const context = replay(seed, values, steps);
  const raw = Buffer.concat(steps.map(({ bytes }) => bytes));
  const leftBoundaries = new Set<number>();
  const output: Uint8Array[] = [];
  // The public span observer locates copied bytes; only the original input decides token eligibility.
  const visibleToRaw: number[] = [];
  const redactor = createPayloadRedactor(
    () => values,
    (offset, length, copied) => {
      for (let index = 0; index < length; index += 1) visibleToRaw.push(copied ? offset + index : -1);
    },
  );
  let rawOffset = 0;
  for (const { bytes, after } of steps) {
    output.push(redactor.write(bytes));
    rawOffset += bytes.length;
    if (after === "barrier") {
      const expired = Buffer.from(redactor.expire().bytes);
      if (expired.length > 0) expect(expired.toString("hex"), context).toBe(sentinel.toString("hex"));
      output.push(expired);
    }
    if (after === "boundary" || after === "barrier") {
      redactor.boundary();
      leftBoundaries.add(rawOffset);
    }
    if (after === "barrier") {
      output.push(marker);
      for (const _byte of marker) visibleToRaw.push(-1);
    }
  }
  output.push(redactor.flush());
  const visible = Buffer.concat(output);
  expect(visibleToRaw.length, context).toBe(visible.length);
  for (const value of values.substring)
    expect(visible.includes(value), `${context} value=${value}`).toBe(false);
  for (const value of values.wholeToken) {
    const bytes = Buffer.from(value);
    for (let at = raw.indexOf(bytes); at >= 0; at = raw.indexOf(bytes, at + 1)) {
      if (!(leftBoundaries.has(at) || isRedactionTokenBoundaryUnit(raw[at - 1]))) continue;
      if (!isRedactionTokenBoundaryUnit(raw[at + bytes.length])) continue;
      const start = visibleToRaw.indexOf(at);
      const exposed =
        start >= 0 &&
        bytes.every(
          (byte, index) => visibleToRaw[start + index] === at + index && visible[start + index] === byte,
        );
      expect(exposed, `${context} value=${value} rawOffset=${at}`).toBe(false);
    }
  }
  return visible;
};

describe("seeded payload barriers", () => {
  test("a visible barrier masks a held prefix and permits a token after nonboundary input", () => {
    for (let seed = 0x61e3_0000; seed < 0x61e3_0060; seed += 1) {
      const { values, base, token } = generated(seed);
      const cut = 1 + mulberry32(seed)(Buffer.byteLength(base) - 1);
      const bytes = Buffer.from(base);
      assertSafe(seed, values, [
        chunk(bytes.subarray(0, cut), "barrier"),
        chunk(bytes.subarray(cut)),
        chunk("x", "barrier"),
        chunk(token.slice(0, 2), "boundary"),
        chunk(`${token.slice(2)}!`),
      ]);
    }
  });

  test("random barriers protect substring values and raw whole-token occurrences", () => {
    for (let seed = 0x61e4_0000; seed < 0x61e4_00c0; seed += 1) {
      const { values, steps } = generated(seed);
      assertSafe(
        seed,
        values,
        steps.map(({ bytes, after }) => chunk(bytes, after === "expire" ? "write" : after)),
      );
    }
  });

  test("seed 1642332169: expiry beside a token does not turn its raw neighbor into a boundary", () => {
    const seed = 1642332169;
    const { base, token } = generated(seed);
    const values = { substring: [base], wholeToken: [token] };
    const steps = [chunk(`${token}${base.slice(0, 1)}`, "barrier")];
    expect(assertSafe(seed, values, steps).toString(), replay(seed, values, steps)).toBe(
      `${token}${REDACTED}${marker.toString()}`,
    );
  });
});
