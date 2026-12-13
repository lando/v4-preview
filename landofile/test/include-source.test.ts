import { describe, expect, test } from "bun:test";
import { classify, parseGitInclude, parseNpmInclude } from "../src/include-source.ts";

describe("remote include source parsing", () => {
  for (const [source, cloneUrl, ref] of [
    ["git@github.com:acme/r.git", "git@github.com:acme/r.git", undefined],
    ["git@github.com:acme/r.git@v1", "git@github.com:acme/r.git", "v1"],
    ["https://user@host/r.git@v1", "https://user@host/r.git", "v1"],
    ["https://user@host/r.git", "https://user@host/r.git", undefined],
    ["git+https://host/r.git@v1", "https://host/r.git", "v1"],
    ["git+ssh://git@host/r.git@v1", "ssh://git@host/r.git", "v1"],
    ["ssh://git@host/r.git", "ssh://git@host/r.git", undefined],
  ] as const) {
    test(`parses ${source} without treating authority userinfo as a ref`, () => {
      // Given
      const entry = { source, path: "fragments\\php.yml" };
      // When
      const parsed = parseGitInclude(entry);
      // Then
      expect(classify(source)).toBe("git");
      expect(parsed).toMatchObject({ cloneUrl, path: "fragments/php.yml" });
      expect(parsed.ref).toBe(ref);
      expect(parsed.sourceId).toEndWith("/fragments/php.yml");
    });
  }
  for (const ref of [
    "-main",
    "/main",
    "+main",
    "a..b",
    "x:y",
    "@{",
    "foo.lock",
    ".main",
    "a/.b",
    "a//b",
    "a/",
    "@",
    "a b",
    "a\\b",
    "a~b",
    "a^b",
    "a?b",
    "a*b",
    "a[b",
    "a.",
  ]) {
    test(`rejects invalid ref ${ref}`, () => {
      // Given
      const entry = { source: "github:acme/r", path: "php.yml", version: ref };
      // When / Then
      expect(() => parseGitInclude(entry)).toThrow(
        expect.objectContaining({ _tag: "LandofileIncludeError", kind: "source-unresolved" }),
      );
    });
  }
  test("explicit path and version override inline values before validation", () => {
    // Given
    const entry = { source: "npm:@acme/fragments/../old.yml@latest", path: "a\\web.yml", version: "next" };
    // When
    const parsed = parseNpmInclude(entry);
    // Then
    expect(parsed).toEqual({
      sourceId: "npm:@acme/fragments/a/web.yml",
      packageSpec: "@acme/fragments@next",
      packageName: "@acme/fragments",
      requestedVersion: "next",
      path: "a/web.yml",
    });
    expect(
      parseGitInclude({ source: "github:acme/r/old.yml@a..b", path: "php.yml", version: "v2" }),
    ).toMatchObject({
      sourceId: "github:acme/r/php.yml",
      ref: "v2",
    });
  });

  test("separates the GitHub repository from a nested fragment and a branch containing a slash", () => {
    expect(parseGitInclude({ source: "github:acme/r/base/./php.yml@topic/one" })).toEqual({
      cloneUrl: "https://github.com/acme/r.git",
      sourceId: "github:acme/r/base/php.yml",
      path: "base/php.yml",
      ref: "topic/one",
    });
  });

  for (const name of ["fragments", "@acme/fragments"]) {
    test(`separates npm package ${name} from the fragment before the version`, () => {
      expect(parseNpmInclude({ source: `npm:${name}/base/php.yml@next` })).toEqual({
        packageName: name,
        packageSpec: `${name}@next`,
        requestedVersion: "next",
        sourceId: `npm:${name}/base/php.yml`,
        path: "base/php.yml",
      });
    });
  }

  test("rejects missing or escaping fragments before ref validation", () => {
    const invalid = expect.objectContaining({ _tag: "LandofileIncludeError", kind: "subpath-invalid" });
    expect(() => parseGitInclude({ source: "github:acme/r@a..b" })).toThrow(invalid);
    expect(() => parseGitInclude({ source: "git+ssh://git@example.test/team/r.git" })).toThrow(invalid);
    expect(() => parseNpmInclude({ source: "npm:@acme/fragments@next" })).toThrow(invalid);
    expect(() => parseNpmInclude({ source: "npm:fragments/../outside.yml" })).toThrow(invalid);
  });
});
