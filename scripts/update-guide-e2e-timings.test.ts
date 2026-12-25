import { expect, test } from "bun:test";
import { medianTimings, parseGuideE2eLog } from "./update-guide-e2e-timings.ts";

const group = (file: string) => `2026-12-06T11:20:26.5843362Z ##[group]${file}:`;
const result = (status: "pass" | "fail", name: string, ms: string) =>
  `2026-12-06T11:21:05.3419692Z (${status}) docs @smoke ${name} [e2e] [${ms}ms]`;

test("a job log yields one sample per fully passing scenario file, even when live output repeats it", () => {
  const log = [
    "==> guide scenarios: live unmapped bun test output follows",
    group("guides/a/one.test.ts"),
    result("pass", "a:one", "1000.4"),
    result("pass", "a:one (variant=x)", "500.2"),
    "##[endgroup]",
    group("guides/b/flaky.test.ts"),
    result("pass", "b:first", "300"),
    result("fail", "b:second", "200"),
    group("guides/c/cancelled.test.ts"),
    "scenario output (pass) that is not a result line",
    "==> guide scenarios: source-mapped document",
    group("guides/a/one.test.ts"),
    result("pass", "a:one", "1000.4"),
    result("pass", "a:one (variant=x)", "500.2"),
  ].join("\r\n");

  expect(parseGuideE2eLog(log)).toEqual(new Map([["guides/a/one.test.ts", 1501]]));
});

test("each inventory file takes its median sample, keeps its committed value without one, and drops stale files", () => {
  const jobs = [
    new Map([
      ["odd.test.ts", 90],
      ["even.test.ts", 10],
      ["removed.test.ts", 5],
    ]),
    new Map([
      ["odd.test.ts", 200],
      ["even.test.ts", 30],
    ]),
    new Map([["odd.test.ts", 100]]),
  ];
  const previous = new Map([
    ["odd.test.ts", 1],
    ["kept.test.ts", 70],
    ["removed.test.ts", 80],
  ]);

  expect(
    medianTimings(jobs, ["odd.test.ts", "even.test.ts", "kept.test.ts", "new.test.ts"], previous),
  ).toEqual(
    new Map([
      ["even.test.ts", 20],
      ["kept.test.ts", 70],
      ["odd.test.ts", 100],
    ]),
  );
});
