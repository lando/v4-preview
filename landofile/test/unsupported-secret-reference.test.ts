import { expect, test } from "bun:test";
import { unsupportedSecretReferenceError } from "../src/unsupported-secret-reference.ts";

test.each([
  ["string", ["services", "app", "schedule", 0, "run"]],
  ["list", ["services", "app", "schedule", 0, "run", 1]],
] as const)("tags a secret in a %s schedule run as unsupported-secret-reference", (_form, path) => {
  // When
  const error = unsupportedSecretReferenceError({
    source: { file: ".lando.yml", layer: "base", path },
    references: ["TOKEN"],
    value: "${secret:TOKEN}",
  });
  // Then
  expect(error._tag).toBe("LandofileValidationError");
  expect(error.issues[0]?.rule).toBe("unsupported-secret-reference");
  expect(error.issues[0]?.path).toEqual(path);
});
