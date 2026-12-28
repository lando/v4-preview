import { expect, test } from "bun:test";
import { Result } from "effect";
import {
  deriveRecipeProducer,
  recipeFamilyKey,
  recipeVersionedKey,
  sameRecipeVersion,
  validateLandofileRecipeProvenance,
} from "../../src/recipes/provenance.ts";

const producer = {
  sourceKind: "bundled",
  packageName: "recipes",
  recipeId: "php",
  manifestVersion: "1.0.0",
  contentDigest: `sha256:${"a".repeat(64)}`,
} as const;
const provenance = { id: "php", version: "1.0.0", producer, options: {} };
test("bundled-vs-local family separation", () => {
  expect(recipeFamilyKey(deriveRecipeProducer(producer))).not.toBe(
    recipeFamilyKey({ ...producer, sourceKind: "local" }),
  );
});
test("versioned identity includes digest and rejects digest drift", () => {
  const left = deriveRecipeProducer(producer);
  const drifted = { ...producer, contentDigest: `sha256:${"b".repeat(64)}` };
  expect(recipeVersionedKey(left)).not.toBe(recipeVersionedKey(drifted));
  expect(sameRecipeVersion(left, drifted)).toBe(false);
  expect(sameRecipeVersion(left, deriveRecipeProducer(producer))).toBe(true);
});
test.each([
  ["identity-mismatch", { ...provenance, id: "ruby" }, "producer.recipeId"],
  ["version-mismatch", { ...provenance, version: "2.0.0" }, "producer.manifestVersion"],
  ["service-map-not-injective", { ...provenance, services: { a: "web", b: "web" } }, "services"],
  ["malformed", 42, undefined],
  ["malformed", "php", undefined],
] as const)("provenance reason %s", (reason, value, path) => {
  const result = validateLandofileRecipeProvenance(value);
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure.reason).toBe(reason);
    if (path) expect(result.failure.path).toBe(path);
  }
});
