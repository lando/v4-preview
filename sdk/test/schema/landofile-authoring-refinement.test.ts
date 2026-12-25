import { describe, expect, test } from "bun:test";
import * as Public from "@lando/sdk/schema";
import { Schema } from "effect";

const producer = {
  sourceKind: "bundled",
  packageName: "@lando/recipe-demo",
  recipeId: "demo",
  manifestVersion: "1.0.0",
  contentDigest: `sha256:${"a".repeat(64)}`,
} as const;

const authoringDecoders = [
  ["complete shape", Schema.decodeUnknownResult(Public.LandofileAuthoringShape)],
  ["fragment", Schema.decodeUnknownResult(Public.LandofileAuthoringFragment)],
] as const;

const provenanceWithServices = (services: Readonly<Record<string, string>>) => ({
  recipe: {
    id: "demo",
    version: "1.0.0",
    producer,
    options: {},
    services,
  },
});

describe("authoring container refinements", () => {
  test.each(authoringDecoders)(
    "rejects duplicate literal service targets alongside an expression in the %s",
    (_name, decode) => {
      // Given
      const input = provenanceWithServices({
        a: "same",
        b: "same",
        c: "{{ env.SERVICE }}",
      });

      // When
      const result = decode(input);

      // Then
      expect(result._tag).toBe("Failure");
    },
  );

  test.each(authoringDecoders)(
    "reads expression-shaped service targets as literal duplicates in the %s",
    (_name, decode) => {
      // Given
      const input = provenanceWithServices({
        a: "{{ env.SERVICE }}",
        b: "{{ env.SERVICE }}",
      });

      // When
      const result = decode(input);

      // Then
      expect(result._tag).toBe("Failure");
    },
  );
});
