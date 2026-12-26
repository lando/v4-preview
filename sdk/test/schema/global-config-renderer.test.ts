import { describe, expect, test } from "bun:test";
import { Schema } from "effect";

import { GlobalConfig } from "../../src/schema/config.ts";

describe("GlobalConfig.defaultRenderer", () => {
  test("decodes an optional defaultRenderer field", () => {
    const decoded = Schema.decodeUnknownSync(GlobalConfig)({ defaultRenderer: "json" });
    expect(decoded.defaultRenderer).toBe("json");
  });

  test("defaultRenderer is optional (undefined when absent)", () => {
    const decoded = Schema.decodeUnknownSync(GlobalConfig)({});
    expect(decoded.defaultRenderer).toBeUndefined();
  });
});
