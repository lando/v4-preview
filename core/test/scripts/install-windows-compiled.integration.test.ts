import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openStdioSession } from "../mcp/stdio-session.ts";
import { runBootstrap, runPowerShell, withInstallerFixture } from "./fixtures/installer.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test.skipIf(process.platform !== "win32" || suppliedBinary === undefined)(
  "Windows PowerShell installs and replaces a running Lando, preserves its ACL through rollback, and reinstalls after self-uninstall",
  async () => {
    if (suppliedBinary === undefined) throw new Error("Missing compiled CLI");
    const binary = resolve(suppliedBinary);
    await withInstallerFixture(async (fixture) => {
      const dir = join(fixture.workspace, "café O’Neil bin");
      const installed = join(dir, "lando.exe");
      const home = join(fixture.workspace, "home");
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      if (systemRoot === undefined) throw new Error("Missing Windows system directory");
      const system32 = join(systemRoot, "System32");
      const powershell = join(system32, "WindowsPowerShell", "v1.0");
      const env = {
        ...Object.fromEntries(
          Object.keys(fixture.env)
            .filter((key) => /^(?:LANDO_|GIT_CONFIG|PATH$)/iu.test(key))
            .map((key) => [key, undefined]),
        ),
        PATH: `${system32};${powershell}`,
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "Roaming"),
        LOCALAPPDATA: join(home, "Local"),
        XDG_CONFIG_HOME: join(home, "config"),
        GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        CAROOT: join(home, "mkcert"),
        LANDO_INSTALL_DIR: dir,
        LANDO_INSTALL_SKIP_SETUP: "1",
        LANDO_USER_DATA_ROOT: join(fixture.workspace, "data"),
        LANDO_USER_CACHE_ROOT: join(fixture.workspace, "cache"),
        LANDO_USER_CONF_ROOT: join(fixture.workspace, "config"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(fixture.workspace, "system-plugins"),
        FIXTURE_EXE: installed,
        BUN_BE_BUN: undefined,
      };
      const succeed = async (running: ReturnType<typeof runBootstrap>) => {
        const result = await running;
        expect(result.exitCode, `${result.stderr}\n${result.stdout}`).toBe(0);
        return result.stdout.trim();
      };
      // Defender scans every new copy of the real executable, so one install can take 16 seconds on ARM64.
      const timeout = 60_000;
      const run = (cmd: string[]) => succeed(runBootstrap(cmd, fixture, env, timeout));
      const ps = (script: string) =>
        succeed(
          runPowerShell(
            `$ErrorActionPreference = 'Stop'; ${script}`,
            fixture,
            env,
            "powershell.exe",
            timeout,
          ),
        );
      const install = () =>
        ps(`
          Get-Content -Raw -Encoding UTF8 -LiteralPath $env:FIXTURE_INSTALLER | Invoke-Expression
          $exe = (Get-Command lando.exe -CommandType Application | Select-Object -First 1).Source
          if ($exe -ne $env:FIXTURE_EXE) { throw ('PATH resolved the wrong Lando: ' + $exe) }
          & $exe --version
          exit $LASTEXITCODE
        `);
      const artifact = fixture.artifactPath(
        process.arch === "arm64" ? "lando-windows-arm64.exe" : "lando-windows-x64.exe",
      );
      const version = await run([binary, "--version"]);
      const payload = await readFile(binary);
      const originalDigest = sha256(payload);
      await writeFile(artifact, payload);
      await fixture.render(version);
      expect((await install()).split(/\r?\n/u).at(-1)).toBe(version);
      expect(sha256(await readFile(installed))).toBe(originalDigest);

      const readAcl = "(Get-Acl -LiteralPath $env:FIXTURE_EXE).GetSecurityDescriptorSddlForm('Access')";
      const originalAcl = await ps(readAcl);
      const customAcl = await ps(`
        $acl = Get-Acl -LiteralPath $env:FIXTURE_EXE
        $acl.SetAccessRuleProtection($true, $true)
        $guests = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-546')
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($guests, 'ReadPermissions', 'Allow'))
        Set-Acl -LiteralPath $env:FIXTURE_EXE -AclObject $acl
        ${readAcl}
      `);
      expect(customAcl).not.toBe(originalAcl);

      // Vary the unsigned CI fixture's COFF timestamp, not its code or embedded Bun payload.
      const pe = payload.readUInt32LE(0x3c);
      expect(payload.toString("ascii", pe, pe + 4)).toBe("PE\0\0");
      const timestamp = pe + 8;
      payload.writeUInt32LE((payload.readUInt32LE(timestamp) ^ 1) >>> 0, timestamp);
      const replacementDigest = sha256(payload);
      await writeFile(artifact, payload);
      await fixture.render(version);

      const old = openStdioSession({
        command: [installed, "mcp"],
        cwd: fixture.workspace,
        env: { ...fixture.env, ...env },
      });
      try {
        expect(await old.initialize()).toHaveProperty("result");
        expect((await install()).split(/\r?\n/u).at(-1)).toBe(version);
        expect(sha256(await readFile(installed))).toBe(replacementDigest);
        expect(await ps(readAcl)).toBe(customAcl);
        expect(await old.request("tools/list")).toHaveProperty("result");
        const { exit, stderr } = await old.finish();
        expect(exit, stderr).toBe(0);
      } finally {
        old.child.kill();
        await old.child.exited;
      }

      await run([binary, "update", "--rollback"]);
      expect(sha256(await readFile(installed))).toBe(originalDigest);
      expect(await run([installed, "--version"])).toBe(version);
      expect(await ps(readAcl)).toBe(customAcl);
      expect(await fixture.leftovers()).toEqual([]);

      const record = join(env.LANDO_USER_DATA_ROOT, "install", "record.json");
      const markers = [
        env.LANDO_USER_DATA_ROOT,
        join(env.LANDO_USER_DATA_ROOT, "bin"),
        env.LANDO_USER_CACHE_ROOT,
        env.LANDO_USER_CONF_ROOT,
        dir,
      ];
      for (const root of markers) {
        await mkdir(root, { recursive: true });
        await writeFile(join(root, "unrelated.txt"), root);
      }

      // Purge can reach shared engines through Windows named pipes despite private filesystem roots.
      const uninstalled: unknown = JSON.parse(
        await run([installed, "uninstall", "--keep-data", "--yes", "--format=json"]),
      );
      expect(uninstalled).toMatchObject({
        ok: true,
        result: {
          mode: "keep-data",
          failed: false,
          refused: false,
          dryRun: false,
          steps: expect.arrayContaining([
            expect.objectContaining({ id: "installed-binary", outcome: "completed" }),
            expect.objectContaining({ id: "install-record", outcome: "completed" }),
          ]),
        },
      });
      await expect(readFile(record)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(dir)).toEqual(["unrelated.txt"]);
      for (const root of markers) expect(await readFile(join(root, "unrelated.txt"), "utf8")).toBe(root);

      // The detached helper waits for lando.exe to exit before deleting the staged image.
      const cleanupDeadline = Date.now() + 10_000;
      let remaining = await fixture.leftovers();
      while (remaining.length > 0 && Date.now() < cleanupDeadline) {
        await Bun.sleep(50); // test-junk-ok: fixed-sleep interval between checks for the detached helper's file deletion
        remaining = await fixture.leftovers();
      }
      expect(remaining, `Windows self-uninstall leftovers in ${fixture.temp}`).toEqual([]);

      expect((await install()).split(/\r?\n/u).at(-1)).toBe(version);
      expect(sha256(await readFile(installed))).toBe(replacementDigest);
      expect(JSON.parse(await readFile(record, "utf8"))).toMatchObject({
        data: { executable: { builds: [{ sha256: replacementDigest, version }] } },
      });
      expect(await fixture.leftovers()).toEqual([]);
    });
  },
  210_000,
);
