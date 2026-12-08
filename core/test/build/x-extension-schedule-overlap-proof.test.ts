import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import {
  evolveHistoricalScheduleOverlap,
  scheduleOverlapDeltas,
} from "./x-extension-schedule-overlap-proof.ts";

test("pins the independently reviewed schedule overlap projections", () => {
  expect(createHash("sha256").update(JSON.stringify(scheduleOverlapDeltas)).digest("hex")).toBe(
    "e2142a04717a04fcc9cd480dbc2969c83ed0aab820334853ec5a8bcddc6a12c7",
  );
});

for (const { mode, run, overlap, witness } of scheduleOverlapDeltas) {
  const job = { type: "object", properties: witness, additionalProperties: false };
  const historical = { type: "array", items: job };
  test(`replaces only the reviewed ${mode} run and adds optional overlap`, () => {
    const before = structuredClone(historical);
    expect(evolveHistoricalScheduleOverlap(historical)).toEqual(
      normalizeJsonSchema({ ...historical, items: { ...job, properties: { ...witness, run, overlap } } }),
    );
    expect(historical).toEqual(before);
  });
  test(`preserves a ${mode} job with a tampered run so the drift stays detectable`, () => {
    const input = { ...job, properties: { ...witness, run: { type: "string" } } };
    expect(evolveHistoricalScheduleOverlap(input)).toEqual(normalizeJsonSchema(input));
  });
  test(`preserves a ${mode} job with an unrelated tampered field`, () => {
    const input = { ...job, properties: { ...witness, every: { type: "string", minLength: 3 } } };
    expect(evolveHistoricalScheduleOverlap(input)).toEqual(normalizeJsonSchema(input));
  });
  test(`does not change an open ${mode} job`, () => {
    const input = { ...job, additionalProperties: true };
    expect(evolveHistoricalScheduleOverlap(input)).toEqual(normalizeJsonSchema(input));
  });
}
