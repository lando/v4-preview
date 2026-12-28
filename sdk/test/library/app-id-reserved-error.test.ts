import { describe, expect, test } from "bun:test";
import { AppIdReservedError } from "@lando/sdk/errors";
import { Schema } from "effect";

describe("AppIdReservedError schema", () => {
  test("round-trips the reserved id and a usable name through the encoded form", () => {
    const error = new AppIdReservedError({ reserved: "global", suggested: "app-global" });
    const encoded = Schema.encodeSync(AppIdReservedError)(error);

    expect(encoded).toMatchObject({
      _tag: "AppIdReservedError",
      reserved: "global",
      suggested: "app-global",
      remediation: expect.stringContaining("name: app-global"),
    });
    expect(Schema.decodeUnknownSync(AppIdReservedError)(encoded)).toMatchObject(encoded);
  });
});
