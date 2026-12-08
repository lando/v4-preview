import {
  type JsonSchema,
  type JsonValue,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";

export const TYPED_EXPRESSION_PATTERN = "^\\{\\{-?(?:(?!\\{\\{|\\}\\})[\\s\\S])+?-?\\}\\}(?![\\s\\S])";

export const WIRE_TARGETS = [
  ["ConfigTranslateDocumentSetInput", "$.currentLowerV4Fragments.items.fragment", "fragment"],
  ["ConfigTranslateEncodeInput", "$.context.services", "services"],
  ["ConfigTranslateEncodeInput", "$.fragment", "fragment"],
  ["ConfigTranslateInput", "$", "input"],
  ["ConfigTranslateLayerFragment", "$.fragment", "fragment"],
  ["ConfigTranslateOutput", "$.fragment", "fragment"],
  ["ConfigTranslateResult", "$.outputs.items.fragment", "fragment"],
  ["RecipeDecomposeResult", "$.fragment", "fragment"],
] as const;

export const wireObject = (value: unknown): JsonSchema => {
  if (!isJsonObject(value)) throw new Error("Expected captured wire schema object");
  return value;
};

export const atWirePath = (schema: JsonSchema, path: string): JsonSchema =>
  path
    .split(".")
    .slice(1)
    .reverse()
    .reduce<JsonSchema>(
      (child, key) =>
        key === "items" ? { type: "array", items: child } : { type: "object", properties: { [key]: child } },
      schema,
    );

export const tightenWireString = (value: JsonValue): JsonValue => {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      const changed = tightenWireString(child);
      if (changed !== child) return value.map((entry, i) => (i === index ? changed : entry));
    }
  } else if (isJsonObject(value)) {
    if (value.type === "string") return { ...value, minLength: 999 };
    for (const [key, child] of Object.entries(value)) {
      const changed = tightenWireString(child);
      if (changed !== child) return { ...value, [key]: changed };
    }
  }
  return value;
};

const storedReference: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["disposition", "reference"],
  properties: {
    disposition: { type: "string", enum: ["secret-store"] },
    reference: { type: "string", pattern: "^\\$\\{secret:[^}]+\\}$" },
  },
};
const historicalSecretAnswers: JsonSchema = {
  type: "object",
  additionalProperties: {
    anyOf: [
      {
        type: "object",
        additionalProperties: false,
        required: ["disposition", "name"],
        properties: {
          disposition: { type: "string", enum: ["postInit.secretEnv"] },
          name: { type: "string" },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["disposition"],
        properties: { disposition: { type: "string", enum: ["postInit.stdin"] } },
      },
      storedReference,
    ],
  },
};

/** Replay only the reviewed retirement of executable init-only secret sinks. */
export const evolveHistoricalRecipeSecretReferences = (historical: JsonSchema): JsonSchema => {
  if (!Array.isArray(historical.anyOf)) throw new TypeError("Missing historical translation input union");
  let applied = 0;
  const anyOf = historical.anyOf.map((branch) => {
    if (!isJsonObject(branch) || !isJsonObject(branch.properties)) return branch;
    const { properties } = branch;
    if (!jsonEquals(properties._tag, { type: "string", enum: ["recipe-request"] })) return branch;
    if (!jsonEquals(properties.secretAnswers, historicalSecretAnswers))
      throw new TypeError("Historical recipe secret answers differ from the reviewed wire schema");
    applied++;
    return {
      ...branch,
      properties: {
        ...properties,
        secretAnswers: { type: "object", additionalProperties: storedReference },
      },
    };
  });
  if (applied !== 1) throw new TypeError("Expected exactly one historical recipe translation branch");
  return { ...historical, anyOf };
};
