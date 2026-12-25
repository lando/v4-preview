import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { LOG_LINE_TRUNCATED_MARKER } from "@lando/sdk/log-follow";
import {
  type LogTailBudget,
  SERVICE_LOG_TAIL_NOTICE,
  SERVICE_LOG_TAIL_REPORT,
  boundLogTail,
  redactedLogTail,
  truncateLogLine,
} from "../src/log-tail.ts";

const OMITTED = /^\[lando omitted (\d+) lines?\]$/u;

const mongoLines = async (): Promise<string[]> =>
  (await Bun.file(new URL("./fixtures/log-tail/mongo-fcv-failure.log", import.meta.url)).text())
    .trimEnd()
    .split("\n");

const withinBudget = (lines: ReadonlyArray<string>, budget: LogTailBudget) => {
  expect(lines.length).toBeLessThanOrEqual(budget.maxEntries);
  expect(lines.join("\n").length).toBeLessThanOrEqual(budget.maxChars);
};

/** Source index of each content entry, walking markers by their counts. */
const sourceIndexes = (entries: ReadonlyArray<string>): number[] => {
  const indexes: number[] = [];
  let next = 0;
  for (const entry of entries) {
    const omitted = OMITTED.exec(entry);
    if (omitted === null) indexes.push(next++);
    else next += Number(omitted[1]);
  }
  return indexes;
};

describe("boundLogTail", () => {
  test("keeps the MongoDB fatal line whole, in source order, ending with the exit line", async () => {
    const lines = await mongoLines();

    const tail = boundLogTail(lines, SERVICE_LOG_TAIL_REPORT);

    expect(tail.truncated).toBe(true);
    withinBudget(tail.lines, SERVICE_LOG_TAIL_REPORT);
    expect(tail.lines[0]).toBe("[lando omitted 78 lines]");
    expect(tail.lines[1]).toBe(lines[78]);
    expect(tail.lines[1]).toContain("Wrong mongod version");
    expect(tail.lines[2]).toMatch(OMITTED);
    expect(tail.lines.at(-1)).toBe(lines[148]);
    const indexes = sourceIndexes(tail.lines);
    expect(indexes.at(-1)).toBe(148);
    const content = tail.lines.filter((entry) => !OMITTED.test(entry));
    content.forEach((entry, position) => {
      const source = lines[indexes[position] ?? -1] ?? "";
      expect(entry).toBe(
        source.length > 1000 ? `${source.slice(0, 1000)}${LOG_LINE_TRUNCATED_MARKER}` : source,
      );
    });
  });

  test("keeps the head of the fatal line in the short restart-notice tail", async () => {
    const lines = await mongoLines();

    const notice = boundLogTail(lines, SERVICE_LOG_TAIL_NOTICE);

    withinBudget(notice.lines, SERVICE_LOG_TAIL_NOTICE);
    expect(notice.lines.some((entry) => entry.startsWith(lines[78]?.slice(0, 240) ?? "-"))).toBe(true);
    expect(notice.lines.at(-1)).toBe(lines[148]);
  });

  test("counts markers in every pass when error lines are interleaved", () => {
    const lines = Array.from({ length: 120 }, (_, index) =>
      index < 50 && index % 2 === 0 ? `ERROR failure ${index}` : `info step ${index}`,
    );

    const tail = boundLogTail(lines, SERVICE_LOG_TAIL_REPORT);

    withinBudget(tail.lines, SERVICE_LOG_TAIL_REPORT);
    expect(tail.lines.at(-1)).toBe("info step 119");
    const errors = tail.lines.filter((entry) => entry.startsWith("ERROR"));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.length).toBeLessThanOrEqual(25);
    expect(sourceIndexes(tail.lines).every((index, at, all) => at === 0 || index > (all[at - 1] ?? 0))).toBe(
      true,
    );
  });

  test("never lets error lines evict the newest lines", () => {
    const lines = [
      ...Array.from(
        { length: 40 },
        (_, index) => `ERROR ${String(index).padStart(2, "0")} ${"e".repeat(291)}`,
      ),
      ...Array.from({ length: 5 }, (_, index) => `plain ${index}`),
    ];

    const tail = boundLogTail(lines, SERVICE_LOG_TAIL_REPORT);

    withinBudget(tail.lines, SERVICE_LOG_TAIL_REPORT);
    expect(tail.lines.slice(-5)).toEqual(lines.slice(-5));
  });

  test.each([
    '{"context":{"level":"info"},"level":50,"msg":"migration refused"}',
    '{"level":50,"context":{"level":"info"},"msg":"migration refused"}',
    `{"level":50,"msg":"migration refused","detail":"${"x".repeat(1500)}"}`,
  ])("keeps a top-level error record ahead of 60 cleanup lines: %#", (error) => {
    const cleanup = Array.from({ length: 60 }, (_, step) =>
      JSON.stringify({
        context: { level: "error" },
        level: 30,
        msg: `cleanup step ${step}`,
        pad: "y".repeat(40),
      }),
    );

    const tail = boundLogTail([error, ...cleanup], SERVICE_LOG_TAIL_REPORT);

    withinBudget(tail.lines, SERVICE_LOG_TAIL_REPORT);
    expect(tail.lines.some((line) => line.startsWith(error.slice(0, 60)))).toBe(true);
    expect(tail.lines.at(-1)).toBe(cleanup.at(-1));
  });

  test("returns short input unchanged", () => {
    const lines = ["starting", "", "listening on 8080"];

    expect(boundLogTail(lines, SERVICE_LOG_TAIL_REPORT)).toEqual({ lines, truncated: false });
    expect(boundLogTail([], SERVICE_LOG_TAIL_REPORT)).toEqual({ lines: [], truncated: false });
  });

  test("names a single omitted line in the singular", () => {
    const lines = Array.from({ length: 51 }, (_, index) => `line ${index}`);

    const tail = boundLogTail(lines, SERVICE_LOG_TAIL_REPORT);

    expect(tail.lines[0]).toBe("[lando omitted 2 lines]");
    expect(boundLogTail(["a", "b", "c"], { maxEntries: 2, maxChars: 100, maxLineChars: 10 }).lines).toEqual([
      "[lando omitted 2 lines]",
      "c",
    ]);
    expect(boundLogTail(["a", "b"], { maxEntries: 2, maxChars: 100, maxLineChars: 10 }).lines).toEqual([
      "a",
      "b",
    ]);
    expect(
      boundLogTail(["a", "b", "c", "d"], { maxEntries: 3, maxChars: 100, maxLineChars: 10 }).lines,
    ).toEqual(["[lando omitted 2 lines]", "c", "d"]);
    expect(
      boundLogTail(["x".repeat(50), "b", "c"], { maxEntries: 3, maxChars: 30, maxLineChars: 100 }).lines,
    ).toEqual(["[lando omitted 1 line]", "b", "c"]);
  });

  test("keeps an older error line ahead of newer plain lines", () => {
    const tail = boundLogTail(["ERROR a", "b", "c", "d"], { maxEntries: 3, maxChars: 100, maxLineChars: 10 });

    expect(tail).toEqual({ lines: ["ERROR a", "[lando omitted 2 lines]", "d"], truncated: true });
  });
});

describe("truncateLogLine", () => {
  test("never splits a surrogate pair", () => {
    const line = `${"a".repeat(999)}😀${"b".repeat(10)}`;

    const cut = truncateLogLine(line, 1000);

    expect(cut).toBe(`${"a".repeat(999)}${LOG_LINE_TRUNCATED_MARKER}`);
    expect(cut.isWellFormed()).toBe(true);
  });
});

describe("redactedLogTail", () => {
  const redactor = createStandaloneRedactor("secrets", { redactionTokens: ["opaque-canary-value"] });
  const secretLines = [
    `{"t":1,"s":"E","attr":{"password":"hunter2hunter2","note":"x y z","token":"abcdefghijklmnop"},"msg":"long message"}`,
    `2026 [ERROR] connect failed password="hunter2 secret" user=root Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 next`,
    `level=error api_key=sk_live_ABCDEFGHIJKLMNOP secret: 'quoted value here' opaque-canary-value done`,
    `{\\"password\\":\\"hunter2\\",\\"x\\":1} escaped json and DATABASE_URL=postgres://u:p@db/app`,
    "plain line",
  ];

  test("is a fixed point of later redaction wherever a line is cut", () => {
    for (let maxLineChars = 1; maxLineChars <= 140; maxLineChars += 1) {
      const tail = redactedLogTail(secretLines, redactor, { maxEntries: 4, maxChars: 400, maxLineChars });
      const joined = tail.lines.join("\n");

      expect(joined).not.toContain("hunter2");
      expect(joined).not.toContain("opaque-canary-value");
      expect(redactor.redactString(joined)).toBe(joined);
      for (const line of tail.lines) expect(redactor.redactString(line)).toBe(line);
    }
  });

  test("keeps the cut marker when a cut lands inside a redacted value", () => {
    const [line] = redactedLogTail(['{"password":"hunter2hunter2","msg":"x"}'], redactor, {
      ...SERVICE_LOG_TAIL_REPORT,
      maxLineChars: 18,
    }).lines;

    expect(line).toBe(`{${LOG_LINE_TRUNCATED_MARKER}`);
  });
});
