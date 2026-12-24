import { describe, expect, test } from "bun:test";
import { GlobalConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

describe("GlobalConfig.eventDelivery", () => {
  test("accepts a positive integer delivery queue capacity", () => {
    const decoded = Schema.decodeUnknownSync(GlobalConfig)({
      eventDelivery: { queueCapacity: 32 },
    });

    expect(decoded.eventDelivery?.queueCapacity).toBe(32);
  });

  test("accepts the maximum delivery queue capacity", () => {
    const decoded = Schema.decodeUnknownSync(GlobalConfig)({
      eventDelivery: { queueCapacity: 65_536 },
    });

    expect(decoded.eventDelivery?.queueCapacity).toBe(65_536);
  });

  test("rejects zero and fractional delivery queue capacities", () => {
    const zero = Schema.decodeUnknownResult(GlobalConfig)({
      eventDelivery: { queueCapacity: 0 },
    });
    const fractional = Schema.decodeUnknownResult(GlobalConfig)({
      eventDelivery: { queueCapacity: 1.5 },
    });

    expect(Result.isFailure(zero)).toBe(true);
    expect(Result.isFailure(fractional)).toBe(true);
  });

  test("rejects a delivery queue capacity above the maximum", () => {
    const aboveMaximum = Schema.decodeUnknownResult(GlobalConfig)({
      eventDelivery: { queueCapacity: 65_537 },
    });

    expect(Result.isFailure(aboveMaximum)).toBe(true);
  });
});
