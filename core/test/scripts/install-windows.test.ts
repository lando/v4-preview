import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFile, copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";
import {
  type InstallerArtifact,
  type InstallerFixture,
  runPowerShell,
  withInstallerFixture,
} from "./fixtures/installer.ts";

const powershell = "powershell.exe";

const amd64Artifact = "lando-windows-x64.exe";
const arm64Artifact = "lando-windows-arm64.exe";
const hostArtifact = process.arch === "arm64" ? arm64Artifact : amd64Artifact;

const runInstaller = (fixture: InstallerFixture, env: NodeJS.ProcessEnv, shell = powershell) =>
  runPowerShell("& $env:FIXTURE_INSTALLER", fixture, env, shell);

/** Runs the installer on a machine whose registry names `arch`, whatever the process itself reports. */
const runInstallerOnMachine = (fixture: InstallerFixture, arch: string) =>
  runPowerShell(
    "function Get-ItemProperty { @{ PROCESSOR_ARCHITECTURE = $env:FIXTURE_MACHINE_ARCH } }; & $env:FIXTURE_INSTALLER",
    fixture,
    { FIXTURE_MACHINE_ARCH: arch },
  );

class StandInBuildError extends Error {
  override readonly name = "StandInBuildError";
}

describe.skipIf(process.platform !== "win32")("Windows release bootstrap", () => {
  let buildRoot: string | undefined;
  let standIn = "";

  beforeAll(async () => {
    buildRoot = await mkdtemp(join(tmpdir(), "lando-bootstrap-standin-"));
    const source = join(buildRoot, "stand-in.ts");
    standIn = join(buildRoot, "stand-in.exe");
    await writeFile(
      source,
      `import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [command, ...args] = process.argv.slice(2);
appendFileSync(process.env.FIXTURE_CALLS, [process.execPath, command, ...args].join("\\0") + "\\0\\n");
switch (command) {
  case "meta:install": {
    const status = Number(process.env.FIXTURE_INSTALL_STATUS);
    if (status !== 0) process.exit(status);
    const dir = args[0] === "--dir" ? args[1] : process.env.FIXTURE_DEFAULT_DIR;
    mkdirSync(dir, { recursive: true });
    copyFileSync(process.execPath, join(dir, "lando.exe"));
    writeFileSync(process.env.FIXTURE_INSTALLED_DIR, dir);
    break;
  }
  case "shellenv": {
    if (args[0] !== "--shell=powershell") process.exit(64);
    const dir = readFileSync(process.env.FIXTURE_INSTALLED_DIR, "utf8").replaceAll("'", "''");
    console.log("$env:PATH = '" + dir + ";' + $env:PATH");
    console.log(process.env.FIXTURE_SHELLENV ?? "");
    break;
  }
  case "setup": process.exit(Number(process.env.FIXTURE_SETUP_STATUS));
  case "--version": break;
  default: process.exit(64);
}
`,
    );
    const proc = Bun.spawn([process.execPath, "build", "--compile", source, "--outfile", standIn], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new StandInBuildError(stderr);
  }, 60_000);
  afterAll(async () => {
    if (buildRoot !== undefined) await removeFixtureRoot(buildRoot);
  });

  const stageMirror = (fixture: InstallerFixture, artifact: InstallerArtifact = hostArtifact) =>
    copyFile(standIn, fixture.artifactPath(artifact));

  test.each([
    ["AMD64", amd64Artifact],
    ["ARM64", arm64Artifact],
  ] as const)(
    "selects the verified Windows binary for an %s machine",
    async (arch, artifact) => {
      await withInstallerFixture(async (fixture) => {
        await stageMirror(fixture, artifact);
        await fixture.render();

        const result = await runInstallerOnMachine(fixture, arch);

        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stdout).toContain(`Downloading Lando 4.0.0-dev.123 for ${artifact.slice(6, -4)}...`);
        expect((await fixture.calls()).map(([, ...args]) => args)).toEqual([
          ["meta:install"],
          ["shellenv", "--shell=powershell"],
        ]);
        expect(await fixture.leftovers()).toEqual([]);
      });
    },
    25_000,
  );

  test("refuses unsupported Windows architecture without running the binary", async () => {
    await withInstallerFixture(async (fixture) => {
      await stageMirror(fixture);
      await fixture.render();

      const result = await runInstallerOnMachine(fixture, "x86");

      expect(result.exitCode).not.toBe(0);
      expect(await fixture.calls()).toEqual([]);
      expect(await fixture.leftovers()).toEqual([]);
    });
  }, 25_000);

  test.each(["mismatched", "truncated"] as const)(
    "%s executable bytes never run",
    async (kind) => {
      await withInstallerFixture(async (fixture) => {
        if (kind === "truncated") {
          await stageMirror(fixture);
          await appendFile(fixture.artifactPath(hostArtifact), "release binary trailer");
        }
        await fixture.render();
        await stageMirror(fixture);

        const result = await runInstaller(fixture, { LANDO_INSTALL_RUN_SETUP: "1" });

        expect(result.exitCode).not.toBe(0);
        expect(await fixture.calls()).toEqual([]);
        expect(await fixture.leftovers()).toEqual([]);
      });
    },
    25_000,
  );

  test.each([...new Set([powershell, Bun.which("pwsh") ?? powershell])])(
    "%s preserves the quoted directory and runs setup from the installed copy",
    async (shell) => {
      await withInstallerFixture(async (fixture) => {
        await stageMirror(fixture);
        await fixture.render();
        const dir = `${join(fixture.workspace, "bin $cash & café")}\\`;

        const result = await runInstaller(
          fixture,
          {
            LANDO_INSTALL_DIR: dir,
            LANDO_INSTALL_ALLOW_DOWNGRADE: "1",
            LANDO_INSTALL_RUN_SETUP: "1",
            LANDO_INSTALL_NONINTERACTIVE: "1",
          },
          shell,
        );

        expect(result.exitCode, result.stderr).toBe(0);
        const calls = await fixture.calls();
        const staged = calls[0]?.[0] ?? "";
        expect(isAbsolute(staged)).toBe(true);
        expect(relative(fixture.temp, staged)).not.toMatch(/^\.\./u);
        expect(calls).toEqual([
          [staged, "meta:install", "--dir", dir, "--allow-downgrade"],
          [staged, "shellenv", "--shell=powershell"],
          [join(dir, "lando.exe"), "setup", "--yes"],
        ]);
        expect(await fixture.leftovers()).toEqual([]);
      });
    },
    25_000,
  );

  test("activates lando in the same PowerShell session even when setup is skipped", async () => {
    await withInstallerFixture(async (fixture) => {
      await stageMirror(fixture);
      await fixture.render();

      const result = await runPowerShell(
        "Get-Content -Raw -LiteralPath $env:FIXTURE_INSTALLER | iex; lando --version; exit $LASTEXITCODE",
        fixture,
        { LANDO_INSTALL_SKIP_SETUP: "1", LANDO_INSTALL_RUN_SETUP: "1" },
      );

      expect(result.exitCode, result.stderr).toBe(0);
      const calls = await fixture.calls();
      expect(calls.map(([, command]) => command)).toEqual(["meta:install", "shellenv", "--version"]);
      expect(calls.at(-1)?.[0]).toBe(join(fixture.workspace, "default bin", "lando.exe"));
      expect(await fixture.leftovers()).toEqual([]);
    });
  }, 25_000);

  test("rejects an incomplete script passed to Invoke-Expression without running the binary", async () => {
    await withInstallerFixture(async (fixture) => {
      await stageMirror(fixture);
      await fixture.render();
      const script = (await readFile(fixture.windows, "utf8")).trimEnd();
      await writeFile(fixture.windows, script.slice(0, -1));

      const result = await runPowerShell(
        "Get-Content -Raw -LiteralPath $env:FIXTURE_INSTALLER | iex",
        fixture,
        {},
      );

      expect(result.exitCode).not.toBe(0);
      expect(await fixture.calls()).toEqual([]);
      expect(await fixture.leftovers()).toEqual([]);
    });
  }, 25_000);

  test.each([
    ["install", "23", "0", ["meta:install"]],
    ["setup", "0", "37", ["meta:install", "shellenv", "setup"]],
  ] as const)(
    "%s failure throws to the caller and cleans staging",
    async (_, install, setup, commands) => {
      await withInstallerFixture(async (fixture) => {
        await stageMirror(fixture);
        await fixture.render();
        const result = await runPowerShell(
          "try { & $env:FIXTURE_INSTALLER; exit 0 } catch { exit 71 }",
          fixture,
          { FIXTURE_INSTALL_STATUS: install, FIXTURE_SETUP_STATUS: setup, LANDO_INSTALL_RUN_SETUP: "1" },
        );

        expect(result.exitCode, result.stderr).toBe(71);
        expect((await fixture.calls()).map(([, command]) => command)).toEqual([...commands]);
        expect(await fixture.leftovers()).toEqual([]);
      });
    },
    25_000,
  );

  // Shell activation runs inside the installer, so this holds the real download open like a virus scan does.
  const holdDownload = "$global:held = [IO.File]::OpenRead($binary)";

  test("retries while Windows still holds the download open", async () => {
    await withInstallerFixture(async (fixture) => {
      await stageMirror(fixture);
      await fixture.render();

      const result = await runPowerShell(
        // Still waits: Windows can be scanning the same file when the test lets go of it.
        "function Start-Sleep { $global:held.Dispose(); Microsoft.PowerShell.Utility\\Start-Sleep @args }; & $env:FIXTURE_INSTALLER",
        fixture,
        { FIXTURE_SHELLENV: holdDownload, LANDO_INSTALL_SKIP_SETUP: "1" },
      );

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("Could not delete");
      expect(await fixture.leftovers()).toEqual([]);
    });
  }, 25_000);

  test.each([
    ["a finished install", "0", { LANDO_INSTALL_SKIP_SETUP: "1" }, "installed"],
    ["the setup error", "37", { LANDO_INSTALL_RUN_SETUP: "1" }, "setup failed (exit 37)"],
  ] as const)(
    "a download that stays open keeps %s",
    async (_, setup, options, outcome) => {
      await withInstallerFixture(async (fixture) => {
        await stageMirror(fixture);
        await fixture.render();

        const result = await runPowerShell(
          "function Start-Sleep {}; try { & $env:FIXTURE_INSTALLER; 'installed' } catch { $_.Exception.Message }",
          fixture,
          { FIXTURE_SHELLENV: holdDownload, FIXTURE_SETUP_STATUS: setup, ...options },
        );

        expect(result.stdout).toContain(outcome);
        expect(result.stdout).toContain("Could not delete the temporary download.");
        expect(await fixture.leftovers()).toHaveLength(1);
      });
    },
    25_000,
  );
});
