import { describe, expect, test } from "bun:test";
import { formatPlainUiDocument } from "@lando/sdk/ui";

import {
  buildProfileListDocument,
  buildProfileShowDocument,
  formatMicroseconds,
} from "../src/profile/render.ts";
import type { ProfileCall, ProfileFunction, ProfileRun } from "../src/profile/schemas.ts";

const now = Date.parse("2026-12-24T12:00:30Z");
const run: ProfileRun = {
  id: "6b2d63c344092f1f7433b45c",
  method: "GET",
  url: "/shop",
  wallMicroseconds: 121_000,
  cpuMicroseconds: 2110,
  peakMemoryBytes: 167_496,
  startedAt: "2026-12-24T12:00:00.000Z",
};
const entry: ProfileFunction = {
  name: "shop_page",
  calls: 1,
  selfWallMicroseconds: 900,
  wallMicroseconds: 120_900,
  selfCpuMicroseconds: 8,
  cpuMicroseconds: 2000,
  selfMemoryBytes: -200,
  memoryBytes: 400,
};

const list = (runs: ReadonlyArray<ProfileRun>) =>
  formatPlainUiDocument(buildProfileListDocument({ service: "profiler", total: runs.length, runs }, now));
const show = (functions: ReadonlyArray<ProfileFunction>, shown: ProfileRun = run) =>
  formatPlainUiDocument(
    buildProfileShowDocument(
      { service: "profiler", run: shown, sort: "self", totalCalls: 1, totalFunctions: 1, functions },
      now,
    ),
  );
const showOne = (callers: ReadonlyArray<ProfileCall>, callees: ReadonlyArray<ProfileCall>) =>
  formatPlainUiDocument(
    buildProfileShowDocument(
      {
        service: "profiler",
        run,
        sort: "wall",
        totalCalls: 9,
        totalFunctions: 5,
        functions: [entry],
        callers,
        totalCallers: callers.length,
        callees,
        totalCallees: callees.length,
      },
      now,
    ),
  );
const lineWith = (text: string, part: string) => text.split("\n").find((line) => line.includes(part)) ?? "";

test.each([
  [0, "0 µs"],
  [999, "999 µs"],
  [1000, "1.00 ms"],
  [9996, "10.0 ms"],
  [99_950, "100 ms"],
  [999_499, "999 ms"],
  [999_500, "1.00 s"],
  [-1500, "-1.50 ms"],
])("writes %d µs as %s", (microseconds, text) => {
  expect(formatMicroseconds(microseconds)).toBe(text);
});

describe("untrusted names", () => {
  // An escape sequence, a line break, a right-to-left override, and an Arabic letter mark.
  const hostile = "a\u001b[2Jb\nc\u202ed\u061ce";
  const escaped = "a\\u{1b}[2Jb\\u{a}c\\u{202e}d\\u{61c}e";

  test.each([
    ["a request path", () => list([{ ...run, url: hostile }])],
    ["a request path in one run", () => show([entry], { ...run, url: hostile })],
    ["a function", () => show([{ ...entry, name: hostile }])],
    ["a caller", () => showOne([{ ...entry, name: hostile }], [])],
    ["a called function", () => showOne([], [{ ...entry, name: hostile }])],
  ])("cannot control the terminal or split a line through %s", (_name, render) => {
    const text = render();
    expect(text).toContain(escaped);
    for (const character of ["\u001b", "\u202e", "\u061c"]) expect(text).not.toContain(character);
  });
});

test("leaves room for names in 80 columns, however large the numbers are", () => {
  // Over an hour, 20 GiB and a billion calls.
  const text = show([
    {
      ...entry,
      selfWallMicroseconds: 4_000_000_000,
      wallMicroseconds: 4_000_000_000,
      selfCpuMicroseconds: 4_000_000_000,
      selfMemoryBytes: -21_474_836_480 - 1023 * 1_048_576,
      calls: 1_000_000_000,
    },
  ]);
  const listed = list([{ ...run, wallMicroseconds: 4_000_000_000, cpuMicroseconds: 4_000_000_000 }]);

  expect(lineWith(text, "shop_page").indexOf("shop_page")).toBeLessThanOrEqual(66);
  expect(lineWith(listed, "GET /shop").indexOf("GET /shop")).toBeLessThanOrEqual(66);
});

test("an empty list says how to get a first profile", () => {
  expect(list([])).toContain("`lando xhprof status`");
});

test("a script is listed and shown by its name alone", () => {
  const script = { ...run, method: "CLI", url: "artisan cache:clear" };
  expect(lineWith(list([script]), "artisan")).toMatch(/KiB {2}artisan cache:clear$/u);
  expect(show([entry], script)).toContain("Script: artisan cache:clear");
});

test("a run stored without a method is still a request", () => {
  const { method: _method, ...unnamed } = run;
  expect(lineWith(list([unnamed]), "/shop")).toMatch(/KiB {2}\/shop$/u);
  expect(show([entry], unnamed)).toContain("Request: /shop");
});
