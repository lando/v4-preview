import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { jsonEquals } from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { buildPrepareFamilies, evolveHistoricalBuildPrepare } from "./x-extension-build-prepare-proof.ts";
import { buildStepsFamilies } from "./x-extension-build-steps-proof.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

const deltaFile = resolve(import.meta.dirname, "fixtures/x-extension-build-prepare.delta.json");
const delta = wireObject(await Bun.file(deltaFile).json());

test("pins the reviewed build prepare delta and the source it froze", async () => {
  const bytes = await Bun.file(deltaFile).bytes();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "e13e8b86164a71599853a67073d79721dd188e4e00c8bc76061b9a84cc07eae8",
  );
  expect(delta.provenance).toEqual({
    commit: "1f42853d41d4cfa3c3a7055e5ebbac8cc5c1f621",
    sources: {
      "sdk/src/schema/build-block.ts": "6be11e45dbbd7ceeaf584dc2baf80e616dddc8a2f628ad56995262a61473ce79",
    },
  });
  expect(buildPrepareFamilies.length).toBe(3);
});

test("starts from the build steps delta's reviewed successors", () => {
  for (const { witness } of buildPrepareFamilies)
    expect(buildStepsFamilies.some(({ field }) => jsonEquals(field, witness))).toBe(true);
});

for (const [index, family] of buildPrepareFamilies.entries()) {
  const service = {
    type: "object",
    properties: { type: { type: "string" }, image: { type: "string" }, build: family.witness },
    required: ["type"],
    additionalProperties: false,
  };

  test(`replaces only the reviewed build union on service family ${index}`, () => {
    const unrelated = { type: "object", properties: { build: family.witness } };
    const historical = { anyOf: [unrelated, service] };
    const before = structuredClone(historical);
    expect(evolveHistoricalBuildPrepare(historical)).toEqual(
      normalizeJsonSchema({
        anyOf: [unrelated, { ...service, properties: { ...service.properties, build: family.field } }],
      }),
    );
    expect(historical).toEqual(before);
  });

  test(`keeps a tampered build union on service family ${index} so the drift stays detectable`, () => {
    const input = {
      ...service,
      properties: { ...service.properties, build: { ...family.witness, minProperties: 7 } },
    };
    const evolved = evolveHistoricalBuildPrepare(input);
    expect(evolved).toEqual(normalizeJsonSchema(input));
    expect(evolved).not.toEqual(evolveHistoricalBuildPrepare(service));
  });
}
