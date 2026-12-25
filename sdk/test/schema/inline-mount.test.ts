import { describe, expect, test } from "bun:test";
import { InlineMountPlan, MountPlan, ServiceConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const inline = (overrides: Record<string, unknown> = {}) => ({
  type: "inline",
  target: "/usr/local/etc/php/conf.d/zzz-landofile.ini",
  content: "memory_limit = 1G\n",
  mode: 0o444,
  readOnly: true,
  origin: "service",
  ...overrides,
});

const decodes = (value: unknown): boolean => Result.isSuccess(Schema.decodeUnknownResult(MountPlan)(value));

describe("inline mount plans", () => {
  test("decode as a planned mount with their content and mode", () => {
    // When
    const decoded: unknown = Schema.decodeUnknownSync(MountPlan)(inline());
    // Then
    expect(decoded).toEqual({
      type: "inline",
      target: "/usr/local/etc/php/conf.d/zzz-landofile.ini",
      content: "memory_limit = 1G\n",
      mode: 0o444,
      readOnly: true,
      origin: "service",
    });
  });

  test.each([0o400, 0o440, 0o444, 0o500, 0o555])("accept read-only mode %o", (mode) => {
    expect(decodes(inline({ mode }))).toBe(true);
  });

  test.each([
    ["owner write", 0o644],
    ["group write", 0o464],
    ["other write", 0o446],
    ["setuid", 0o4444],
    ["no owner read", 0o044],
    ["fractional", 292.5],
  ])("reject a mode with %s", (_label, mode) => {
    expect(decodes(inline({ mode }))).toBe(false);
  });

  test("reject a writable mount", () => {
    expect(decodes(inline({ readOnly: false }))).toBe(false);
  });

  test("measure the 64 KiB content limit in UTF-8 bytes, not characters", () => {
    // Given: "é" is two UTF-8 bytes, so 32768 of them are exactly 64 KiB.
    const atLimit = "é".repeat(32 * 1024);
    // Then
    expect(decodes(inline({ content: atLimit }))).toBe(true);
    expect(decodes(inline({ content: `${atLimit}x` }))).toBe(false);
  });

  test("reject content that is not well-formed UTF-8 text", () => {
    expect(decodes(inline({ content: "a\uD800b" }))).toBe(false);
  });

  test("do not echo oversize content in the decode failure", () => {
    // Given
    const content = `SECRET-${"x".repeat(64 * 1024)}`;
    // When
    const result = Schema.decodeUnknownResult(InlineMountPlan)(inline({ content }));
    // Then
    if (Result.isSuccess(result)) throw new Error("oversize content must not decode");
    expect(String(result.failure)).not.toContain("SECRET-");
  });

  test("are not accepted as an authored Landofile mount", () => {
    // Given
    const service = { type: "php:8.3", mounts: [{ type: "inline", target: "/etc/x.ini" }] };
    // Then
    expect(Result.isSuccess(Schema.decodeUnknownResult(ServiceConfig)(service))).toBe(false);
  });
});
