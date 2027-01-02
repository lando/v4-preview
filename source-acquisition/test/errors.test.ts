import { describe, expect, test } from "bun:test";
import { DownloadFetchError, RecipeSourceError } from "@lando/sdk/errors";
import { SourceAcquisitionError, acquisitionError, displaySource } from "../src/errors.ts";

describe("displaySource", () => {
  test("strips credentials query and hash from URLs", () => {
    expect(displaySource("clone https://user:p@ss@github.com/org/repo.git?token=1#frag failed")).toBe(
      "clone https://github.com/org/repo.git failed",
    );
  });

  test("strips credentials when username or password contains quotes, `@`, or `<` (#2997)", () => {
    expect(displaySource("https://deploy:s3cr'et@files.example.test/recipe.tgz")).toBe(
      "https://files.example.test/recipe.tgz",
    );
    expect(displaySource('https://deploy:s3cr"et@files.example.test/recipe.tgz')).toBe(
      "https://files.example.test/recipe.tgz",
    );
    expect(displaySource("https://deploy:s3cr<et@files.example.test/recipe.tgz")).toBe(
      "https://files.example.test/recipe.tgz",
    );
    expect(displaySource("https://deploy:s3cr<@et@files.example.test/recipe.tgz?sig=a@b#frag")).toBe(
      "https://files.example.test/recipe.tgz",
    );
    expect(
      displaySource("fatal: unable to access 'https://deploy:s3cr'et@files.example.test/repo.git?x=1': 403"),
    ).toBe("fatal: unable to access 'https://files.example.test/repo.git': 403");
    expect(displaySource('fetch "https://deploy:s3cr\'et@files.example.test/recipe.tgz?x=1".')).toBe(
      'fetch "https://files.example.test/recipe.tgz".',
    );
    expect(displaySource("Failed fetching https://deploy:s3cr'et@files.example.test/recipe.tgz.")).toBe(
      "Failed fetching https://files.example.test/recipe.tgz.",
    );
    expect(displaySource("Failed fetching https://deploy:s3cr'et@files.example.test, retry later.")).toBe(
      "Failed fetching https://files.example.test, retry later.",
    );
    expect(displaySource("https://user:pass@files.example.test?next=a/b")).toBe("https://files.example.test");
    expect(displaySource("http://user:pass@[::1]")).toBe("http://[::1]");
    expect(displaySource("[see http://user:pass@[::1]?token=s]")).toBe("[see http://[::1]]");
  });

  test.each([
    ["//deploy:s3cr3t@github.com/acme/tool.git", "//github.com/acme/tool.git"],
    ["//s3cr3t@github.com/acme/tool.git?token=s3cr3t#s3cr3t", "//github.com/acme/tool.git"],
    ["//deploy:ab/s3cr3t@github.com/acme/tool.git", "//github.com/acme/tool.git"],
    ["clone '//deploy:s3cr3t@github.com/tool.git' failed", "clone '//github.com/tool.git' failed"],
    ["\\\\deploy:s3cr3t@host\\share\\repo", "\\\\host\\share\\repo"],
    ["deploy:s3cr3t@github.com:acme/tool.git", "github.com:acme/tool.git"],
    ["deploy:ab/s3cr3t+x=@github.com:acme/tool.git", "github.com:acme/tool.git"],
    ["deploy:s3cr3t@x@[::1]:acme/tool.git", "[::1]:acme/tool.git"],
    [
      "fatal: 'deploy:s3cr3t@github.com:acme/tool.git' does not appear",
      "fatal: 'github.com:acme/tool.git' does not appear",
    ],
  ])("strips credentials from the locator form in %s", (input, expected) => {
    expect(displaySource(input)).toBe(expected);
  });

  test.each([
    "git@github.com:acme/tool.git",
    "git@github.com:acme/tool@v1.git",
    "\\\\server\\share\\repo#1",
    "/home/me/repo@v1",
    "node:22@sha256:0123456789abcdef",
    "Error: fetch failed at 12:30",
  ])("leaves %s unchanged", (input) => {
    expect(displaySource(input)).toBe(input);
  });
});

describe("acquisitionError", () => {
  test("typed transport kinds take precedence over auth-looking messages", () => {
    const error = acquisitionError(
      "fetch-failed",
      "https://user:secret@example.test/repo.git",
      Object.assign(new Error("permission denied (publickey) while reading package-not-found metadata"), {
        kind: "package-not-found",
      }),
    );
    expect(error.kind).toBe("not-found");
    expect(error.source).toBe("https://example.test/repo.git");
    expect(error.message).not.toContain("secret");
  });

  test("auth only matches precise git signatures against URL-stripped text", () => {
    const auth = acquisitionError(
      "fetch-failed",
      "git@example.test:org/repo.git",
      "Permission denied (publickey)",
    );
    expect(auth.kind).toBe("auth");

    const notAuth = acquisitionError(
      "fetch-failed",
      "https://registry.npmjs.org/@scope/pkg",
      "GET https://user:token@registry.npmjs.org/v1/auth/token failed with 500",
    );
    expect(notAuth.kind).toBe("fetch-failed");
    expect(notAuth.message).not.toContain("user:");
    expect(notAuth.message).toContain("https://registry.npmjs.org/v1/auth/token");
  });

  test("preserves download and metadata phases from typed causes", () => {
    const download = acquisitionError(
      "fetch-failed",
      "@acme/pkg",
      Object.assign(new Error("Could not download npm tarball"), { kind: "download-failed" }),
    );
    expect(download.kind).toBe("fetch-failed");
    expect(download.phase).toBe("download");

    const metadata = acquisitionError(
      "fetch-failed",
      "@acme/pkg",
      Object.assign(new Error("Could not fetch npm metadata"), { kind: "registry-failed" }),
    );
    expect(metadata.kind).toBe("fetch-failed");
    expect(metadata.phase).toBe("metadata");
  });

  test("re-wraps SourceAcquisitionError with displaySource only", () => {
    const original = new SourceAcquisitionError({
      kind: "auth",
      source: "https://user:pw@git.example/x.git",
      message: "Permission denied (publickey) for https://user:pw@git.example/x.git",
      remediation: "Use a credential helper.",
    });
    const wrapped = acquisitionError("fetch-failed", "ignored", original);
    expect(wrapped.kind).toBe("auth");
    expect(wrapped.source).toBe("https://git.example/x.git");
    expect(wrapped.message).not.toContain("pw");
  });

  test("preserves retryAfterMs and DownloadFetchError cause across acquisition wrapping", () => {
    const downloadError = new DownloadFetchError({
      message: "Couldn't download pkg.tgz from https://registry.example: HTTP 429.",
      urlOrigin: "https://registry.example",
      reason: "http-status",
      status: 429,
      retryAfterMs: 120_000,
      attempts: 1,
      remediation: "The origin asked Lando to wait 2 minutes before retrying; wait at least that long.",
    });
    const fromDownload = acquisitionError("fetch-failed", "https://registry.example/pkg.tgz", downloadError);
    expect(fromDownload.retryAfterMs).toBe(120_000);
    expect(fromDownload.cause).toBe(downloadError);

    const rewrapped = acquisitionError("fetch-failed", "ignored", fromDownload);
    expect(rewrapped.retryAfterMs).toBe(120_000);
    expect(rewrapped.cause).toBe(downloadError);

    const fromRecipe = acquisitionError(
      "fetch-failed",
      "@acme/pkg",
      new RecipeSourceError({
        message: 'npm registry https://registry.example returned HTTP 429 for "@acme/pkg".',
        source: "@acme/pkg",
        kind: "registry-failed",
        remediation: "The origin asked Lando to wait 2 minutes before retrying; wait at least that long.",
        retryAfterMs: 120_000,
        cause: downloadError,
      }),
    );
    expect(fromRecipe.phase).toBe("metadata");
    expect(fromRecipe.retryAfterMs).toBe(120_000);
    expect(fromRecipe.cause).toBe(downloadError);
  });
});

test.each([
  "Authentication failed",
  "could not read Username",
  "could not read Password",
  "Permission denied (publickey,keyboard-interactive)",
  "terminal prompts disabled",
  "HTTP Basic: Access denied",
  "The requested URL returned error: 401",
  "The requested URL returned error: 403",
])("git auth signature: %s", (message) => {
  expect(acquisitionError("fetch-failed", "git", message).kind).toBe("auth");
});

test.each([
  "Could not resolve host: https://git.example/auth-service.git",
  "Permission denied reading /tmp/source",
  "Could not resolve host: https://publickey.example/source.git",
])("ordinary transport failure permits stale fallback: %s", (message) => {
  expect(acquisitionError("fetch-failed", "git", message).kind).toBe("fetch-failed");
});

test("typed fetch failure takes precedence over a git auth signature", () => {
  expect(
    acquisitionError(
      "fetch-failed",
      "git",
      Object.assign(new Error("Authentication failed"), {
        kind: "fetch-failed",
      }),
    ).kind,
  ).toBe("fetch-failed");
});
