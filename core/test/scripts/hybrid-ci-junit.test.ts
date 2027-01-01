import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeUnitReport } from "../../../scripts/hybrid-ci-junit.ts";
import { runUnitTestFiles } from "../../../scripts/test-shards.ts";

const files = ["sample.test.ts"];
const entry = '<testcase name="sentinel" file="sample.test.ts" line="2"/>';
const report = (cases: string, count = 1) => {
  const totals = `tests="${count}" failures="0" skipped="0"`;
  return `<testsuites name="bun test" ${totals}><testsuite name="sample.test.ts" file="sample.test.ts" ${totals}>${cases}</testsuite></testsuites>`;
};

test("reads a fresh Bun unit report without returning names or suite metadata", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-junit-"));
  try {
    await Bun.write(
      join(cwd, "sample.test.ts"),
      `import {describe, test} from "bun:test";
describe("sentinel", () => { test("first & second", () => {}); test.skip("later", () => {}); });
describe("short", () => test("nested", () => {}));
describe.skip("windows", () => test("windows only", () => {})); test.todo("pending");`,
    );
    const status = await runUnitTestFiles(files, {
      cwd,
      env: {
        ...process.env,
        LANDO_TEST_RESULTS_DIR: cwd,
        GITHUB_ACTIONS: "true",
        GITHUB_SHA: "a".repeat(40),
        GITHUB_REPOSITORY: "lando/v4-preview",
        GITHUB_RUN_ID: "123",
        GITHUB_SERVER_URL: "https://github.com",
      },
      resultsOwner: "unit",
    });
    expect(status).toBe(0);
    const xml = await Bun.file(join(cwd, "unit.xml")).text();
    const hosted = { runId: "123", commit: "a".repeat(40) };
    const result = summarizeUnitReport(xml, files, hosted);
    expect(() => summarizeUnitReport(xml, files, { ...hosted, commit: "b".repeat(40) })).toThrow();
    expect(() => summarizeUnitReport(report(entry), files, hosted)).toThrow();
    expect(() => summarizeUnitReport(xml.replace("commit", "unexpected"), files, hosted)).toThrow();
    expect(result).toEqual({ cases: 5, skipped: 3, caseDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(summarizeUnitReport(xml.replaceAll("sentinel", "other"), files)).not.toEqual(result);
    expect(() =>
      summarizeUnitReport(xml.replace("<skipped", '<skipped message="unexpected"'), files),
    ).toThrow();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("compares a multiset of identities independent of order and timings", () => {
  const other = entry.replace("sentinel", "other");
  const summary = (cases: string) => summarizeUnitReport(report(cases, 2), files);
  expect(summary(entry + other)).toEqual(summary(other + entry.replace("/>", ' time="1"/>')));
  expect(summary(entry + other)).not.toEqual(summary(entry + entry));
});

test("rejects a selected file with zero cases even when another file passes", () => {
  const empty = '<testsuite name="empty.test.ts" file="empty.test.ts" tests="0" failures="0" skipped="0"/>';
  const mixed = report(entry).replace("</testsuites>", `${empty}</testsuites>`);
  expect(() => summarizeUnitReport(mixed, [...files, "empty.test.ts"])).toThrow(
    "Incomplete or unsuccessful Bun unit report",
  );
});

test("rejects incomplete or failed evidence with a fixed diagnostic", () => {
  const good = report(entry);
  for (const xml of [
    "",
    good.slice(0, -2),
    report("", 0),
    report(entry, 2),
    good.replace('tests="1"', 'tests="2"'),
    good.replace('failures="0"', 'failures="1"'),
    good.replace('failures="0"', 'errors="1" failures="0"'),
    report(entry.replace("/>", "><failure/></testcase>")),
    report(entry.replace("/>", "><error/></testcase>")),
    report(entry.replace("/>", ' status="cancelled"/>')),
    report(entry.replace("sample", "extra")),
    report(entry.replace("sentinel", "")),
    report(entry.replace('line="2"', "")),
    `<!DOCTYPE testsuites>${good}`,
  ])
    expect(() => summarizeUnitReport(xml, files)).toThrow("Incomplete or unsuccessful Bun unit report");
  expect(() => summarizeUnitReport(good, [...files, "missing.test.ts"])).toThrow();
  expect(() => summarizeUnitReport(good, ["extra.test.ts"])).toThrow();
});
