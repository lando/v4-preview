import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { environmentNameDelta } from "./fixtures/x-extension-environment-name.delta.ts";
import { evolveHistoricalEnvironmentName } from "./x-extension-environment-name-proof.ts";

const unreserved = { patternProperties: { "^(?!__proto__(?![\\s\\S]))": {} }, additionalProperties: false };
const assignable = { patternProperties: { "^[^=]*$": {} }, additionalProperties: false };
const environmentMap = {
  type: "object",
  additionalProperties: false,
  patternProperties: { "^[\\s\\S]": { type: "string" } },
  allOf: [unreserved],
};
const assignments = { type: "array", items: { type: "string", pattern: "=" } };

test("pins the independently modeled environment-name checks", () => {
  expect(createHash("sha256").update(JSON.stringify(environmentNameDelta)).digest("hex")).toBe(
    "6682da0a549f2e253b63a76e5fcf8564ba5ea9e2bb5ff9832386089ef3eaa76a",
  );
});

test("adds only the = refusal to a reviewed historical environment map", () => {
  const historical = { anyOf: [environmentMap, assignments] };
  const before = structuredClone(historical);
  const evolved = evolveHistoricalEnvironmentName(historical);
  expect(evolved).toEqual(
    normalizeJsonSchema({ anyOf: [{ ...environmentMap, allOf: [unreserved, assignable] }, assignments] }),
  );
  expect(historical).toEqual(before);
});

test.each([
  ["a tampered reserved-name check", { ...environmentMap, allOf: [{ ...unreserved, minProperties: 1 }] }],
  ["an extra name check", { ...environmentMap, allOf: [unreserved, { ...assignable, maxProperties: 9 }] }],
  [
    "a map with another first name check",
    { ...environmentMap, patternProperties: { "^[A-Za-z_][A-Za-z0-9_]*$": { type: "string" } } },
  ],
  ["an open map", { ...environmentMap, additionalProperties: true }],
])("does not change %s", (_name, input) => {
  expect(evolveHistoricalEnvironmentName(input)).toEqual(normalizeJsonSchema(input));
});
