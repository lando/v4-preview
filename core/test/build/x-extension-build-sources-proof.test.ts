import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { JsonSchema, JsonValue } from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { buildSourcesDeltas } from "./fixtures/x-extension-build-sources.delta.ts";
import { evolveHistoricalBuildSources } from "./x-extension-build-sources-proof.ts";

test("pins the independently modeled build sources projections", () => {
  expect(createHash("sha256").update(JSON.stringify(buildSourcesDeltas)).digest("hex")).toBe(
    "5f77455163f3fcf864d1fa900839af165b3ae08414333593a3ec68018fac5e21",
  );
});

for (const { mode, field, witness: run } of buildSourcesDeltas) {
  const step = {
    type: "object",
    properties: { run, user: { type: "string" } },
    required: ["run"],
    additionalProperties: false,
  };
  const block = (
    artifact: JsonValue,
    app: JsonValue = { anyOf: [{ type: "string" }, step] },
  ): JsonSchema => ({
    type: "object",
    properties: { artifact, app },
  });
  test(`adds only optional sources to the reviewed ${mode} build.artifact step`, () => {
    const historical = block({ anyOf: [{ type: "string" }, step, { type: "array", items: step }] });
    const before = structuredClone(historical);
    const withSources = { ...step, properties: { ...step.properties, sources: field } };
    expect(evolveHistoricalBuildSources(historical)).toEqual(
      normalizeJsonSchema(
        block({ anyOf: [{ type: "string" }, withSources, { type: "array", items: withSources }] }),
      ),
    );
    expect(historical).toEqual(before);
  });
  test(`leaves the ${mode} build.app step and a step outside a build block unchanged`, () => {
    const outside = { type: "object", properties: { artifact: step } };
    expect(evolveHistoricalBuildSources(outside)).toEqual(normalizeJsonSchema(outside));
    const evolved = evolveHistoricalBuildSources(block(step, step));
    expect(evolved).toEqual(
      normalizeJsonSchema(block({ ...step, properties: { ...step.properties, sources: field } }, step)),
    );
  });
  test(`preserves a tampered ${mode} sources so the drift stays detectable`, () => {
    const tampered = { ...step, properties: { ...step.properties, sources: { type: "number" } } };
    const evolved = evolveHistoricalBuildSources(block(tampered));
    expect(evolved).toEqual(normalizeJsonSchema(block(tampered)));
    expect(evolved).not.toEqual(evolveHistoricalBuildSources(block(step)));
  });
  test(`does not change an unreviewed ${mode} step projection`, () => {
    const other = { ...step, properties: { ...step.properties, run: { minItems: 7 } } };
    expect(evolveHistoricalBuildSources(block(other))).toEqual(normalizeJsonSchema(block(other)));
  });
}
