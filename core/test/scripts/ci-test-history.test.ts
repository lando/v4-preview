import { expect, test } from "bun:test";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTestHistory } from "../../../scripts/ci-test-history.ts";
import {
  type LoggedTest,
  parseBunTestLog,
  parseHistoryManifest,
  parseHistoryTimings,
  selectHistoryJobs,
} from "../../../scripts/ci-test-history-data.ts";
import { compareTestTimings } from "../../../scripts/test-timing-data.ts";
import { shardTimingWarnings } from "../../../scripts/unit-shard-timings.ts";

const sha = "a".repeat(40);
const file = "core/test/demo.test.ts";
const job = {
  runId: 123,
  attempt: 1,
  jobId: 100,
  jobName: "unit shard 1",
  sha,
  runner: "runner-1",
  conclusion: "failure",
};
const lines = [
  "bun test v1.4.3 (c6da4a4d3)",
  "",
  `${file}:`,
  "(pass) timing > ordinary [70.00ms]",
  "(fail) timing > slow [1.50s]",
  "(fail) timing > unknown duration",
  "(skip) timing > not run",
  "(todo) timing > not implemented",
  "",
  "2 tests failed:",
  "(fail) timing > slow [1.50s]",
  "(fail) timing > unknown duration",
  "Ran 5 tests across 1 file. [2.00s]",
];
const log = lines.join("\n");
const timestamp = "2026-12-01T00:00:00.000Z ";

test("parses raw and timestamped Bun logs, distinguishing unknown time and excluding failure recaps", () => {
  const expected: readonly LoggedTest[] = [
    { file, name: "timing > ordinary", status: "pass", durationMs: 70 },
    { file, name: "timing > slow", status: "fail", durationMs: 1500 },
    { file, name: "timing > unknown duration", status: "fail", durationMs: undefined },
    { file, name: "timing > not run", status: "skip", durationMs: undefined },
    { file, name: "timing > not implemented", status: "todo", durationMs: undefined },
  ];
  expect(parseBunTestLog(log)).toEqual({ tests: expected, incomplete: false, recognized: expected.length });
  expect(parseBunTestLog(lines.map((line) => timestamp + line).join("\r\n"))).toEqual({
    tests: expected,
    incomplete: false,
    recognized: expected.length,
  });
  expect(parseBunTestLog(lines.map((line) => `unit shard\ttest\t${timestamp}${line}`).join("\n"))).toEqual({
    tests: expected,
    incomplete: false,
    recognized: expected.length,
  });
});

test("recognizes Bun Actions file groups and runner-normalized group markers", () => {
  const grouped = [
    "bun test v1.4.3",
    `::group::${file}:`,
    "(pass) one [1ms]",
    "::endgroup::",
    "(pass) not in a file [1ms]",
    "::group::other.test.ts:",
    "(fail) two [2ms]",
    "::endgroup::",
    "Ran 2 tests across 2 files. [3ms]",
  ];
  const expected: readonly LoggedTest[] = [
    { file, name: "one", status: "pass", durationMs: 1 },
    { file: "other.test.ts", name: "two", status: "fail", durationMs: 2 },
  ];
  expect(parseBunTestLog(grouped.join("\n"))).toEqual({
    tests: expected,
    incomplete: true,
    recognized: expected.length,
  });
  expect(
    parseBunTestLog(
      grouped
        .map(
          (line) =>
            timestamp + line.replace("::group::", "##[group]").replace("::endgroup::", "##[endgroup]"),
        )
        .join("\n"),
    ),
  ).toEqual({ tests: expected, incomplete: true, recognized: expected.length });
});

test("recognizes guide variant filenames between ordinary files and clears unsupported headers", () => {
  const variant = "test/scenarios/generated/guide/scenario.default=alpha.php=8-3.test.ts";
  const raw = [
    "bun test v1.4.3",
    `${file}:`,
    "(pass) before [1ms]",
    `${variant}:`,
    "(pass) variant [2ms]",
    "unsupported file.test.ts:",
    "(fail) unknown [3ms]",
    "other.spec.ts:",
    "(pass) unsupported extension [1ms]",
    "other.test.ts:",
    "(pass) after [4ms]",
    "Ran 5 tests across 5 files. [11ms]",
  ].join("\n");
  const expected = [
    { file, name: "before", status: "pass", durationMs: 1 },
    { file: variant, name: "variant", status: "pass", durationMs: 2 },
    { file: "other.test.ts", name: "after", status: "pass", durationMs: 4 },
  ] as const;
  expect(parseBunTestLog(raw)).toEqual({ tests: expected, recognized: 3, incomplete: true });
  expect(parseBunTestLog(raw, { query: variant, maxMatches: 1 }).tests).toEqual([expected[1]]);
  for (const group of ["::group::", "##[group]"]) {
    const grouped = raw
      .split("\n")
      .map((line) => (line.endsWith(":") ? group + line : line))
      .join("\n");
    expect(parseBunTestLog(grouped)).toEqual({ tests: expected, recognized: 3, incomplete: true });
  }
});

test("a new unrecognized group cannot inherit a previous file", () => {
  const log = [
    "bun test v1.4.3",
    `::group::${file}:`,
    "(pass) before [1ms]",
    "::group::unrecognized group",
    "(pass) not attributed [1ms]",
    "::endgroup::",
    "Ran 2 tests across 1 file. [2ms]",
  ].join("\n");
  expect(parseBunTestLog(log)).toEqual({
    tests: [{ file, name: "before", status: "pass", durationMs: 1 }],
    recognized: 1,
    incomplete: true,
  });
});

test("rejects combined or mismatched job logs rather than assigning their rows to the wrong job", () => {
  const combined = [
    `job A\ttest\t${timestamp}bun test v1.4.3`,
    `job B\ttest\t${timestamp}bun test v1.4.3`,
  ].join("\n");
  expect(() => parseBunTestLog(combined)).toThrow("do not match one manifest job");
  expect(() => parseBunTestLog(combined.split("\n")[0] ?? "", { expectedJob: "job B" })).toThrow(
    "do not match one manifest job",
  );
});

test("preserves distinct executions, strips ANSI and resets attribution at job step boundaries", () => {
  const prefix = (step: string, text: string) => `job\t${step}\t${timestamp}${text}`;
  const data = [
    prefix("test", "bun test v1.4.3"),
    prefix("test", ".\\core\\test\\demo.test.ts:"),
    prefix("test", "\x1b[32m(pass)\x1b[0m repeated [1,234.50ms]"),
    `job\ttest\t${timestamp.trimEnd()}`,
    prefix("test", "(pass) repeated [0.00ms]"),
    prefix("later", "(pass) unrelated [100ms]"),
    prefix("another test", "bun test v1.4.3"),
    prefix("another test", "other.test.ts:"),
    prefix("another test", "(fail) repeated [2s]"),
  ].join("\n");
  expect(parseBunTestLog(data).incomplete).toBe(true);
  expect(parseBunTestLog(data).tests).toEqual([
    { file, name: "repeated", status: "pass", durationMs: 1234.5 },
    { file, name: "repeated", status: "pass", durationMs: 0 },
    { file: "other.test.ts", name: "repeated", status: "fail", durationMs: 2000 },
  ]);
});

test("a skip recap after the last file group keeps the log complete", () => {
  const recap = [
    "bun test v1.4.3",
    `::group::${file}:`,
    "(pass) ran [1ms]",
    "(skip) gated",
    "::endgroup::",
    "1 tests skipped:",
    "(skip) gated",
    " 1 pass",
    " 1 skip",
    "Ran 2 tests across 1 file. [2ms]",
  ].join("\n");
  expect(parseBunTestLog(recap)).toEqual({
    tests: [
      { file, name: "ran", status: "pass", durationMs: 1 },
      { file, name: "gated", status: "skip", durationMs: undefined },
    ],
    incomplete: false,
    recognized: 2,
  });
});

test("attributes results when Bun flushes the file group before its version header", () => {
  // Captured from a build-linux-x64 job log (run 46987808399).
  const log = [
    "2026-12-02T23:41:26.5397152Z $ bun run scripts/run-test-selection.ts compiled-template-rendering",
    "2026-12-02T23:41:26.8750109Z [test:selection] compiled-template-rendering: 1 files",
    "2026-12-02T23:41:26.8790191Z ",
    "2026-12-02T23:41:26.8791047Z ##[group]core/test/build/template-rendering-compiled.integration.test.ts:",
    "2026-12-02T23:41:26.8792257Z bun test v1.4.3 (c6da4a4d3)",
    "2026-12-02T23:41:27.5750085Z (pass) Landofile templates in the compiled CLI > does not reparse rendered Landofile data as value expressions [222.62ms]",
    "2026-12-02T23:41:27.9832346Z (pass) Landofile templates in the compiled CLI > renders Mustache and explains the retired bundled engine [408.24ms]",
    "2026-12-02T23:41:27.9832824Z ",
    "2026-12-02T23:41:27.9833239Z ##[endgroup]",
    "2026-12-02T23:41:27.9833369Z ",
    "2026-12-02T23:41:27.9833456Z  2 pass",
    "2026-12-02T23:41:27.9833645Z  0 fail",
    "2026-12-02T23:41:27.9833805Z  12 expect() calls",
    "2026-12-02T23:41:27.9834033Z Ran 2 tests across 1 file. [1106.00ms]",
  ].join("\n");
  const compiled = "core/test/build/template-rendering-compiled.integration.test.ts";
  expect(parseBunTestLog(log)).toEqual({
    tests: [
      {
        file: compiled,
        name: "Landofile templates in the compiled CLI > does not reparse rendered Landofile data as value expressions",
        status: "pass",
        durationMs: 222.62,
      },
      {
        file: compiled,
        name: "Landofile templates in the compiled CLI > renders Mustache and explains the retired bundled engine",
        status: "pass",
        durationMs: 408.24,
      },
    ],
    incomplete: false,
    recognized: 2,
  });
});

test("does not count nested Bun fixture results or lose outer file attribution", () => {
  const nested = [
    "bun test v1.4.3",
    `${file}:`,
    "(pass) before [1ms]",
    "bun test v1.4.3",
    "fixture.test.ts:",
    "(pass) child fixture [1ms]",
    " 1 pass",
    "Ran 1 test across 1 file. [1ms]",
    "(pass) parent test [2ms]",
    " 2 pass",
    "Ran 2 tests across 1 file. [3ms]",
  ].join("\n");
  expect(parseBunTestLog(nested).incomplete).toBe(false);
  expect(parseBunTestLog(nested).tests).toEqual([
    { file, name: "before", status: "pass", durationMs: 1 },
    { file, name: "parent test", status: "pass", durationMs: 2 },
  ]);
});

test("filters while scanning, so unrelated results do not exhaust the match budget", () => {
  const dense = [
    "bun test v1.4.3",
    `${file}:`,
    ...Array.from({ length: 6_000 }, (_, index) => `(pass) unrelated ${index} [1ms]`),
    "(pass) target [1ms]",
  ].join("\n");
  expect(parseBunTestLog(dense, { query: "target", maxMatches: 1 })).toEqual({
    tests: [{ file, name: "target", status: "pass", durationMs: 1 }],
    recognized: 6_001,
    incomplete: true,
  });
  expect(() => parseBunTestLog(dense, { query: "unrelated", maxMatches: 1 })).toThrow("narrow the query");
});

test("looks at the most recent supplied unique runs without discarding their rerun attempts", () => {
  const jobs = parseHistoryManifest({
    version: 1,
    jobs: [job, { ...job, jobId: 101, attempt: 2 }, { ...job, jobId: 102, runId: 124 }],
  });
  expect(selectHistoryJobs(jobs, 1).map((item) => item.jobId)).toEqual([102]);
  expect(selectHistoryJobs(jobs, 2).map((item) => item.jobId)).toEqual([102, 101, 100]);
  expect(() => parseHistoryManifest({ version: 1, jobs: [job, job] })).toThrow("duplicate job IDs");
  expect(() =>
    parseHistoryManifest({ version: 1, jobs: [job, { ...job, jobId: 999, sha: "b".repeat(40) }] }),
  ).toThrow("inconsistent manifest SHAs");
  expect(() => selectHistoryJobs(jobs, 101)).toThrow("Run limit");
  expect(() => parseHistoryManifest({ version: 1, jobs: [{ ...job, sha: "bad" }] })).toThrow();
});

test("rejects mismatched timing revisions rather than attributing them to the wrong commit", () => {
  const document = { version: 1, revision: sha, files: { [file]: 500 } };
  expect(parseHistoryTimings(document, job).get(file)).toBe(500);
  expect(() => parseHistoryTimings({ ...document, revision: "b".repeat(40) }, job)).toThrow(
    "revision does not match",
  );
});

test("uses the existing advisory thresholds without treating a single slow file as a degraded runner", () => {
  const baseline = new Map(Array.from({ length: 10 }, (_, i) => [`file-${i}.test.ts`, 100]));
  const slow = new Map([...baseline].map(([name]) => [name, 600]));
  const isolated = new Map(baseline).set("file-0.test.ts", 40_000);
  expect(compareTestTimings(slow, baseline)).toMatchObject({
    comparableFiles: 10,
    median: 6,
    degraded: true,
  });
  expect(shardTimingWarnings(slow, baseline, "fixture")).toEqual([
    "Degraded runner fixture: median test-file duration was 6.0x baseline across 10 files.",
  ]);
  expect(compareTestTimings(isolated, baseline)).toMatchObject({
    comparableFiles: 10,
    median: 1,
    degraded: false,
  });
  expect(compareTestTimings(new Map([...baseline].map(([name]) => [name, 500])), baseline).degraded).toBe(
    false,
  );
  expect(compareTestTimings(new Map([...slow].slice(0, 9)), baseline).degraded).toBe(false);
  expect(compareTestTimings(new Map([["tiny", 100_000]]), new Map([["tiny", 99]]))).toMatchObject({
    comparableFiles: 0,
    median: undefined,
    degraded: false,
  });
});

test("reports exact test and file measures, cohort evidence and absent inputs from a local manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-test-history-"));
  try {
    const baseline = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [index === 0 ? file : `file-${index}.test.ts`, 200]),
    );
    const measured = Object.fromEntries(Object.keys(baseline).map((name) => [name, 1200]));
    const manifest = join(root, "manifest.json");
    const baselinePath = join(root, "baseline.json");
    await writeFile(baselinePath, JSON.stringify({ version: 1, files: baseline }));
    await writeFile(join(root, "job.log"), log);
    await writeFile(join(root, "partial.log"), lines.slice(0, 4).join("\n"));
    await writeFile(
      join(root, "timings.json"),
      JSON.stringify({ version: 1, revision: sha, files: measured }),
    );
    await writeFile(
      manifest,
      JSON.stringify({
        version: 1,
        jobs: [
          { ...job, log: "job.log", timings: "timings.json" },
          { ...job, jobId: 101, attempt: 2, log: "missing.log" },
          { ...job, jobId: 102, attempt: 3, log: "partial.log" },
        ],
      }),
    );
    const args = ["--input", manifest, "--baseline", baselinePath];
    const named = await readTestHistory(["slow", ...args]);
    expect(named).toContain(
      "| `timing > slow` | fail | 1500.00 | — | 6.00x (10 files), potentially degraded |",
    );
    expect(named).toContain("Potentially degraded runner `runner-1`");
    expect(named).toContain("Job 101: log unavailable; no timing artifact supplied");
    expect(named).toContain(
      "Job 102: no timing artifact supplied; log contains incomplete or unrecognized Bun test evidence",
    );
    expect(named).not.toContain("| file wall time |");
    const byFile = await readTestHistory([file, ...args]);
    expect(byFile).toContain("| file wall time | — | 1200.00 | 200.00 |");
    expect(byFile).toContain("| `timing > unknown duration` | fail | — |");
    const noMatch = await readTestHistory(["not-in-the-log", ...args]);
    expect(noMatch).toContain("No matching measurements");
    expect(noMatch).not.toContain("| file wall time |");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects out-of-directory and oversized input without touching the source", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-test-history-limit-"));
  try {
    const manifest = join(root, "manifest.json");
    const setSource = (log: string) =>
      writeFile(manifest, JSON.stringify({ version: 1, jobs: [{ ...job, log }] }));
    await setSource("../outside.log");
    await expect(readTestHistory(["slow", "--input", manifest])).rejects.toThrow(
      "beneath the manifest directory",
    );
    const large = join(root, "large.log");
    await writeFile(large, "");
    await truncate(large, 8 * 1024 * 1024 + 1);
    await setSource("large.log");
    await expect(readTestHistory(["slow", "--input", manifest])).rejects.toThrow("Input size limit exceeded");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reads real Bun result lines from a benign temporary test run", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-test-history-bun-"));
  try {
    await writeFile(
      join(root, "fixture.test.ts"),
      'import { expect, test } from "bun:test"; test("a pass", () => expect(1).toBe(1)); test("a failure", () => expect(1).toBe(2));',
    );
    const variant = "scenario.default=alpha.php=8-3.test.ts";
    await writeFile(join(root, variant), 'import { test } from "bun:test"; test("variant", () => {});');
    await writeFile(join(root, "z.test.ts"), 'import { test } from "bun:test"; test("adjacent", () => {});');
    const env: Record<string, string | undefined> = { ...process.env, GITHUB_ACTIONS: "true", CI: "true" };
    // Any of these makes Bun's runner print only failing tests; the parser needs every result line.
    for (const agentMarker of ["AGENT", "CLAUDECODE", "REPL_ID"]) delete env[agentMarker];
    const child = Bun.spawn([process.execPath, "test", "fixture.test.ts", variant, "z.test.ts"], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).not.toBe(0);
    const parsed = parseBunTestLog(stdout + stderr);
    expect(parsed.incomplete).toBe(false);
    const results = parsed.tests;
    expect(results).toHaveLength(4);
    // Bun may omit duration for a zero-resolution fast pass. The synthetic
    // cases above pin numeric durations; this one pins real file attribution.
    expect(results.map(({ file, name, status }) => ({ file, name, status }))).toEqual(
      expect.arrayContaining([
        { file: "fixture.test.ts", name: "a pass", status: "pass" },
        { file: "fixture.test.ts", name: "a failure", status: "fail" },
        { file: variant, name: "variant", status: "pass" },
        { file: "z.test.ts", name: "adjacent", status: "pass" },
      ]),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
