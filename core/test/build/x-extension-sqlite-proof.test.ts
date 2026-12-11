import { test } from "bun:test";

import { isJsonObject } from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { assertProofEquals } from "./x-extension-proof-assertion.ts";
import {
  AUTHORING_SQLITE,
  BARE_SQLITE,
  DIRECTIVE_SQLITE,
  evolveHistoricalSqliteTarget,
} from "./x-extension-sqlite-proof.ts";
import { TYPED_EXPRESSION_PATTERN } from "./x-extension-wire-proof.ts";

const serviceProperties = {
  database: { type: "string" },
  image: { type: "string" },
  type: { type: "string" },
  user: { type: "string" },
};

const sqliteProperty = (schema: ReturnType<typeof evolveHistoricalSqliteTarget>) =>
  isJsonObject(schema.properties) ? schema.properties.sqlite : undefined;

test("inserts the bare sqlite object onto a closed service config", () => {
  const historical = {
    type: "object",
    additionalProperties: false,
    properties: serviceProperties,
  };
  const evolved = evolveHistoricalSqliteTarget(historical);
  assertProofEquals(sqliteProperty(evolved), BARE_SQLITE);
  assertProofEquals(evolveHistoricalSqliteTarget(evolved), evolved);
});

test("inserts the authoring sqlite union when a sibling object field is already a union", () => {
  const historical = {
    type: "object",
    additionalProperties: false,
    properties: {
      ...serviceProperties,
      creds: {
        anyOf: [
          { type: "object", additionalProperties: false, properties: {} },
          { type: "string", pattern: TYPED_EXPRESSION_PATTERN },
        ],
      },
    },
  };
  const evolved = evolveHistoricalSqliteTarget(historical);
  assertProofEquals(sqliteProperty(evolved), AUTHORING_SQLITE);
});

test("inserts the directive sqlite envelope when a sibling field already carries override", () => {
  const historical = {
    type: "object",
    additionalProperties: false,
    properties: {
      ...serviceProperties,
      image: {
        anyOf: [
          {
            additionalProperties: false,
            properties: {
              _tag: { enum: ["LandofileOverride"], type: "string" },
              value: { type: "string" },
            },
            required: ["_tag", "value"],
            type: "object",
          },
          { type: "string" },
        ],
      },
    },
  };
  const evolved = evolveHistoricalSqliteTarget(historical);
  assertProofEquals(sqliteProperty(evolved), DIRECTIVE_SQLITE);
});

test("does not insert sqlite onto an unrelated closed object", () => {
  const historical = normalizeJsonSchema({
    type: "object",
    additionalProperties: false,
    properties: { path: { type: "string" }, type: { type: "string" } },
  });
  assertProofEquals(evolveHistoricalSqliteTarget(historical), historical);
});
