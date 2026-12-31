import { describe, expect, test } from "bun:test";
import {
  AgentEnvConfig,
  AppEnvironmentDefaults,
  AppLabelDefaults,
  AuthoringExpression,
  ConfigTranslateEncodeInput,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  LandofileAuthoringShape,
  ServiceConfig,
  getJsonSchema,
  getJsonSchemaWithDeprecations,
  validatePublicSchemaAnnotations,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { InspectProps, ScenarioProps, VerifyProps } from "../../src/docs/components/props.ts";
import { GuideFrontmatter } from "../../src/docs/guide-frontmatter.ts";

describe("authoring JSON Schema publication", () => {
  test("label lists allow bare names and empty values, but not empty names", () => {
    const decode = Schema.decodeUnknownSync(ServiceConfig);
    expect(decode({ labels: ["bare", "assigned="] }).labels).toEqual({ bare: "", assigned: "" });
    for (const entry of ["", "=x"]) expect(() => decode({ labels: [entry] })).toThrow();
  });

  test.each([LandofileAuthoringShape, LandofileAuthoringFragment, LandofileAuthoringFragmentNative])(
    "authored label maps require finite numbers (schema %$)",
    (schema) => {
      const decode = Schema.decodeUnknownResult(schema);
      const input = (value: number) => ({
        name: "labels",
        services: { web: { image: "alpine", labels: { version: value } } },
      });
      expect(decode(input(1.5))._tag).toBe("Success");
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
        expect(decode(input(value))._tag).toBe("Failure");
    },
  );

  test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "preserves non-JSON runtime numbers in non-environment maps: %p",
    (value) => {
      // Given values accepted by the runtime number schema but not representable as JSON numbers.
      const input = { sysctls: { key: value }, labels: { key: value } };
      // When decoded through the runtime service contract.
      const decoded = Schema.decodeUnknownSync(ServiceConfig)(input);
      // Then JSON-only projection constraints do not narrow runtime acceptance.
      expect(decoded.sysctls?.key).toBe(value);
      expect(decoded.labels?.key).toBe(String(value));
    },
  );
  test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects non-finite environment scalars: %p",
    (value) => {
      // Given a numeric environment value outside the finite scalar contract.
      const input = { environment: { KEY: value } };
      // When / Then: the runtime boundary refuses it instead of stringifying it.
      expect(() => Schema.decodeUnknownSync(ServiceConfig)(input)).toThrow("Expected a finite number");
    },
  );
  test.each([
    ["environment", '{"__proto__":"value"}'],
    ["labels", '{"__proto__":"value"}'],
    ["labels", '["__proto__"]'],
    ["labels", '["__proto__=value"]'],
    ["depends_on", '{"__proto__":{"condition":"service_started"}}'],
    ["sysctls", '{"__proto__":{"nested":true}}'],
    ["extra_hosts", '{"__proto__":{"nested":true}}'],
    ["environment", '{"__proto__":{"nested":true}}'],
    ["labels", '{"__proto__":{"nested":true}}'],
    ["depends_on", '{"__proto__":{"condition":false}}'],
    ["environment", '{"invalid":{},"__proto__":{"nested":true}}'],
  ])("rejects JSON-owned reserved keys in %s", (field, json) => {
    // Given a reserved key in JSON input, not a prototype-setting literal.
    const value: unknown = JSON.parse(json);
    // When it crosses the service boundary.
    const decode = () => Schema.decodeUnknownSync(ServiceConfig)({ [field]: value });
    // Then the existing reserved-key remediation remains intact.
    expect(decode).toThrow(
      field === "environment"
        ? 'The key "__proto__" is reserved and cannot be used in an environment map.'
        : 'The key "__proto__" is reserved and cannot be used in a Landofile map; choose another key.',
    );
  });

  test.each(["environment", "labels"] as const)("rejects nested values in %s maps", (field) => {
    // Given a non-scalar map value outside both accepted input forms.
    const input = { [field]: { nested: {} } };
    // When it crosses the service boundary.
    const decode = () => Schema.decodeUnknownSync(ServiceConfig)(input);
    // Then using a native record does not widen acceptance.
    expect(decode).toThrow();
  });
  test("publishes reserved dependency map keys when projecting service inputs", () => {
    // Given the existing dependency map guard.
    // When its authoring artifact is projected.
    const schema = getJsonSchema("ServiceConfigInput");
    // Then the map branch excludes the same reserved key as runtime decoding.
    expect(schema).toHaveProperty(
      "properties.depends_on.anyOf",
      expect.arrayContaining([
        expect.objectContaining({ type: "object", propertyNames: { not: { const: "__proto__" } } }),
      ]),
    );
  });
  test.each([
    ["sysctls", [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }]],
    [
      "environment",
      [
        { type: "string" },
        { $ref: expect.stringMatching(/^#\/\$defs\/SecretRef(?:_\d+)?$/) },
        { $ref: expect.stringMatching(/^#\/\$defs\/BoundText(?:_\d+)?$/) },
        { $ref: expect.stringMatching(/^#\/\$defs\/RouteText(?:_\d+)?$/) },
        { type: "number" },
        { type: "boolean" },
      ],
    ],
    ["labels", [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }]],
    ["extra_hosts", [{ type: "string" }, { type: "array", items: { type: "string" } }]],
  ])("publishes the bounded map branch when projecting %s", (field, values) => {
    // Given a Compose field accepting maps and string-list shorthand.
    // When the public encoded service schema is emitted.
    const schema = getJsonSchema("ServiceConfigInput");
    // Then the map branch retains the base contract, rather than accepting every JSON value.
    const assignedNames = field === "environment" || field === "labels";
    expect(schema).toHaveProperty(`properties.${field}.anyOf`, [
      {
        type: "object",
        additionalProperties: { anyOf: values },
        propertyNames: assignedNames ? { pattern: /^[\s\S]/u.source } : { not: { const: "__proto__" } },
        ...(assignedNames
          ? {
              allOf: [
                { propertyNames: { pattern: /^(?!__proto__(?![\s\S]))/u.source } },
                ...(field === "environment" ? [{ propertyNames: { pattern: "^[^=]*$" } }] : []),
              ],
            }
          : {}),
      },
      {
        type: "array",
        items:
          field === "environment"
            ? {
                type: "string",
                pattern: expect.any(String),
                allOf: [{ pattern: expect.any(String) }, { pattern: expect.any(String) }],
              }
            : field === "labels"
              ? { type: "string", pattern: "^(?!__proto__(?:=|$))", allOf: [{ pattern: "^[^=]" }] }
              : { type: "string" },
      },
    ]);
  });

  test.each([
    ["AppEnvironmentDefaults", AppEnvironmentDefaults],
    ["AppLabelDefaults", AppLabelDefaults],
  ] as const)("keeps string map constraints when projecting %s", (_name, target) => {
    const schema = getJsonSchemaWithDeprecations(target);
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: { type: "string" },
      maxProperties: 256,
    });
  });

  test("keeps optional agent settings when using native object projection", () => {
    const schema = getJsonSchemaWithDeprecations(AgentEnvConfig);
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: true },
        allow: { type: "array", items: { type: "string" } },
        deny: { type: "array", items: { type: "string" } },
      },
    });
    expect(schema).not.toHaveProperty("required");
  });

  test("retains recursive call expressions when publishing authoring expressions", () => {
    const schema = getJsonSchemaWithDeprecations(AuthoringExpression);
    const { $defs: definitions } = Schema.decodeUnknownSync(
      Schema.Struct({ $defs: Schema.Record(Schema.String, Schema.Unknown) }),
    )(schema);
    expect(Object.values(definitions)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          anyOf: expect.arrayContaining([
            expect.objectContaining({
              properties: expect.objectContaining({
                kind: { type: "string", enum: ["Call"] },
                callee: { type: "string" },
                args: {
                  type: "array",
                  items: { $ref: expect.stringMatching(/^#\/\$defs\/ExpressionNode/) },
                },
              }),
            }),
          ]),
        }),
      ]),
    );
  });

  test.each([
    ["VerifyProps", VerifyProps],
    ["InspectProps", InspectProps],
    ["ScenarioProps", ScenarioProps],
    ["GuideFrontmatter", GuideFrontmatter],
  ] as const)("retains object fields when approximating cross-field checks in %s", (_name, target) => {
    const schema = getJsonSchemaWithDeprecations(target);
    expect(schema).toMatchObject({ type: "object", properties: expect.any(Object) });
  });

  test("publishes router and fragment definitions when requesting the authoring fragment", () => {
    const schema = getJsonSchema("LandofileAuthoringFragment");
    expect(schema).toHaveProperty(
      "anyOf",
      expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({ router: expect.anything() }),
        }),
      ]),
    );
    expect(schema).toHaveProperty("$defs.ServiceConfigInputAuthoringFragment");
    expect(schema).not.toHaveProperty("$defs.ServiceConfigInput");
  });

  test("keeps complete and partial definitions distinct when publishing encode input", () => {
    const name = "ConfigTranslateEncodeInput";
    const schema = getJsonSchemaWithDeprecations(ConfigTranslateEncodeInput);
    const definition = (schema as { $defs?: Record<string, unknown> }).$defs?.[name] as
      | { properties?: Record<string, unknown> }
      | undefined;
    expect(
      definition?.properties ?? (schema as { properties?: Record<string, unknown> }).properties,
    ).toHaveProperty("context");
    expect(
      definition?.properties ?? (schema as { properties?: Record<string, unknown> }).properties,
    ).toHaveProperty("fragment");
    expect(schema).not.toHaveProperty("$defs.ServiceConfigInput");
  });

  test("passes annotation validation when publishing the public registry", () => {
    const issues = validatePublicSchemaAnnotations();
    expect(issues).toEqual([]);
  });
});
