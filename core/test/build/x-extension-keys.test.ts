import { describe, expect, test } from "bun:test";
import {
  LandofileAuthoringShape,
  LandofileShape,
  ServiceConfig,
  ServiceConfigInput,
  getJsonSchema,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

describe("x-* extension keys", () => {
  test("LandofileShape and ServiceConfig accept x-* keys and reject unknown non-extension keys", () => {
    const validLandofile = Schema.decodeUnknownResult(LandofileShape)(
      {
        name: "demo",
        "x-team": { owner: "platform" },
        services: {
          web: {
            image: "nginx:alpine",
            "x-custom": [1, 2, 3],
          },
        },
      },
      { onExcessProperty: "error" },
    );
    expect(Result.isSuccess(validLandofile)).toBe(true);

    const invalidLandofile = Schema.decodeUnknownResult(LandofileShape)(
      { name: "demo", unknownRootKey: true },
      { onExcessProperty: "error" },
    );
    expect(Result.isFailure(invalidLandofile)).toBe(true);

    const validService = Schema.decodeUnknownResult(ServiceConfig)(
      { image: "nginx:alpine", "x-meta": "ok" },
      { onExcessProperty: "error" },
    );
    expect(Result.isSuccess(validService)).toBe(true);

    const invalidService = Schema.decodeUnknownResult(ServiceConfig)(
      { image: "nginx:alpine", unknownServiceKey: true },
      { onExcessProperty: "error" },
    );
    expect(Result.isFailure(invalidService)).toBe(true);
  });

  test("ServiceConfigInput and LandofileAuthoringShape accept x-* keys under strict excess-property checks", () => {
    const validInput = Schema.decodeUnknownResult(ServiceConfigInput)(
      { image: "nginx:alpine", "x-note": "authored" },
      { onExcessProperty: "error" },
    );
    expect(Result.isSuccess(validInput)).toBe(true);

    const validAuthoring = Schema.decodeUnknownResult(LandofileAuthoringShape)(
      { name: "demo", "x-note": "authored", services: { web: { image: "nginx:alpine", "x-svc": 1 } } },
      { onExcessProperty: "error" },
    );
    expect(Result.isSuccess(validAuthoring)).toBe(true);
  });

  test("published JSON Schemas advertise patternProperties for x-* keys while closing additionalProperties", () => {
    for (const name of [
      "LandofileShape",
      "ServiceConfig",
      "ServiceConfigInput",
      "LandofileAuthoringShape",
    ] as const) {
      const schema = getJsonSchema(name) as {
        readonly additionalProperties?: unknown;
        readonly patternProperties?: Record<string, unknown>;
      };
      expect(schema.additionalProperties, name).toBe(false);
      expect(
        Object.keys(schema.patternProperties ?? {}).some((pattern) => pattern.startsWith("^x-")),
        name,
      ).toBe(true);
    }
  });
});
