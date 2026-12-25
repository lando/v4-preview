import { describe, expect, test } from "bun:test";
import { ComposeServiceFieldCapabilities, ComposeServiceFieldKey } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

describe("ComposeServiceFieldKey", () => {
  test("publishes the complete service-level Compose field set", () => {
    expect(ComposeServiceFieldKey.literals).toEqual(["configs", "profiles", "labels"]);
  });
});

describe("ComposeServiceFieldCapabilities", () => {
  test("decodes supported service-level Compose fields", () => {
    const decoded = Schema.decodeUnknownSync(ComposeServiceFieldCapabilities)({
      supported: ["configs", "profiles", "labels"],
    });

    expect(decoded).toEqual({ supported: ["configs", "profiles", "labels"] });
  });

  test("rejects fields outside the published literal union", () => {
    const result = Schema.decodeUnknownResult(ComposeServiceFieldCapabilities)({
      supported: ["volumes"],
    });

    expect(Result.isFailure(result)).toBe(true);
  });
});
