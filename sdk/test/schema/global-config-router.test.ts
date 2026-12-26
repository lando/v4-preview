import { describe, expect, test } from "bun:test";
import { GlobalConfig, ProxyConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decodeDefault = Schema.decodeUnknownSync(GlobalConfig);
const decodeStrict = Schema.decodeUnknownSync(GlobalConfig, { onExcessProperty: "error" });

describe("GlobalConfig.router.defaultDomain", () => {
  test.each([
    "x.test:80/a",
    "https://lndo.site",
    "*.lndo.site",
    "lndo.site/path",
    "a".repeat(64),
    "lndo.123",
    "1.2.3.4",
  ])("rejects invalid defaultDomain %j", (defaultDomain) => {
    // Given / When
    const global = Schema.decodeUnknownResult(GlobalConfig)({ router: { defaultDomain } });
    const proxy = Schema.decodeUnknownResult(ProxyConfig)({ defaultDomain });
    // Then
    expect(Result.isFailure(global)).toBe(true);
    expect(Result.isFailure(proxy)).toBe(true);
  });
  test.each(["Dev.Example.Test", "lndo.test"])("decodes defaultDomain %s", (defaultDomain) => {
    // Given / When
    const decoded = decodeDefault({ router: { defaultDomain } });
    const proxy = Schema.decodeUnknownSync(ProxyConfig)({ defaultDomain });

    // Then
    expect(decoded.router?.defaultDomain).toBe(defaultDomain);
    expect(proxy.defaultDomain).toBe(defaultDomain);
  });
  test("decodes an explicit defaultDomain", () => {
    // Given / When
    const decoded = decodeDefault({ router: { defaultDomain: "example.test" } });

    // Then
    expect(decoded.router?.defaultDomain).toBe("example.test");
  });

  test("defaults defaultDomain when router is present without the key", () => {
    // Given / When
    const decoded = decodeDefault({ router: {} });

    // Then
    expect(decoded.router?.defaultDomain).toBe("lndo.site");
  });

  test("leaves router undefined when the key is omitted", () => {
    // Given / When
    const decoded = decodeDefault({});

    // Then
    expect(decoded.router).toBeUndefined();
  });

  test("decode(decode(x)) round-trips under default and onExcessProperty error", () => {
    const inputs = [{}, { router: {} }, { router: { defaultDomain: "example.test" } }] as const;

    for (const input of inputs) {
      for (const decode of [decodeDefault, decodeStrict]) {
        // Given
        const once = decode(input);
        // When — second pass must accept the first decode's canonical output
        const twice = decode(once);
        // Then
        expect(twice.router?.defaultDomain).toBe(once.router?.defaultDomain);
        expect(twice.router).toEqual(once.router);
      }
    }
  });
});
