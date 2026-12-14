import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { formatLocalSourceLocator, parseLocalSourceLocator } from "../src/local-source-locator.ts";

describe("local/bare source locator syntax", () => {
  for (const name of ["node-postgres", "wordpress", "7", "demo-2"]) {
    test(`round-trips bare name ${name} without resolving it`, () => {
      const parsed = parseLocalSourceLocator(name);
      expect(parsed).toEqual({ kind: "bare", name });
      if (parsed === undefined) throw new Error("Expected a bare name");
      expect(formatLocalSourceLocator(parsed)).toBe(name);
      expect(parseLocalSourceLocator(formatLocalSourceLocator(parsed))).toEqual(parsed);
    });
  }

  for (const path of [
    "./demo",
    "../templates/demo",
    "/projects/demo",
    "~/templates/demo",
    "./My Project",
    "./demo/",
    resolve("demo"),
  ]) {
    test(`round-trips local path ${path} without expansion or normalization`, () => {
      const parsed = parseLocalSourceLocator(path);
      expect(parsed).toEqual({ kind: "local", path });
      if (parsed === undefined) throw new Error("Expected a local path");
      expect(formatLocalSourceLocator(parsed)).toBe(path);
      expect(parseLocalSourceLocator(formatLocalSourceLocator(parsed))).toEqual(parsed);
    });
  }

  for (const path of [".\\starter", "..\\starter", "templates\\foo", "~\\starter"]) {
    test(`classifies ${path} as local only on Windows, preserving its spelling`, () => {
      expect(parseLocalSourceLocator(path)).toEqual(
        process.platform === "win32" ? { kind: "local", path } : undefined,
      );
    });
  }

  for (const ref of [
    "owner/repo",
    "https://example.test/owner/repo",
    "https:\\example.test\\repo",
    "git@example.test:owner\\repo",
    "github:owner\\repo",
    "npm:scope\\package",
  ]) {
    test(`leaves ${ref} to the remaining locator grammars`, () => {
      expect(parseLocalSourceLocator(ref)).toBeUndefined();
    });
  }

  test("distinguishes a bare declaration from a local path with the same name", () => {
    expect(parseLocalSourceLocator("demo")).toEqual({ kind: "bare", name: "demo" });
    expect(parseLocalSourceLocator("./demo")).toEqual({ kind: "local", path: "./demo" });
  });

  test("leaves an ordinary unmatched spelling to the remaining grammar", () => {
    expect(parseLocalSourceLocator("Demo Project")).toBeUndefined();
  });
});
