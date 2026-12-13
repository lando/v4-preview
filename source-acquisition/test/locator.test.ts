import { expect, test } from "bun:test";
import {
  gitCloneUrl,
  isGitSource,
  isLiteralGitRef,
  parseGitLocator,
  splitSourceRef,
} from "@lando/source-acquisition/locator";

const github = "https://github.com/acme/recipes.git";
const commit = "b".repeat(40);
for (const [input, expected] of [
  ["acme/recipes", { url: github }],
  ["github:acme/recipes@v2.1", { url: github, ref: "v2.1" }],
  ["acme/recipes/path/to/web@feature/one", { url: github, ref: "feature/one", subdir: "path/to/web" }],
  ["github:acme/recipes/.lando/web", { url: github, subdir: ".lando/web" }],
  [`git+https://github.com/acme/recipes.git@${commit}#web`, { url: github, ref: commit, subdir: "web" }],
  [
    "https://example.test/group/repo#recipes/php",
    { url: "https://example.test/group/repo", subdir: "recipes/php" },
  ],
  ["ssh://git@host:2222/repo.git", { url: "ssh://git@host:2222/repo.git" }],
  ["git+ssh://deploy@host/r@v1#php", { url: "ssh://deploy@host/r", ref: "v1", subdir: "php" }],
  [
    "git@host:org/repo.git@feature/one#web",
    { url: "git@host:org/repo.git", ref: "feature/one", subdir: "web" },
  ],
  ["deploy@git.example.test:team/recipe.git", { url: "deploy@git.example.test:team/recipe.git" }],
  [
    "deploy@git.example.test:team/recipe.git@feature/one",
    { url: "deploy@git.example.test:team/recipe.git", ref: "feature/one" },
  ],
  ["ssh://deploy@host/r", { url: "ssh://deploy@host/r" }],
  [
    "ssh://deploy@git.example.test/team/recipe.git@v1",
    { url: "ssh://deploy@git.example.test/team/recipe.git", ref: "v1" },
  ],
  ["git+file:///tmp/repo@main#child", { url: "file:///tmp/repo", ref: "main", subdir: "child" }],
  ["file:///C:/fixtures/recipes.git", { url: "file:///C:/fixtures/recipes.git" }],
  ["file:///tmp/my%20repo", { url: "file:///tmp/my%20repo" }],
  [
    "git+file:///C:/Users/RUNNER%7E1/AppData/Local/Temp/lando-scenario-git-install-consent-a1B2c3/repo@main#plugin",
    {
      url: "file:///C:/Users/RUNNER%7E1/AppData/Local/Temp/lando-scenario-git-install-consent-a1B2c3/repo",
      ref: "main",
      subdir: "plugin",
    },
  ],
  ["file:///C:/Users/RUNNER%7e1/repo", { url: "file:///C:/Users/RUNNER%7e1/repo" }],
] as const) {
  test(`parses Git coordinates for ${input}`, () => {
    expect(parseGitLocator(input)).toEqual(expected);
  });
}

test.each([
  "recipe",
  "./acme/recipes",
  "../acme/recipes",
  "~/acme/recipes",
  "/acme/recipes",
  "file:./acme/recipes",
  "file:/tmp/plugin",
  "file://host/repo",
  "file:///C:/fixtures/team%2Frepo",
  "file:///C:/fixtures/%2E%2E/repo",
  "@scope/pkg",
  "@scope/pkg@1.0.0",
  "npm:@scope/pkg",
  "plugin:acme/recipes",
  "archive:https://example.test/repo.tar.gz",
  "https://example.test/repo.tgz",
  "ext::command",
  "--upload-pack=command/repo",
  "github:owner",
  "github:/acme/recipes",
  "acme//recipes",
  "acme/..",
  "acme/recipes@",
  "acme/recipes@--option",
  "acme/recipes@a..b",
  "acme/recipes@main@v2",
  "acme/recipes/path#other",
  "acme/recipes/../other",
  "acme/recipes/a//b",
  "acme/recipes/a/./b",
  "https://user@host/r.git@v1",
  "git+http://user:password@host/r.git",
  "https://@host/r.git",
  "ssh://user:password@host/r.git",
  "ssh://user:@host/r.git",
  "ssh://@host/r.git",
  "ssh://deploy@other@host/r.git",
  "git://token@host/r.git",
  "ssh://user%3apassword@host/r.git",
  "ssh://git@-host/r.git",
  "git@-host:r.git",
  "git@host:-option",
  "git@host:",
  "https:///host/r.git",
  "https://host",
  "https://host/a/../r.git",
  "https://host/a/%2E%2E/r.git",
  "https://host/team%7E1/r.git",
  "https://host/team%20one/r.git",
  "https://host/r.git?token=value",
  "https://host/r.git@",
  "https://host/r.git@v1..v2#child",
  "https://host/r.git#",
  "https://host/r.git#foo#bar",
  "https://host/r.git#child@v2",
  "https://host/r.git#/absolute",
  "https://host/r.git#C:/drive",
  "https://host/r.git#..\\parent",
  "https://host/r.git#%2e%2e/parent",
  "https://host/r.git#CON.txt",
  "https://host/r.git#foo\u0000bar",
])("rejects unsafe or non-Git locator %s", (input) => {
  expect(parseGitLocator(input)).toBeUndefined();
});

for (const [raw, value, ref] of [
  ["git@host:repo@main", "git@host:repo", "main"],
  ["git@host:repo", "git@host:repo", undefined],
  ["https://user@host/repo@v1", "https://user@host/repo", "v1"],
  ["ssh://git@host", "ssh://git@host", undefined],
  ["@scope/package@1.0.0", "@scope/package", "1.0.0"],
  ["github:owner/repo@feature/topic", "github:owner/repo", "feature/topic"],
] as const) {
  test(`splits ${raw} without confusing authority credentials`, () => {
    // Given / When
    const parsed = splitSourceRef(raw);
    // Then
    expect(parsed.value).toBe(value);
    expect(parsed.ref).toBe(ref);
  });
}
for (const ref of ["main", "refs/tags/v1", "a".repeat(40), "feature/topic"]) {
  test(`accepts literal ref ${ref}`, () => {
    // Given / When / Then
    expect(isLiteralGitRef(ref)).toBe(true);
  });
}
for (const ref of ["--upload-pack=evil", "+main", "a..b", "a.lock", "@{x}", "a b", ".hidden", "a/"]) {
  test(`rejects unsafe ref ${ref}`, () => {
    // Given / When / Then
    expect(isLiteralGitRef(ref)).toBe(false);
  });
}
for (const [source, url] of [
  ["github:owner/repo", "https://github.com/owner/repo.git"],
  ["git+ssh://git@host/repo", "ssh://git@host/repo"],
  ["git+https://host/repo", "https://host/repo"],
  ["git@host:repo", "git@host:repo"],
] as const) {
  test(`classifies and converts ${source}`, () => {
    // Given / When / Then
    expect(isGitSource(source)).toBe(true);
    expect(gitCloneUrl(source)).toBe(url);
    expect(isGitSource("./local.yml")).toBe(false);
  });
}
