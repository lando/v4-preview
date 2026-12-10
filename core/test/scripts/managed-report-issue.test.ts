import { expect, test } from "bun:test";
import { managedIssueListArgs, reportCode } from "../../../scripts/managed-report-issue.ts";

test("scopes managed issue listing to github-actions[bot] across open and closed issues", () => {
  expect(managedIssueListArgs("owner/repo")).toEqual([
    "api",
    "--paginate",
    "--slurp",
    "repos/owner/repo/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100",
  ]);
});

test("wraps text in a code span that stays readable in the raw body", () => {
  expect(reportCode("unit-tests-linux-x64-shard (1, ubuntu-26.04)")).toBe(
    "`unit-tests-linux-x64-shard (1, ubuntu-26.04)`",
  );
  expect(reportCode("@everyone GH-123 deadbeef1 https://x.test <img>")).toBe(
    "`@everyone GH-123 deadbeef1 https://x.test <img>`",
  );
});

test("escapes a pipe only inside a table cell", () => {
  expect(reportCode("a | b", { table: true })).toBe("`a \\| b`");
  expect(reportCode("a | b")).toBe("`a | b`");
});

test("uses a fence longer than any backtick run and pads edge backticks and spaces", () => {
  expect(reportCode("a`b")).toBe("``a`b``");
  expect(reportCode("`x``")).toBe("``` `x`` ```");
  expect(reportCode(" x")).toBe("`  x `");
  expect(reportCode("")).toBe("`  `");
});

test("keeps the span on one line and shows control and bidi characters", () => {
  expect(reportCode("a\nb\u202ec")).toBe("`a\\u{a}b\\u{202e}c`");
});
