import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeUnitReport } from "../../../scripts/hybrid-ci-junit.ts";
import { testResultsFlags } from "../../../scripts/test-results.ts";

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
describe("sentinel", () => { test("first & second", () => {}); test.skip("later", () => {}); });`,
    );
    const flags = testResultsFlags("unit", { LANDO_TEST_RESULTS_DIR: cwd });
    const child = Bun.spawn([process.execPath, "test", ...flags], {
      cwd,
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await child.exited).toBe(0);
    const xml = await Bun.file(join(cwd, "unit.xml")).text();
    const result = summarizeUnitReport(xml, files);
    expect(result).toEqual({ cases: 2, skipped: 1, caseDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(summarizeUnitReport(xml.replaceAll("sentinel", "other"), files)).not.toEqual(result);
    expect(() => summarizeUnitReport(xml.replace("<skipped", '<skipped message="TODO"'), files)).toThrow();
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
    `<!DOCTYPE testsuites>${good}`,
  ])
    expect(() => summarizeUnitReport(xml, files)).toThrow("Incomplete or unsuccessful Bun unit report");
  expect(() => summarizeUnitReport(good, [...files, "missing.test.ts"])).toThrow();
  expect(() => summarizeUnitReport(good, ["extra.test.ts"])).toThrow();
});
