import { describe, expect, test } from "bun:test";
import { BuildSecretPlan, SecretFilePlan } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const accepts = (input: unknown) =>
  Result.isSuccess(Schema.decodeUnknownResult(SecretFilePlan)(input, { onExcessProperty: "error" }));
const file = (source: unknown, overrides = {}) => ({
  name: "api_key",
  target: "/run/secrets/api_key",
  uid: 0,
  gid: 0,
  mode: 0o444,
  source,
  ...overrides,
});
const reference = { _tag: "SecretRef", reference: "API_KEY" };

describe("SecretFilePlan", () => {
  test.each([
    ["a secret store reference", { kind: "value", value: reference }],
    [
      "text around a reference",
      {
        kind: "value",
        value: { _tag: "BoundText", parts: ["token=", { reference: "API_KEY", encoding: "raw" }] },
      },
    ],
    ["a host file", { kind: "file", path: "/app/key.txt", relativeTo: "app" }],
    ["a host variable", { kind: "environment", variable: "API_KEY" }],
  ])("accepts %s", (_label, source) => {
    expect(accepts(file(source))).toBe(true);
  });

  test.each([
    ["the secret itself", { kind: "value", value: "hunter2" }],
    ["text with no reference", { kind: "value", value: { _tag: "BoundText", parts: ["hunter2"] } }],
    ["bytes beside a source", { kind: "environment", variable: "API_KEY", content: "hunter2" }],
  ])("cannot hold %s", (_label, source) => {
    expect(accepts(file(source))).toBe(false);
  });

  test.each([
    ["a name that would break a build mount option", { name: "api,key" }],
    ["a negative owner", { uid: -1 }],
    ["a mode with special bits", { mode: 0o4444 }],
  ])("refuses %s", (_label, overrides) => {
    expect(accepts(file({ kind: "environment", variable: "API_KEY" }, overrides))).toBe(false);
  });
});

test("a build secret plan names its source and cannot hold the value", () => {
  const build = (source: unknown, id = "npm") =>
    Result.isSuccess(
      Schema.decodeUnknownResult(BuildSecretPlan)(
        { name: "api_key", id, uid: 0, gid: 0, mode: 0o444, source },
        { onExcessProperty: "error" },
      ),
    );
  expect(build({ kind: "value", value: reference })).toBe(true);
  expect(build({ kind: "value", value: "hunter2" })).toBe(false);
  expect(build({ kind: "environment", variable: "API_KEY" }, "npm,uid=0")).toBe(false);
});
