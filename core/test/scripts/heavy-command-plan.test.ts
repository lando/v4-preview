import { describe, expect, test } from "bun:test";
import {
  HEAVY_ENV,
  HeavyConfigError,
  engagement,
  reservation,
  sharedBytes,
} from "../../../scripts/heavy-command-plan.ts";

const GIB = 1024 ** 3;
const tscBuild = { label: "typecheck-tsc", command: ["tsc", "-b", "--builders", "1"] };
const bunCheck = ["bun", "check", "--no-script", "-b", "-i"];
const allTools = (name: string) => `/usr/bin/${name}`;

describe("engagement", () => {
  test.each([
    ["CI is set", "linux", { CI: "true" }, { kind: "pass-through", reason: "ci" }],
    ["off Linux", "darwin", {}, { kind: "pass-through", reason: "platform" }],
    [
      "inside another heavy command",
      "linux",
      { [HEAVY_ENV.held]: "x" },
      { kind: "pass-through", reason: "nested" },
    ],
    [
      "CI=false on Linux",
      "linux",
      { CI: "false" },
      {
        kind: "limited",
        flock: "/usr/bin/flock",
        systemdRun: "/usr/bin/systemd-run",
        systemctl: "/usr/bin/systemctl",
      },
    ],
  ] as const)("%s", (_name, platform, env, expected) => {
    expect(engagement({ platform, env, which: allTools })).toEqual(expected);
  });

  test.each(["flock", "systemd-run", "systemctl"] as const)(
    "without %s it runs uncapped, naming it",
    (missing) => {
      const which = (name: string) => (name === missing ? null : allTools(name));
      expect(engagement({ platform: "linux", env: {}, which })).toEqual({ kind: "uncapped", missing });
    },
  );
});

describe("the shared budget", () => {
  test.each([
    ["16", 16, 12],
    ["32", 32, 24],
    ["64", 64, 48],
  ])("a %s GiB host shares all but max(4 GiB, a quarter)", (_name, total, shared) => {
    expect(sharedBytes(total * GIB)).toBe(shared * GIB);
  });
});

describe("reservation", () => {
  test.each([
    ["typecheck", bunCheck, 3],
    ["typecheck-tsc", ["tsc", "-b", "--builders", "1"], 6],
    ["typecheck-tsc", ["tsc", "-b", "--builders", "1", "--verbose"], 6],
    ["gate-pr", ["bun", "run", "gate:pr:steps"], 6],
    ["test-unit-shard", ["bun", "run", "scripts/test-shards.ts", "--run", "3/4"], 6],
    ["unused-exports", ["knip-bun"], 1],
  ])(
    "on a 32 GiB host %s %p reserves its measured peak and is capped 40%% above it",
    (label, command, reserve) => {
      expect(reservation({ label, command }, 32 * GIB, {})).toEqual({
        reserve: reserve * GIB,
        memoryMax: Math.ceil(reserve * GIB * 1.4),
        swapMax: GIB,
      });
    },
  );

  test.each([
    ["typecheck", ["bun", "check", "-b", "-i"]],
    ["typecheck", [...bunCheck, "--aot"]],
    ["typecheck", ["tsc", "-b", "--builders", "1"]],
    ["typecheck-tsc", bunCheck],
    ["typecheck-tsc", ["sh", "-c", "tsc -b"]],
    ["typecheck-tsc", ["tsc", "--noEmit"]],
    ["typecheck-tsc", ["tsc", "-b", "--builders", "1", "--checkers", "8"]],
    ["typecheck-tsc", ["tsc", "-b"]],
    ["typecheck-tsc", ["tsc", "-b", "--builders", "4"]],
    ["typecheck-tsc", ["tsc", "-b", "--builders", "1", "--builders", "4"]],
    ["test-unit", ["bun", "run", "scripts/test-shards.ts", "--local"]],
    ["test-affected", ["bun", "scripts/test-affected.ts", "--run"]],
    ["something-new", ["true"]],
    ["test-unit-shard", ["bun", "run", "scripts/test-shards.ts", "--run", "1/1"]],
    ["test-unit-shard", ["bun", "run", "scripts/test-shards.ts", "--run", "2/8"]],
  ])("%s %p has not been measured, so it reserves and is capped at the whole budget", (label, command) => {
    expect(reservation({ label, command }, 32 * GIB, {})).toEqual({
      reserve: 24 * GIB,
      memoryMax: 24 * GIB,
      swapMax: GIB,
    });
  });

  test("a host too small for a measured peak reserves and caps the whole budget", () => {
    expect(reservation(tscBuild, 8 * GIB, {})).toEqual({
      reserve: 4 * GIB,
      memoryMax: 4 * GIB,
      swapMax: GIB,
    });
  });

  test.each([
    ["raises cap and reservation", "20G", { reserve: 20 * GIB, memoryMax: 20 * GIB }],
    ["cannot reserve past the budget", "40G", { reserve: 24 * GIB, memoryMax: 40 * GIB }],
    ["lowers only the cap", "4G", { reserve: 6 * GIB, memoryMax: 4 * GIB }],
  ])("a MemoryMax override %s", (_name, value, expected) => {
    expect(reservation(tscBuild, 32 * GIB, { [HEAVY_ENV.memoryMax]: value })).toEqual({
      ...expected,
      swapMax: GIB,
    });
  });

  test("a swap override sets MemorySwapMax only", () => {
    expect(reservation(tscBuild, 32 * GIB, { [HEAVY_ENV.swapMax]: "0" })).toEqual({
      reserve: 6 * GIB,
      memoryMax: Math.ceil(6 * GIB * 1.4),
      swapMax: 0,
    });
  });

  test.each([
    [HEAVY_ENV.memoryMax, "lots"],
    [HEAVY_ENV.memoryMax, "1M"],
    [HEAVY_ENV.swapMax, "-1G"],
  ])("%s=%s is refused, naming the variable", (name, value) => {
    const refuse = () => reservation(tscBuild, 32 * GIB, { [name]: value });
    expect(refuse).toThrow(HeavyConfigError);
    expect(refuse).toThrow(`${name}=${value}`);
  });
});
