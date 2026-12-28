/**
 * False-positive corpus for the canonical `secrets` profile.
 *
 * Real programs print lines that look like secret grammar but carry no
 * credential. Every entry in `fixtures/false-positive-corpus.txt` must survive
 * `redactString` and the line-stream unchanged, because masking it would break
 * a diagnostic a user needs. The smaller `fixtures/secret-lines.txt` set pins
 * the exact masked output for realistic secret-bearing lines.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { containerRedaction, plannedSecrets } from "@lando/redaction/container-values";
import { redactLineText } from "@lando/redaction/line-stream";
import { createRedactor } from "@lando/sdk/secrets";
import { Redacted } from "effect";

const FIXTURES = join(import.meta.dir, "fixtures");

interface FixtureEntry {
  readonly group: string;
  readonly line: string;
}

interface SecretEntry extends FixtureEntry {
  readonly input: string;
  readonly expected: string;
}

/** One entry per non-comment, non-blank line; `# ` lines name the current source. */
const parseEntries = (text: string): readonly FixtureEntry[] => {
  let group = "";
  const entries: FixtureEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    if (line.startsWith("# ")) {
      group = line.slice(1).trim();
      continue;
    }
    entries.push({ group, line });
  }
  return entries;
};

const parseSecretEntries = (text: string): readonly SecretEntry[] =>
  parseEntries(text).map(({ group, line }) => {
    const separator = line.indexOf("\t");
    if (separator < 0) throw new TypeError(`Secret fixture entry has no tab separator: ${line}`);
    return { group, line, input: line.slice(0, separator), expected: line.slice(separator + 1) };
  });

const falsePositives = parseEntries(readFileSync(join(FIXTURES, "false-positive-corpus.txt"), "utf8"));
const secretLines = parseSecretEntries(readFileSync(join(FIXTURES, "secret-lines.txt"), "utf8"));

const redactor = createRedactor("secrets");
const scope = { redactor, payloadValues: () => [] as readonly string[] };

describe("false-positive corpus", () => {
  for (const entry of falsePositives) {
    test(`${entry.group}: ${entry.line}`, () => {
      expect(redactor.redactString(entry.line), `${entry.group} (string)`).toBe(entry.line);
      expect(redactLineText(scope, entry.line), `${entry.group} (line-stream)`).toBe(entry.line);
    });
  }
});

const FLAG = /(?:^|\s)--[a-z]/u;
const COLORS = ["\u001b[0m", "\u001b[33m", "\u001b[38;5;203m", "\u009b1m"];

describe("colored false-positive corpus", () => {
  for (const { line } of falsePositives.filter((entry) => FLAG.test(entry.line))) {
    test(line, () => {
      const words = line.split(/(\s+)/u);
      const paint = (chosen: (index: number) => boolean, color: string): string =>
        words
          .map((word, index) => (word.trim() !== "" && chosen(index) ? `${color}${word}\u001b[0m` : word))
          .join("");
      for (const color of COLORS) {
        const painted = [
          paint(() => true, color),
          ...words.map((_, at) => paint((index) => index === at, color)),
        ];
        for (const text of painted) {
          expect(redactor.redactString(text)).toBe(text);
          expect(redactLineText(scope, text)).toBe(text);
        }
      }
    });
  }
});

describe("secret-bearing lines", () => {
  for (const entry of secretLines) {
    test(`${entry.group}: ${entry.input}`, () => {
      expect(redactor.redactString(entry.input), `${entry.group} (string)`).toBe(entry.expected);
      expect(redactor.redactStringBounded?.(entry.input, 4096), `${entry.group} (bounded)`).toBe(
        entry.expected,
      );
      expect(redactLineText(scope, entry.input), `${entry.group} (line-stream)`).toBe(entry.expected);
    });
  }
});

// Built from parts, because GitHub refuses a push that holds these formats as literals.
test.each([
  ["GitLab", `glpat-${"aB3dE5gH7jK9mN1pQ3sT"}`],
  ["rotated Slack", `xoxe.xoxp-1-${"0123456789abcdefghij".repeat(3)}`],
])("masks a %s token as one value", (_vendor, token) => {
  for (const [input, expected] of [
    [`using ${token} ok`, "using [redacted] ok"],
    [`{"msg":"using ${token}\\nok"}`, '{"msg":"using [redacted]\\nok"}'],
  ] as const) {
    expect(redactor.redactString(input)).toBe(expected);
    expect(redactLineText(scope, input)).toBe(expected);
  }
});

/** What official images ship under secret-named variables, and what a program prints with those words. */
describe("defaults an image ships", () => {
  test.each([
    [
      "php",
      { GPG_KEYS: "AFD8691FDAEDF03BDF6E460563F15A9B715376CA 9D7F99A0CB8F05C8A6958D6256A97AF7600A39A6" },
      "gpg: Good signature, primary key AFD8691FDAEDF03BDF6E460563F15A9B715376CA 9D7F99A0CB8F05C8A6958D6256A97AF7600A39A6",
    ],
    [
      "python",
      { GPG_KEY: "7169605F62C751356D054A26A821E680E5FA6305" },
      "gpg: using RSA key 7169605F62C751356D054A26A821E680E5FA6305",
    ],
    [
      "minio",
      { MINIO_ACCESS_KEY_FILE: "access_key", MINIO_SECRET_KEY_FILE: "secret_key" },
      "ERROR: column access_key does not exist, did you mean secret_key?",
    ],
  ])("%s", (_image, environment, line) => {
    const names = Object.keys(environment);
    const masked = (imageDefaults: ReadonlyArray<string>) => {
      const { substring, wholeToken } = containerRedaction(
        {
          environment: Object.fromEntries(
            Object.entries(environment).map(([name, value]) => [name, Redacted.make(value)]),
          ),
          secretVariables: [],
          imageDefaults,
          files: [],
        },
        plannedSecrets([]),
        new Set(),
      );
      return createRedactor("secrets", { values: substring, wholeTokenValues: wholeToken }).redactString(
        line,
      );
    };

    expect(masked(names)).toBe(line);
    // The same words from anywhere but the image could be a credential.
    expect(masked([])).not.toBe(line);
  });
});
