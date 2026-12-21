import { describe, expect, test } from "bun:test";
import { createAttributedPayload } from "@lando/redaction/attributed-payload";
import { isRedactionTokenBoundaryUnit } from "@lando/sdk/secrets";
import { type Source, bytesOf, generate, sentinel } from "./support/attributed-payload-fuzz.ts";

const marker = Buffer.from("\n| notice |\n");

describe("seeded attributed payload barriers", () => {
  test("the merged visible transcript masks substring values and raw whole-token occurrences", () => {
    for (let seed = 0x5a13_0000; seed < 0x5a13_0060; seed += 1) {
      const { values, steps, context } = generate(seed, true);
      const input = bytesOf(steps);
      const leftBoundaries = new Set<number>();
      const transcript: Buffer[] = [];
      const payload = createAttributedPayload<Source>(
        () => values,
        (_source, bytes) => transcript.push(Buffer.from(bytes)),
      );
      let rawOffset = 0;
      for (const [index, step] of steps.entries()) {
        payload.write(step.source, step.bytes);
        rawOffset += step.bytes.length;
        if (!step.barrierAfter) continue;
        payload.barrier();
        leftBoundaries.add(rawOffset);
        if (index === 1) {
          // The first substring is split before completion: expiry must mask its prefix before the notice.
          expect(transcript.at(-1), context).toEqual(sentinel);
        }
        transcript.push(marker);
      }
      payload.flush();
      const visible = Buffer.concat(transcript);
      for (const value of values.substring) expect(visible.includes(value), context).toBe(false);
      for (const value of values.wholeToken) {
        const bytes = Buffer.from(value);
        // This corpus puts every occurrence of a whole-token value in a qualified raw position.
        // The attributed API does not expose offsets, so verify that premise before testing absence.
        for (let at = input.indexOf(bytes); at >= 0; at = input.indexOf(bytes, at + 1)) {
          expect(
            (leftBoundaries.has(at) || isRedactionTokenBoundaryUnit(input[at - 1])) &&
              isRedactionTokenBoundaryUnit(input[at + bytes.length]),
            `${context} value=${value} rawOffset=${at}`,
          ).toBe(true);
        }
        expect(visible.includes(bytes), `${context} value=${value}`).toBe(false);
      }
    }
  });
});
