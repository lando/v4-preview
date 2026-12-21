import { describe, expect, test } from "bun:test";
import {
  HEAVIEST_PEAK_BYTES,
  HEAVY_ENV,
  HeavyConfigError,
  budget,
  engagement,
  ignoredOverrides,
  parseBudget,
  reserveBytes,
} from "../../../scripts/heavy-command-plan.ts";

const GIB = 1024 ** 3;

describe("engagement", () => {
  test.each([
    ["CI is set", "linux", { CI: "true" }, "/usr/bin/flock", { kind: "pass-through", reason: "ci" }],
    ["off Linux", "darwin", {}, "/usr/bin/flock", { kind: "pass-through", reason: "platform" }],
    [
      "inside a held slot",
      "linux",
      { [HEAVY_ENV.held]: "0" },
      "/usr/bin/flock",
      { kind: "pass-through", reason: "nested" },
    ],
    ["without flock(1)", "linux", {}, null, { kind: "pass-through", reason: "no-flock" }],
    [
      "CI=false on Linux with flock",
      "linux",
      { CI: "false" },
      "/usr/bin/flock",
      { kind: "limited", flock: "/usr/bin/flock" },
    ],
  ] as const)("%s", (_name, platform, env, flock, expected) => {
    expect(engagement({ platform, env, flock })).toEqual(expected);
  });
});

describe("budget", () => {
  test("a 32 GiB host gets one slot capped at everything beside the 8 GiB reserve", () => {
    expect(budget(32 * GIB, {})).toEqual({ slots: 1, memoryMax: 24 * GIB, swapMax: GIB });
  });

  test("a 64 GiB host fits three of the heaviest command beside its 16 GiB reserve", () => {
    expect(budget(64 * GIB, {})).toEqual({ slots: 3, memoryMax: 16 * GIB, swapMax: GIB });
  });

  test.each([16, 32, 64, 128, 256])(
    "%d GiB: default slots never overcommit the memory beside the reserve",
    (gib) => {
      const memTotal = gib * GIB;
      const { slots, memoryMax } = budget(memTotal, {});
      expect(slots * memoryMax).toBeLessThanOrEqual(memTotal - reserveBytes(memTotal));
      if (slots > 1) expect(memoryMax).toBeGreaterThanOrEqual(HEAVIEST_PEAK_BYTES);
    },
  );

  test("overriding the slot count splits the same memory between them", () => {
    expect(budget(32 * GIB, { [HEAVY_ENV.slots]: "2" })).toEqual({
      slots: 2,
      memoryMax: 12 * GIB,
      swapMax: GIB,
    });
  });

  test("explicit caps win over the derived ones", () => {
    const env = { [HEAVY_ENV.memoryMax]: "20G", [HEAVY_ENV.swapMax]: "0" };
    expect(budget(32 * GIB, env)).toEqual({ slots: 1, memoryMax: 20 * GIB, swapMax: 0 });
  });

  test.each([
    [HEAVY_ENV.slots, "0"],
    [HEAVY_ENV.slots, "two"],
    [HEAVY_ENV.memoryMax, "lots"],
    [HEAVY_ENV.memoryMax, "1M"],
    [HEAVY_ENV.swapMax, "-1G"],
  ])("%s=%s is refused, naming the variable", (name, value) => {
    const refuse = () => budget(32 * GIB, { [name]: value });
    expect(refuse).toThrow(HeavyConfigError);
    expect(refuse).toThrow(`${name}=${value}`);
  });
});

describe("the running pool's budget", () => {
  const running = { slots: 1, memoryMax: 24 * GIB, swapMax: GIB };

  test.each([
    ["no overrides", {}, []],
    ["overrides equal to the running pool", { [HEAVY_ENV.slots]: "1", [HEAVY_ENV.memoryMax]: "24G" }, []],
    ["a different slot count", { [HEAVY_ENV.slots]: "4" }, [HEAVY_ENV.slots]],
    [
      "different caps",
      { [HEAVY_ENV.memoryMax]: "30G", [HEAVY_ENV.swapMax]: "0" },
      [HEAVY_ENV.memoryMax, HEAVY_ENV.swapMax],
    ],
  ] as const)("with %s, the ignored overrides are %p", (_name, env, ignored) => {
    expect(ignoredOverrides(env, running)).toEqual(ignored);
  });

  test("a recorded budget round-trips through JSON", () => {
    expect(parseBudget(JSON.parse(JSON.stringify(running)))).toEqual(running);
  });

  test.each([
    ["not an object", "pool"],
    ["zero slots", { slots: 0, memoryMax: GIB, swapMax: 0 }],
    ["a fractional cap", { slots: 1, memoryMax: 1.5, swapMax: 0 }],
    ["negative swap", { slots: 1, memoryMax: GIB, swapMax: -1 }],
    ["a missing field", { slots: 1, memoryMax: GIB }],
  ])("a record with %s reads as no record", (_name, value) => {
    expect(parseBudget(value)).toBeUndefined();
  });
});
