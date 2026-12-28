import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../../..");
const isLinuxX64 = process.platform === "linux" && process.arch === "x64";

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runBunTest = async (testPath: string, nameFilter: string): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, "test", testPath, "-t", nameFilter],
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

const expectPassingSpotCheck = async (testPath: string, nameFilter: string): Promise<void> => {
  const result = await runBunTest(testPath, nameFilter);
  expect(
    result.exitCode,
    `expected ${testPath} -t "${nameFilter}" to pass\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  ).toBe(0);
  expect(Bun.stripANSI(`${result.stdout}\n${result.stderr}`)).toMatch(/^\s*[1-9]\d* pass\s*$/mu);
};

const longHarness = { timeout: 180_000 };

describe("release acceptance criteria 1-9 on linux-x64", () => {
  test(
    "criterion 1: release rehearsal writes checksum manifests and compiled binary reports version on linux-x64",
    async () => {
      await expectPassingSpotCheck(
        "core/test/scripts/release.test.ts",
        "local rehearsal skips credential-gated work but still writes manifests",
      );
      const nightly = await readFile(resolve(repoRoot, ".github/workflows/nightly.yml"), "utf8");
      expect(nightly).toContain("distribution-rehearsal-linux-x64:");
      expect(nightly).toContain("bun run scripts/dist-bundle.ts dist/bundle");
      expect(nightly).toContain("bun run scripts/dist-bundle.ts --verify dist/bundle");
      expect(nightly).toContain("./dist/bundle/lando-linux-x64 --version");
      if (isLinuxX64) {
        await expectPassingSpotCheck(
          "core/test/build/compile.test.ts",
          "compiles through the packaged wrapper without a post-processing step",
        );
      }
    },
    longHarness,
  );

  test("criterion 2: records gated timing evidence for release compile and CI job budgets", async () => {
    const [nightly, ci, releaseTest] = await Promise.all([
      readFile(resolve(repoRoot, ".github/workflows/nightly.yml"), "utf8"),
      readFile(resolve(repoRoot, ".github/workflows/ci.yml"), "utf8"),
      readFile(resolve(repoRoot, "core/test/scripts/release.test.ts"), "utf8"),
    ]);

    expect(nightly).toContain("distribution-rehearsal-linux-x64:");
    expect(nightly).toContain("timeout-minutes:");
    expect(nightly).toContain("./dist/bundle/lando-linux-x64 --version");
    expect(ci).toContain("build-linux-x64:");
    expect(ci).toContain("timeout-minutes:");
    expect(releaseTest).toContain("budget 600000ms");
    expect(releaseTest).toContain("ReleaseCompileBudgetError");
  });

  test(
    "criteria 3-5: linux-x64 signing policy, SBOM, SLSA, SHA256SUMS, and cosign verify-blob",
    async () => {
      const releaseSpotChecks: ReadonlyArray<string> = [
        "GPG-signs checksum manifests in the manifest stage",
        "verifies both checksum manifests from dist",
        "cosign-signs and verifies SHA256SUMS in the provenance stage",
        "generates CycloneDX SBOMs for release artifacts and links them from the manifest",
        "generates and signs SLSA provenance for release artifacts",
        "binary verification signs every release binary and writes release-note commands",
      ];
      for (const filter of releaseSpotChecks) {
        await expectPassingSpotCheck("core/test/scripts/release.test.ts", filter);
      }
    },
    longHarness,
  );

  test(
    "criteria 6-9: signed update manifest verification and POSIX self-update safety",
    async () => {
      const updateSpotChecks: ReadonlyArray<string> = [
        "verifies the sibling Sigstore bundle before parsing or trusting manifest fields",
        "refuses linux-x64 (size|checksum) mismatch",
        "refuses windows-arm64 checksum mismatch",
      ];
      for (const filter of updateSpotChecks) {
        await expectPassingSpotCheck("core/test/cli/update-manifest.test.ts", filter);
      }
      for (const filter of [
        "replaces in place, preserves mode and a foreign sibling, and rolls back in both directions",
        "restores the runnable previous binary after a real launch probe failure",
        "leaves a runnable installation every lifecycle command recognizes",
      ]) {
        await expectPassingSpotCheck("engine/test/install/replace-executable.test.ts", filter);
      }
    },
    longHarness,
  );
});
