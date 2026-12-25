import { Schema } from "effect";

const isObject = Schema.is(Schema.JsonObject);

// This walker covers the assertion keywords used by the MCP schema tests.
// Fail on an unfamiliar keyword so adding constraints cannot silently skip QA.
export const conforms = (schema: Schema.Json, value: Schema.Json): boolean => {
  if (typeof schema === "boolean") return schema;
  if (!isObject(schema)) return false;
  for (const key of Object.keys(schema)) {
    if (
      ![
        "type",
        "properties",
        "required",
        "enum",
        "const",
        "anyOf",
        "items",
        "description",
        "additionalProperties",
      ].includes(key)
    ) {
      throw new TypeError(`Unsupported MCP schema keyword: ${key}`);
    }
  }
  if (
    schema.additionalProperties !== undefined &&
    schema.additionalProperties !== false &&
    !isObject(schema.additionalProperties)
  )
    throw new TypeError("additionalProperties must be false or a schema object");
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((branch) => conforms(branch, value))) return false;
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))
  )
    return false;
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) return false;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (
      !types.some((type) => {
        switch (type) {
          case "object":
            return isObject(value);
          case "array":
            return Array.isArray(value);
          case "null":
            return value === null;
          case "integer":
            return typeof value === "number" && Number.isInteger(value);
          case "number":
            return typeof value === "number";
          case "string":
            return typeof value === "string";
          case "boolean":
            return typeof value === "boolean";
          default:
            throw new TypeError(`Unsupported compact schema type: ${type}`);
        }
      })
    )
      return false;
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    if (
      Array.isArray(schema.required) &&
      !schema.required.every((key) => typeof key === "string" && Object.hasOwn(value, key))
    )
      return false;
    for (const [key, field] of Object.entries(value)) {
      const child = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (child === undefined) {
        if (schema.additionalProperties === false) return false;
        if (isObject(schema.additionalProperties) && !conforms(schema.additionalProperties, field))
          return false;
      } else if (!conforms(child, field)) return false;
    }
  }
  if (
    Array.isArray(value) &&
    schema.items !== undefined &&
    !value.every((item) => conforms(schema.items ?? {}, item))
  )
    return false;
  return true;
};
