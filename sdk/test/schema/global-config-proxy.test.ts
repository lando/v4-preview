import { describe, expect, test } from "bun:test";
import { GlobalConfig, ProxyConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decodeDefault = Schema.decodeUnknownSync(GlobalConfig);
const decodeStrict = Schema.decodeUnknownSync(GlobalConfig, { onExcessProperty: "error" });

describe("GlobalConfig.proxy.defaultDomain", () => {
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
    const global = Schema.decodeUnknownResult(GlobalConfig)({ proxy: { defaultDomain } });
    const proxy = Schema.decodeUnknownResult(ProxyConfig)({ defaultDomain });
    // Then
    expect(Result.isFailure(global)).toBe(true);
    expect(Result.isFailure(proxy)).toBe(true);
  });
  test.each(["Dev.Example.Test", "lndo.test"])("decodes defaultDomain %s", (defaultDomain) => {
    // Given / When
    const decoded = decodeDefault({ proxy: { defaultDomain } });
    const proxy = Schema.decodeUnknownSync(ProxyConfig)({ defaultDomain });

    // Then
    expect(decoded.proxy?.defaultDomain).toBe(defaultDomain);
    expect(proxy.defaultDomain).toBe(defaultDomain);
  });
  test("decodes an explicit defaultDomain", () => {
    // Given / When
    const decoded = decodeDefault({ proxy: { defaultDomain: "example.test" } });

    // Then
    expect(decoded.proxy?.defaultDomain).toBe("example.test");
  });

  test("defaults defaultDomain when proxy is present without the key", () => {
    // Given / When
    const decoded = decodeDefault({ proxy: {} });

    // Then
    expect(decoded.proxy?.defaultDomain).toBe("lndo.site");
  });

  test("leaves proxy undefined when the key is omitted", () => {
    // Given / When
    const decoded = decodeDefault({});

    // Then
    expect(decoded.proxy).toBeUndefined();
  });

  test("decode(decode(x)) round-trips under default and onExcessProperty error", () => {
    const inputs = [{}, { proxy: {} }, { proxy: { defaultDomain: "example.test" } }] as const;

    for (const input of inputs) {
      for (const decode of [decodeDefault, decodeStrict]) {
        // Given
        const once = decode(input);
        // When — second pass must accept the first decode's canonical output
        const twice = decode(once);
        // Then
        expect(twice.proxy?.defaultDomain).toBe(once.proxy?.defaultDomain);
        expect(twice.proxy).toEqual(once.proxy);
      }
    }
  });
});
