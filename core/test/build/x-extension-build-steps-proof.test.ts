import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { buildStepsFamilies, evolveHistoricalBuildSteps } from "./x-extension-build-steps-proof.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

const deltaFile = resolve(import.meta.dirname, "fixtures/x-extension-build-steps.delta.json");
const delta = wireObject(await Bun.file(deltaFile).json());

test("pins the reviewed build steps delta and the source it froze", async () => {
  const bytes = await Bun.file(deltaFile).bytes();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "955a8ad684581374ee2e119b6eef960c3433e3f91db1277cf89452afc3b58ae4",
  );
  expect(delta.provenance).toEqual({
    commit: "2a453cb0d6333b8d7582aa41cd2d624cda996034",
    sources: {
      "sdk/src/schema/build-block.ts": "4c06a13ef35d2c50b22078bb366f9e465a2acef61f947febbea4dedd594da595",
    },
  });
  expect(buildStepsFamilies.length).toBe(3);
});

for (const [index, family] of buildStepsFamilies.entries()) {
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
    expect(evolveHistoricalBuildSteps(historical)).toEqual(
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
    const evolved = evolveHistoricalBuildSteps(input);
    expect(evolved).toEqual(normalizeJsonSchema(input));
    expect(evolved).not.toEqual(evolveHistoricalBuildSteps(service));
  });
}
