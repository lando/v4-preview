import { expect, test } from "bun:test";
import { GlobalConfig, GlobalConfigView, getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

test("public view keeps maps and drops unknown state when encoding loaded config", () => {
  // Given
  const maps = { serviceDefaults: { environment: { TEAM: "platform" }, labels: { team: "platform" } } };
  const loaded = { ...Schema.decodeUnknownSync(GlobalConfig)(maps), privateState: { token: "opaque" } };
  // When
  const encoded = Schema.encodeSync(GlobalConfigView)(loaded);
  // Then
  expect(encoded).toMatchObject(maps);
  expect(encoded).not.toHaveProperty("privateState");
  expect(Schema.decodeUnknownSync(GlobalConfigView)(encoded)).toEqual(encoded);
});

test("public view rejects an invalid map when encoding", () => {
  // Given
  const loaded = Schema.decodeUnknownSync(GlobalConfig)({});
  // When
  const encoded = Schema.encodeUnknownResult(GlobalConfigView)({
    ...loaded,
    serviceDefaults: { environment: { TEAM: 42 } },
  });
  // Then
  expect(Result.isFailure(encoded)).toBe(true);
});

test("public view keeps hostEvents when encoding loaded config", () => {
  const hostEvents = { "pre-start": [{ cmd: "echo host", service: ":host" }] };
  const loaded = Schema.decodeUnknownSync(GlobalConfig)({ hostEvents });
  const encoded = Schema.encodeSync(GlobalConfigView)(loaded);
  expect(encoded.hostEvents).toEqual(hostEvents);
});

test("public view exposes the configured file-sync engine policy", () => {
  const loaded = Schema.decodeUnknownSync(GlobalConfig)({ defaultFileSyncEngine: "passthrough" });
  expect(Schema.encodeSync(GlobalConfigView)(loaded).defaultFileSyncEngine).toBe("passthrough");
});

test("public view generates a valid JSON Schema document", () => {
  expect(getJsonSchemaWithDeprecations(GlobalConfigView).$schema).toBe(
    "https://json-schema.org/draft/2020-12/schema",
  );
});
