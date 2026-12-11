import { expect, test } from "bun:test";
import { makeExclusionMatcher } from "../src/exclusion-matcher.ts";

test.each([
  ["*.log", "build/debug.log", false, "*.log"],
  ["log?.txt", "build/log1.txt", false, "log?.txt"],
  ["[ab].log", "build/a.log", false, "[ab].log"],
  ["{a,b}.log", "build/b.log", false, "{a,b}.log"],
  ["/build", "build/out.js", false, "/build"],
  ["/build", "app/build/out.js", false, undefined],
  ["/dist/", "dist", false, undefined],
  ["/dist/", "dist", true, "/dist/"],
  ["/dist/", "app/dist/out.js", false, undefined],
  ["./cache", "cache/item.js", false, "./cache"],
  ["./cache", "app/cache/item.js", false, undefined],
  ["./cache/*/", "cache/build/output", false, "./cache/*/"],
  ["./cache/*/", "app/cache/build/output", false, undefined],
  [".DS_Store", "app/assets/.DS_Store", false, ".DS_Store"],
  ["prepare/", "app/prepare", false, undefined],
  ["prepare/", "app/prepare", true, "prepare/"],
  [".git/", "app/.git", false, ".git/"],
] as const)("matches %s against %s (directory: %j)", (pattern, path, directory, expected) => {
  expect(makeExclusionMatcher([pattern])(path, directory)).toBe(expected);
});

// Lando owns this grammar so a Bun upgrade cannot change which paths a pattern excludes.
test.each([
  // `*` matches within one path segment.
  ["/build/*.log", "build/debug.log", true],
  ["/build/*.log", "build/sub/debug.log", false],
  // `**` matches any number of segments, including none.
  ["/build/**/out.js", "build/out.js", true],
  ["/build/**/out.js", "build/a/b/out.js", true],
  ["**/cache", "a/b/cache", true],
  // `?` matches one character, never a slash.
  ["log?.txt", "log1.txt", true],
  ["log?.txt", "log12.txt", false],
  ["/a?b", "a/b", false],
  // Character classes, ranges, negation, and a leading `]` member.
  ["[a-c].log", "b.log", true],
  ["[a-c].log", "d.log", false],
  ["[!a].log", "b.log", true],
  ["[!a].log", "a.log", false],
  ["[^a].log", "b.log", true],
  ["[^a].log", "a.log", false],
  ["[]a].log", "].log", true],
  // `{a,b}` alternatives, nested groups, and a range-shaped alternative that stays literal.
  ["{a,b}.log", "c.log", false],
  ["{a,{b,c}}.log", "c.log", true],
  ["{1..3,x}.log", "1..3.log", true],
  ["{1..3,x}.log", "2.log", false],
  // Extglob characters match themselves (#3359).
  ["*(1).txt", "copy(1).txt", true],
  ["*(1).txt", "1.txt", false],
  ["@(a|b).log", "@(a|b).log", true],
  ["@(a|b).log", "a.log", false],
  ["*(a|b).log", "x(a|b).log", true],
  ["*(a|b).log", "a.log", false],
  ["+(a).log", "+(a).log", true],
  ["+(a).log", "a.log", false],
  ["?(a).log", "x(a).log", true],
  ["?(a).log", "a.log", false],
  // A brace group without a comma, including a range, matches itself.
  ["shard-{1..3}.json", "shard-{1..3}.json", true],
  ["shard-{1..3}.json", "shard-2.json", false],
  ["{a}.log", "{a}.log", true],
  ["{a}.log", "a.log", false],
  // `!` after the first character, commas outside a group, and unclosed brackets are literal.
  ["report!.txt", "report!.txt", true],
  ["/!draft", "!draft", true],
  ["/!draft", "other", false],
  ["a,b", "a,b", true],
  ["a[b*", "a[bc", true],
  ["{a,b*", "{a,bc", true],
  ["{a,b*", "a", false],
  // Backslash is an ordinary character, never an escape.
  ["a\\b.txt", "a\\b.txt", true],
  ["\\*.log", "\\x.log", true],
  ["\\*.log", "x.log", false],
  ["[\\]x", "\\x", true],
  ["a\\*", "a\\", true],
] as const)("%s excludes %s: %j", (pattern, path, excluded) => {
  expect(makeExclusionMatcher([pattern])(path, false)).toBe(excluded ? pattern : undefined);
});
