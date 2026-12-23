import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isIgnoredByRules, parseIgnoreRules } from "@lando/git/ignore-rules";

const cases = [
  ["plain", "secret", { ".gitignore": "secret\n" }],
  ["deeper negation", "web/secret", { ".gitignore": "secret\n", "web/.gitignore": "!secret\n" }],
  ["deeper exclusion", "web/secret", { ".gitignore": "!secret\n", "web/.gitignore": "secret\n" }],
  ["sibling rules are out of scope", "secret", { "web/.gitignore": "secret\n" }],
  ["last rule wins", "secret", { ".gitignore": "secret\n!secret\n" }],
  ["excluded parent", "web/secret", { ".gitignore": "web/\n", "web/.gitignore": "!secret\n" }],
  [
    "reopened parent does not implicitly ignore its files",
    "web/private/secret",
    { ".gitignore": "private/\n", "web/.gitignore": "!private/\n" },
  ],
  [
    "reopened parent still permits direct exclusions",
    "web/private/secret",
    { ".gitignore": "private/\nsecret\n", "web/.gitignore": "!private/\n" },
  ],
  ["wildcard exception", "name", { ".gitignore": "*\n!name\n" }],
  ["anchored at its own directory", "web/inner/x", { "web/.gitignore": "/x\n" }],
  ["anchored match", "web/x", { "web/.gitignore": "/x\n" }],
  ["directory-only is not a file match", "x", { ".gitignore": "x/\n" }],
  ["directory-only matches a directory", "x/", { ".gitignore": "x/\n" }],
  ["globstar", "a/b/c/secret", { ".gitignore": "a/**/secret\n" }],
  ["double star after a wildcard stays in one folder", "ab/b/x", { ".gitignore": "?b**/x\n" }],
  ["inverted range", "x-", { ".gitignore": "x[z-a]\n" }],
  ["unterminated class", "x[a", { ".gitignore": "x[a\n" }],
  ["unknown POSIX class", "x3", { ".gitignore": "x[[:bogus:]3]\n" }],
  ["adjacent globstar negation", "secret", { ".gitignore": "/**\n!**/**/secret\n" }],
  ["anchored globstar after reopening a parent", "a/secret", { ".gitignore": "/**\n!/a/\n" }],
  ["directory-only globstar is not a file match", "a/secret", { ".gitignore": "a/**/\n" }],
  ["escaped comment marker", "#x", { ".gitignore": "\\#x\n" }],
  ["escaped negation marker", "!x", { ".gitignore": "\\!x\n" }],
  ["escaped leading slash does not anchor", "secret", { ".gitignore": "\\/secret\n" }],
  ["escaped star is not a wildcard", "secret", { ".gitignore": "s\\*\n" }],
  ["escaped star matches literally", "s*", { ".gitignore": "s\\*\n" }],
  ["escaped letter is not a regular expression", "x7", { ".gitignore": "x\\d\n" }],
  ["trailing spaces", "secret", { ".gitignore": "secret  \n" }],
  ["escaped trailing space", "secret ", { ".gitignore": "secret\\  \n" }],
  ["trailing tab is literal", "secret", { ".gitignore": "secret\t\n" }],
  ["character class", "x3", { ".gitignore": "x[0-9]\n" }],
  ["POSIX character class", "x3", { ".gitignore": "x[[:digit:]]\n" }],
  ["character class with literal closing bracket", "x]", { ".gitignore": "x[]a]\n" }],
  ["negated character class must not exclude its own members", "xa", { ".gitignore": "x[!ab]\n" }],
  ["negated character class excludes other characters", "xc", { ".gitignore": "x[!ab]\n" }],
  ["all-dot component is a literal path", ".../secret", { ".gitignore": ".../secret\n" }],
  ["case difference", ".env", { ".gitignore": ".ENV\n" }],
  ["question mark is byte-oriented", "xé", { ".gitignore": "x?\n" }],
  ["CRLF", "secret", { ".gitignore": "secret\r\n" }],
  ["terminal CR without LF", "secret", { ".gitignore": "secret\r" }],
  ["Git strips only one terminal CR", "secret", { ".gitignore": "secret\r\r\n" }],
  ["leading BOM", "secret", { ".gitignore": "\uFEFFsecret\n" }],
  ["BOM before comment", "#secret", { ".gitignore": "\uFEFF#secret\n" }],
  ["BOM before negation", "web/secret", { ".gitignore": "secret\n", "web/.gitignore": "\uFEFF!secret\n" }],
  ["interior BOM is literal", "secret", { ".gitignore": "\n\uFEFFsecret\n" }],
  ["NUL ends the Git pattern", "secret", { ".gitignore": "secret\0suffix\n" }],
] satisfies readonly (readonly [string, string, Readonly<Record<string, string>>])[];

test.each(cases)("agrees with git check-ignore: %s", async (_label, path, rules) => {
  const root = await mkdtemp(join(tmpdir(), "lando-git-ignore-"));
  try {
    const git = (...args: readonly string[]) =>
      Bun.spawnSync(["git", "-c", "core.ignorecase=false", ...args], {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          XDG_CONFIG_HOME: root,
        },
      });
    const initialized = git("init", "-q");
    if (initialized.exitCode !== 0) throw new Error(initialized.stderr.toString());
    const entries = Object.entries(rules);
    for (const [file, text] of entries) {
      const absolute = join(root, file);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, text);
    }
    const target = path.endsWith("/") ? path.slice(0, -1) : path;
    if (path.endsWith("/")) await mkdir(join(root, target), { recursive: true });
    const result = git("check-ignore", "--no-index", "--", target);
    if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(result.stderr.toString());

    const parsed = new Map(entries.map(([file, text]) => [file, parseIgnoreRules(text)]));
    expect(isIgnoredByRules(parsed, path)).toBe(result.exitCode === 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Git before 2.52 let this cross folders, so the host's Git cannot be the oracle.
test("double star after a literal name stays in one folder", () => {
  const rules = new Map([[".gitignore", parseIgnoreRules("aa**/x\n")]]);
  expect(isIgnoredByRules(rules, "aab/x")).toBe(true);
  expect(isIgnoredByRules(rules, "aa/b/x")).toBe(false);
});
