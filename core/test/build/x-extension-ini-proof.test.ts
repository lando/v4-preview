import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { iniDeltas } from "./fixtures/x-extension-ini.delta.ts";
import { evolveHistoricalIni } from "./x-extension-ini-proof.ts";

test("pins the independently modeled ini projections", () => {
  expect(createHash("sha256").update(JSON.stringify(iniDeltas)).digest("hex")).toBe(
    "fcddba48b143962835ec01f3ae20330ed374009d324708ea83d1fc862e7df812",
  );
});

for (const { mode, field, witness: extraArgs } of iniDeltas) {
  const service = {
    type: "object",
    properties: { type: { type: "string" }, image: { type: "string" }, ports: {}, extraArgs },
    required: ["type"],
    additionalProperties: false,
  };
  const unrelated = { type: "object", properties: { extraArgs } };
  test(`adds only optional ini to the reviewed ${mode} service`, () => {
    const historical = { anyOf: [unrelated, service] };
    const before = structuredClone(historical);
    const evolved = evolveHistoricalIni(historical);
    expect(evolved).toEqual(
      normalizeJsonSchema({
        anyOf: [unrelated, { ...service, properties: { ...service.properties, ini: field } }],
      }),
    );
    expect(historical).toEqual(before);
  });
  test(`preserves a tampered ${mode} ini so the drift stays detectable`, () => {
    const input = { ...service, properties: { ...service.properties, ini: { type: "number" } } };
    const evolved = evolveHistoricalIni(input);
    expect(evolved).toEqual(normalizeJsonSchema(input));
    expect(evolved).not.toEqual(evolveHistoricalIni(service));
  });
  test(`does not change an unreviewed ${mode} projection`, () => {
    const input = { ...service, properties: { ...service.properties, extraArgs: { minItems: 7 } } };
    expect(evolveHistoricalIni(input)).toEqual(normalizeJsonSchema(input));
  });
}
