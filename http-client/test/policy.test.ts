import { describe, expect, test } from "bun:test";
import type { HttpRequestTimeoutShape } from "@lando/sdk/services";
import { type RequestPolicyShape, resolveRequestTimeouts } from "../src/policy.ts";

describe("resolveRequestTimeouts", () => {
  test.each([
    [
      "defaults when neither source sets a deadline",
      {},
      {},
      { headersTimeoutMs: 30_000, bodyIdleTimeoutMs: 60_000 },
    ],
    [
      "policy values",
      { headersTimeoutMs: 1_000, bodyIdleTimeoutMs: 2_000 },
      {},
      { headersTimeoutMs: 1_000, bodyIdleTimeoutMs: 2_000 },
    ],
    [
      "plugin-facing values",
      {},
      { headersTimeoutMs: 3_000, bodyIdleTimeoutMs: 4_000 },
      { headersTimeoutMs: 3_000, bodyIdleTimeoutMs: 4_000 },
    ],
    [
      "policy beats plugin-facing per field, unset fields fall through",
      { headersTimeoutMs: 1_000 },
      { headersTimeoutMs: 3_000, bodyIdleTimeoutMs: 4_000 },
      { headersTimeoutMs: 1_000, bodyIdleTimeoutMs: 4_000 },
    ],
    [
      "policy body beats plugin-facing body, headers falls through",
      { bodyIdleTimeoutMs: 2_000 },
      { headersTimeoutMs: 3_000, bodyIdleTimeoutMs: 4_000 },
      { headersTimeoutMs: 3_000, bodyIdleTimeoutMs: 2_000 },
    ],
    [
      "false in policy is unbounded and beats a plugin-facing number",
      { headersTimeoutMs: false, bodyIdleTimeoutMs: false },
      { headersTimeoutMs: 3_000, bodyIdleTimeoutMs: 4_000 },
      { headersTimeoutMs: undefined, bodyIdleTimeoutMs: undefined },
    ],
    [
      "false plugin-facing is unbounded",
      {},
      { headersTimeoutMs: false, bodyIdleTimeoutMs: false },
      { headersTimeoutMs: undefined, bodyIdleTimeoutMs: undefined },
    ],
    [
      "a policy number beats plugin-facing false",
      { headersTimeoutMs: 1_000, bodyIdleTimeoutMs: 2_000 },
      { headersTimeoutMs: false, bodyIdleTimeoutMs: false },
      { headersTimeoutMs: 1_000, bodyIdleTimeoutMs: 2_000 },
    ],
  ] as ReadonlyArray<
    readonly [string, RequestPolicyShape, HttpRequestTimeoutShape, ReturnType<typeof resolveRequestTimeouts>]
  >)("%s", (_name, policy, requested, expected) => {
    expect(resolveRequestTimeouts(policy, requested)).toEqual(expected);
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "invalid policy value %p falls back to the default, never unbounded",
    (invalid) => {
      expect(resolveRequestTimeouts({ headersTimeoutMs: invalid, bodyIdleTimeoutMs: invalid }, {})).toEqual({
        headersTimeoutMs: 30_000,
        bodyIdleTimeoutMs: 60_000,
      });
    },
  );

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "invalid plugin-facing value %p falls back to the default, never unbounded",
    (invalid) => {
      expect(resolveRequestTimeouts({}, { headersTimeoutMs: invalid, bodyIdleTimeoutMs: invalid })).toEqual({
        headersTimeoutMs: 30_000,
        bodyIdleTimeoutMs: 60_000,
      });
    },
  );

  test("an invalid policy value falls back to the default, not the plugin-facing value", () => {
    expect(
      resolveRequestTimeouts({ headersTimeoutMs: 0 }, { headersTimeoutMs: 3_000, bodyIdleTimeoutMs: 4_000 }),
    ).toEqual({ headersTimeoutMs: 30_000, bodyIdleTimeoutMs: 4_000 });
  });
});
