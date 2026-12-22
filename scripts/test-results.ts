import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * When set, the repository test runners also write one JUnit report per Bun run to this
 * directory, named `<owner>.xml` (a selection ID, `unit`, or `guide-scenarios`). CI sets it in
 * `.github/actions/setup-ci` and uploads it with `.github/actions/upload-test-results`.
 */
export const TEST_RESULTS_DIR_ENV = "LANDO_TEST_RESULTS_DIR";
export const TEST_RESULTS_ARTIFACT_PREFIX = "test-results-";

export const testResultsFlags = (
  owner: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] => {
  const dir = env[TEST_RESULTS_DIR_ENV];
  if (!dir) return [];
  // Bun 1.4 fails the report instead of creating its directory.
  mkdirSync(dir, { recursive: true });
  return ["--reporter=junit", `--reporter-outfile=${join(dir, `${owner}.xml`)}`];
};

/** `unit.xml` and a Windows batch's `unit.2.xml` both belong to `unit`. */
export const resultsOwner = (fileName: string): string | undefined =>
  /^([a-z0-9][a-z0-9-]*)(?:\.\d+)?\.xml$/.exec(fileName)?.[1];

export type TestOutcome = "pass" | "fail" | "skip" | "todo";

export type ReportedTest = {
  readonly file: string;
  /** Describe blocks and test name joined with ` > `, as Bun prints them. */
  readonly name: string;
  readonly line: number | undefined;
  readonly status: TestOutcome;
};

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const decode = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) =>
    entity.startsWith("#")
      ? String.fromCodePoint(
          entity[1] === "x" || entity[1] === "X"
            ? Number.parseInt(entity.slice(2), 16)
            : Number(entity.slice(1)),
        )
      : (ENTITIES[entity] ?? ""),
  );

const attributes = (raw: string): ReadonlyMap<string, string> =>
  new Map(
    Array.from(raw.matchAll(/([\w:-]+)="([^"]*)"/g), ([, key = "", value = ""]) => [key, decode(value)]),
  );

/**
 * Reads Bun's JUnit report. Bun escapes every attribute and text node and nests one
 * `<testsuite>` per file and per describe block, so a tag scan is exact here.
 */
export const parseJUnitReport = (xml: string): readonly ReportedTest[] => {
  const tests: ReportedTest[] = [];
  const suites: string[] = [];
  let open: { file: string; name: string; line: number | undefined; status: TestOutcome } | undefined;
  for (const [, closing, tag, raw = "", selfClosing] of xml.matchAll(
    /<(\/?)(testsuite|testcase|skipped|failure|error)\b([^>]*?)(\/?)>/g,
  )) {
    if (tag === "testsuite") {
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attributes(raw).get("name") ?? "");
      continue;
    }
    if (tag === "testcase") {
      if (closing) {
        if (open) tests.push(open);
        open = undefined;
        continue;
      }
      const fields = attributes(raw);
      const line = Number(fields.get("line"));
      const test = {
        file: (fields.get("file") ?? suites[0] ?? "").replaceAll("\\", "/").replace(/^\.\//, ""),
        // The first suite is the file; the rest are describe blocks, outermost first.
        name: [...suites.slice(1), fields.get("name") ?? ""].join(" > "),
        line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
        status: "pass" as TestOutcome,
      };
      if (selfClosing) tests.push(test);
      else open = test;
      continue;
    }
    if (open === undefined || closing) continue;
    open.status = tag === "skipped" ? (attributes(raw).get("message") === "TODO" ? "todo" : "skip") : "fail";
  }
  return tests;
};
