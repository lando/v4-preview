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
