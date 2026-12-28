import { describe, expect, test } from "bun:test";
import * as SDK from "@lando/sdk/schema";
import { Result, Schema } from "effect";

describe("ServiceFileConfig", () => {
  test("preserves configFiles.server when decoding ServiceConfigInput", () => {
    // Given a mysql service with an app-relative configFiles.server path,
    // when decoded through ServiceConfigInput,
    // then configFiles.server is preserved.
    const decoded = Schema.decodeUnknownSync(SDK.ServiceConfigInput)({
      type: "mysql",
      configFiles: { server: "./config/my.cnf" },
    });
    expect(decoded).toHaveProperty("configFiles.server", "./config/my.cnf");
  });

  test("preserves configFiles.dir when decoding ServiceConfigInput", () => {
    // Given a solr service with an app-relative configFiles.dir path,
    // when decoded through ServiceConfigInput,
    // then configFiles.dir is preserved.
    const decoded = Schema.decodeUnknownSync(SDK.ServiceConfigInput)({
      type: "solr",
      configFiles: { dir: "./solr/conf" },
    });
    expect(decoded).toHaveProperty("configFiles.dir", "./solr/conf");
  });

  test("rejects empty configFiles.server", () => {
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SDK.ServiceConfigInput)({
          type: "mysql",
          configFiles: { server: "" },
        }),
      ),
    ).toBe(true);
  });

  test("rejects empty configFiles.dir", () => {
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SDK.ServiceConfigInput)({
          type: "solr",
          configFiles: { dir: "" },
        }),
      ),
    ).toBe(true);
  });

  test("rejects non-string configFiles.server", () => {
    // Given configFiles.server as a number,
    // when decoded,
    // then report a schema failure.
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SDK.ServiceConfigInput)({
          type: "mysql",
          configFiles: { server: 1 },
        }),
      ),
    ).toBe(true);
  });
});
