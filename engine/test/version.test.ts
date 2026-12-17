import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitRepositorySelectors } from "@lando/git/repository-request";

import {
  CORE_VERSION,
  isPlaceholderCoreVersion,
  normalizeDescribedVersion,
  readSourceDisplayVersion,
  sourceDisplayVersion,
} from "../src/version.ts";

const gitEnv = (): Record<string, string> => {
  const selectors: ReadonlySet<string> = new Set(gitRepositorySelectors.map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || selectors.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
};

const runGit = (cwd: string, args: readonly string[]): void => {
  const proc = Bun.spawnSync({
    cmd: ["git", ...args],
    cwd,
    env: gitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
};

describe("described version normalization", () => {
  test("treats 0.0.0 and 0.0.0 prereleases as placeholders", () => {
    expect(isPlaceholderCoreVersion("0.0.0")).toBe(true);
    expect(isPlaceholderCoreVersion("v0.0.0")).toBe(true);
    expect(isPlaceholderCoreVersion("0.0.0-dev")).toBe(true);
    expect(isPlaceholderCoreVersion("0.0.0+deadbeef")).toBe(true);
    expect(isPlaceholderCoreVersion("4.0.0-dev.821")).toBe(false);
  });

  test("normalizes git describe tags into a 4.x prerelease", () => {
    expect(normalizeDescribedVersion("v4.0.0-dev.821")).toBe("4.0.0-dev.821");
    expect(normalizeDescribedVersion("v4.0.0-dev.821-3-g2c29d89")).toBe("4.0.0-dev.821+3.g2c29d89");
    expect(normalizeDescribedVersion("v4.0.0-dev.821-3-g2c29d89-dirty")).toBe(
      "4.0.0-dev.821+3.g2c29d89.dirty",
    );
    expect(normalizeDescribedVersion("4.0.0-beta.1")).toBe("4.0.0-beta.1");
  });

  test("promotes a bare SHA to a 4.x dev build", () => {
    expect(normalizeDescribedVersion("2c29d89")).toBe("4.0.0-dev+2c29d89");
    expect(normalizeDescribedVersion("2c29d89-dirty")).toBe("4.0.0-dev+2c29d89.dirty");
  });

  test("returns undefined for an empty description", () => {
    expect(normalizeDescribedVersion("")).toBeUndefined();
    expect(normalizeDescribedVersion("   ")).toBeUndefined();
  });
});

describe("source display version", () => {
  test.each([
    ["v4.0.0-dev.1947-1-gf05116fff-dirty", "4.0.0-dev.1947+1.gf05116fff.dirty.source"],
    ["v4.0.0-dev.1947", "4.0.0-dev.1947+source"],
    ["f05116fff", "4.0.0-dev+f05116fff.source"],
  ])("normalizes git describe %s into a source-tagged bare version", (raw, expected) => {
    expect(sourceDisplayVersion(() => raw)).toBe(expected);
  });

  test("falls back to CORE_VERSION with source metadata when git describe fails or yields a placeholder", () => {
    expect(sourceDisplayVersion(() => undefined)).toBe(`${CORE_VERSION}+source`);
    expect(sourceDisplayVersion(() => "0.0.0-dev")).toBe(`${CORE_VERSION}+source`);
  });

  test("reads source identity only from a real Lando checkout root", async () => {
    const repo = await mkdtemp(join(tmpdir(), "lando-source-version-root-"));
    try {
      runGit(repo, ["init", "-q"]);
      runGit(repo, [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ]);
      runGit(repo, ["-c", "tag.gpgsign=false", "tag", "v1.2.3"]);

      const installedEngineSrc = join(repo, "node_modules", "@lando", "engine", "src");
      await mkdir(installedEngineSrc, { recursive: true });
      const installedRoot = resolve(installedEngineSrc, "../..");

      expect(readSourceDisplayVersion(installedRoot)).toBe(CORE_VERSION);
      expect(readSourceDisplayVersion(repo)).toBe("1.2.3+source");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("keeps source metadata when the root has .git but describe fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-source-version-broken-"));
    try {
      await mkdir(join(root, ".git"));
      expect(readSourceDisplayVersion(root)).toBe(`${CORE_VERSION}+source`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
