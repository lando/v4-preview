import { describe, expect, test } from "bun:test";
import { createAttributedPayload } from "@lando/redaction/attributed-payload";
import { createPayloadRedactor } from "@lando/sdk/secrets";
import { type Source, type Write, bytesOf, generate, sentinel } from "./support/attributed-payload-fuzz.ts";

const collect = (seed: number) => {
  const plan = generate(seed, false);
  const writes: Write[] = [];
  const payload = createAttributedPayload<Source>(
    () => plan.values,
    (source, bytes) => writes.push({ source, bytes: Buffer.from(bytes) }),
  );
  for (const step of plan.steps) payload.write(step.source, step.bytes);
  payload.flush();
  return { ...plan, writes };
};

describe("seeded attributed payload redaction", () => {
  test("emission order agrees with redacting the merged input as one stream", () => {
    for (let seed = 0x5a11_0000; seed < 0x5a11_0060; seed += 1) {
      const { values, steps, writes, singleWriteOracle, context } = collect(seed);
      const single = createPayloadRedactor(() => values);
      const output = Buffer.concat([single.write(bytesOf(steps)), single.flush()]);
      expect(bytesOf(writes).toString("hex"), context).toBe(output.toString("hex"));
      expect(output.toString("hex"), context).toBe(bytesOf(singleWriteOracle).toString("hex"));
    }
  });

  test("each source keeps its clear bytes in order and receives the sentinels that start there", () => {
    for (let seed = 0x5a12_0000; seed < 0x5a12_0060; seed += 1) {
      const { steps, writes, singleWriteOracle, context } = collect(seed);
      for (const source of ["stdout", "stderr"] as const) {
        const forSource = (write: Write) => write.source === source;
        const received = writes.filter(forSource);
        const clear = received.filter(({ bytes }) => !bytes.equals(sentinel));
        const expected = steps.filter((step) => forSource(step) && step.keep);
        expect(bytesOf(clear).toString("hex"), `${context} source=${source}`).toBe(
          bytesOf(expected).toString("hex"),
        );
        expect(bytesOf(received).toString("hex"), `${context} source=${source}`).toBe(
          bytesOf(singleWriteOracle.filter(forSource)).toString("hex"),
        );
      }
    }
  });
});
