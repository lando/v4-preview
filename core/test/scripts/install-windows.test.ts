// allow: SIZE_OK — exclusive single-file installer harness; trust, roots, and ownership scenarios share fixtures.

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const installerPath = resolve(repoRoot, "scripts/install.ps1");
const powershellTestTimeoutMs = 60_000;
const powershell = Bun.which("pwsh");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeFixtureRoot(root)));
});

const powershellTest = (name: string, fn: () => void | Promise<void>): void => {
  (powershell === null ? test.skip : test)(name, fn, powershellTestTimeoutMs);
};

const fileUrl = (path: string): string => pathToFileURL(path).href;

const makeTempRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lando-install-windows-"));
  roots.push(root);
  return root;
};

const sha256 = (bytes: Uint8Array): string => {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(bytes);
  return hash.digest("hex");
};

const createReleaseFixture = async (
  root: string,
  channel = "stable",
  options: { readonly binaryScript?: string | Uint8Array; readonly checksum?: string } = {},
) => {
  const releaseRoot = join(root, "release");
  await mkdir(releaseRoot, { recursive: true });

  const binaryPath = join(releaseRoot, "lando-windows-x64.exe");
  const binaryContent = options.binaryScript ?? "lando windows fixture\n";
  const binary = typeof binaryContent === "string" ? new TextEncoder().encode(binaryContent) : binaryContent;
  await writeFile(binaryPath, binary);
  await chmod(binaryPath, 0o755);

  const sumsPath = join(releaseRoot, "SHA256SUMS");
  const hash = options.checksum ?? sha256(binary);
  await writeFile(sumsPath, `${hash}  ./dist/lando-windows-x64.exe\n`);

  const sigPath = join(releaseRoot, "SHA256SUMS.sig");
  await writeFile(sigPath, "fixture-cosign-signature\n");
  const crtPath = join(releaseRoot, "SHA256SUMS.crt");
  await writeFile(crtPath, "fixture-cosign-certificate\n");

  const manifest = {
    channel,
    latest: "4.0.0-test",
    binaries: {
      "windows-x64": { url: fileUrl(binaryPath), sha256: sha256(binary), size: binary.length },
    },
    checksums: { url: fileUrl(sumsPath), signature: fileUrl(sigPath) },
  };

  const channelRoot = join(root, "channels");
  await mkdir(channelRoot, { recursive: true });
  const manifestPath = join(channelRoot, `${channel}.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

  return { binaryPath, channelRoot, crtPath, manifestPath, sigPath, sumsPath };
};

const createSetupBinary = async (root: string): Promise<string | Uint8Array> => {
  if (process.platform !== "win32") {
    return '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LANDO_SETUP_LOG"\nexit 0\n';
  }

  const sourcePath = join(root, "setup-fixture.ts");
  const executablePath = join(root, "setup-fixture.exe");
  await writeFile(
    sourcePath,
    'import { appendFileSync } from "node:fs";\n' +
      'const setupArgIndex = process.argv.indexOf("setup");\n' +
      "if (setupArgIndex < 0) process.exit(1);\n" +
      'appendFileSync(process.env.LANDO_SETUP_LOG!, process.argv.slice(setupArgIndex).join(" ") + "\\n");\n',
  );
  const proc = Bun.spawn([process.execPath, "build", "--compile", sourcePath, "--outfile", executablePath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`Failed to compile Windows setup fixture: ${stderr}`);
  return readFile(executablePath);
};

const createFakeCosign = async (root: string, exitCode = 0) => {
  const logPath = join(root, "cosign.log");
  const cosignPath = join(root, "fake-cosign.ps1");
  await writeFile(
    cosignPath,
    `$ErrorActionPreference = "Stop"\nif ($env:COSIGN_LOG) { Set-Content -LiteralPath $env:COSIGN_LOG -Value ($args -join " ") }\nexit ${exitCode}\n`,
  );
  await chmod(cosignPath, 0o755);
  return { cosignPath, logPath };
};

const writeCosignTrustRoot = async (
  root: string,
  trustRoot: { readonly certificateIdentityRegexp: string; readonly certificateOidcIssuer: string },
): Promise<string> => {
  const trustRootPath = join(root, "cosign-trust-root.json");
  await writeFile(trustRootPath, `${JSON.stringify(trustRoot)}\n`);
  return trustRootPath;
};

const HOST_ROOT_OVERRIDES = [
  "LANDO_USER_DATA_ROOT",
  "LANDO_USER_CONF_ROOT",
  "LANDO_USER_CACHE_ROOT",
  "LANDO_INSTALL_DIR",
  "XDG_DATA_HOME",
  "LOCALAPPDATA",
] as const;

const hostEnvWithoutLandoRoots = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !HOST_ROOT_OVERRIDES.some((override) => override === key)),
  );

const runInstaller = async (
  env: Record<string, string | undefined>,
  script = installerPath,
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  const proc = Bun.spawn(["pwsh", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], {
    cwd: roots.at(-1) ?? repoRoot,
    env: {
      ...hostEnvWithoutLandoRoots(),
      HOME: roots.at(-1),
      LOCALAPPDATA: join(roots.at(-1) ?? tmpdir(), "LocalAppData"),
      LANDO_INSTALL_NONINTERACTIVE: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
};

const treeSnapshot = async (path: string): Promise<readonly unknown[]> => {
  const stat = await lstat(path);
  const identity = { path, mode: stat.mode, size: stat.size, ino: stat.ino, mtime: stat.mtimeMs };
  if (stat.isSymbolicLink()) return [{ ...identity, target: await readlink(path) }];
  if (stat.isDirectory())
    return [
      identity,
      ...(await Promise.all((await readdir(path)).sort().map((name) => treeSnapshot(join(path, name))))),
    ];
  return [{ ...identity, sha256: sha256(await readFile(path)) }];
};

const ownershipFixture = async () => {
  const root = await makeTempRoot();
  const release = await createReleaseFixture(root);
  const { cosignPath, logPath } = await createFakeCosign(root);
  const dataRoot = join(root, "data");
  const installDir = join(root, "bin");
  await mkdir(installDir);
  const destination = join(installDir, "lando.exe");
  const recordPath = join(dataRoot, "install", "record.json");
  const bytes = await readFile(release.binaryPath);
  const record = {
    version: 1,
    data: {
      executable: {
        path: destination,
        sha256: sha256(bytes),
        size: bytes.length,
        channel: "stable",
        platform: "windows-x64",
      },
      shellProfiles: [],
    },
  };
  const env = {
    COSIGN_LOG: logPath,
    HOME: root,
    LANDO_INSTALL_COSIGN: cosignPath,
    LANDO_INSTALL_DIR: installDir,
    LANDO_INSTALL_MANIFEST_URL: fileUrl(release.manifestPath),
    LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
    LANDO_USER_DATA_ROOT: dataRoot,
  };
  return { root, installDir, destination, recordPath, bytes, record, env, logPath };
};

describe("Windows installer ownership", () => {
  for (const { scenario, beforeMove } of [
    { scenario: "first install", beforeMove: true },
    { scenario: "first install", beforeMove: false },
    { scenario: "replacement", beforeMove: false },
    { scenario: "replacement of a published pending binary", beforeMove: false },
  ] as const) {
    powershellTest(`can rerun after killing ${scenario} (before binary move: ${beforeMove})`, async () => {
      const fixture = await ownershipFixture();
      const { root, env, destination, recordPath, bytes } = fixture;
      const identity = (binary: Uint8Array, releaseVersion: string) => ({
        sha256: sha256(binary),
        size: binary.length,
        releaseVersion,
      });
      const prior = identity(Buffer.from("prior binary"), "4.0.0-alpha.1");
      const currentBytes = Buffer.from("binary before interruption");
      const current = identity(currentBytes, "4.0.0-alpha.2");
      const metadata = { path: destination, channel: "stable", platform: "windows-x64" };
      const profiles = [{ path: join(root, "profile.ps1"), blockSha256: "a".repeat(64) }];
      const first = scenario === "first install";
      if (!first) {
        await mkdir(join(env.LANDO_USER_DATA_ROOT, "install"), { recursive: true });
        await writeFile(destination, currentBytes);
        const executable =
          scenario === "replacement"
            ? { ...metadata, ...current }
            : { ...metadata, ...prior, pending: current };
        await writeFile(
          recordPath,
          JSON.stringify({ version: 1, data: { executable, shellProfiles: profiles } }),
        );
      }
      const harness = join(root, "interrupt.ps1");
      const killed = join(root, "killed");
      const candidate = identity(bytes, "4.0.0-test");
      await writeFile(
        harness,
        `
$ErrorActionPreference = "Stop"
Set-PSBreakpoint -Script $env:INSTALLER -Command New-Item, Write-InstallRecord, Publish-InstallFile, Write-Output -Action {
  $installed = Test-Path -LiteralPath $env:DESTINATION -PathType Leaf
  if ($env:BEFORE_MOVE -eq "1") {
    $interrupt = !$installed -and (Test-Path -LiteralPath $env:RECORD -PathType Leaf)
  } else {
    $interrupt = $installed -and (Get-FileHash -LiteralPath $env:DESTINATION -Algorithm SHA256).Hash -eq $env:NEW_DIGEST
  }
  if ($interrupt) {
    [IO.File]::WriteAllText($env:KILLED, "interrupted")
    Stop-Process -Id $PID -Force
  }
} | Out-Null
& $env:INSTALLER
`,
      );
      const interrupted = await runInstaller(
        {
          ...env,
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          INSTALLER: installerPath,
          DESTINATION: destination,
          RECORD: recordPath,
          BEFORE_MOVE: beforeMove ? "1" : "0",
          NEW_DIGEST: candidate.sha256,
          KILLED: killed,
        },
        harness,
      );
      expect(interrupted.exitCode).not.toBe(0);
      expect(await Bun.file(killed).text()).toBe("interrupted");
      if (beforeMove) expect(await Bun.file(destination).exists()).toBe(false);
      else expect(await readFile(destination)).toEqual(bytes);
      const interim = (await Bun.file(recordPath).exists()) ? await readFile(recordPath, "utf8") : "";

      expect(await runInstaller(env)).toMatchObject({ exitCode: 0, stderr: "" });
      const { decodeInstallRecord, installRecordOwnsDestination } = await import(
        "@lando/engine/install/record"
      );
      const record = await Effect.runPromise(decodeInstallRecord(interim, recordPath));
      expect(record.data.executable).toEqual(
        first ? { ...metadata, ...candidate } : { ...metadata, ...current, pending: candidate },
      );
      expect(record.data.shellProfiles).toEqual(first ? [] : profiles);
      if (!beforeMove) {
        const stat = { isFile: true, isDirectory: false, isSymbolicLink: false, size: bytes.length };
        expect(installRecordOwnsDestination(record, destination, stat, candidate.sha256)).toEqual({
          owned: true,
        });
      }
      const final = await Effect.runPromise(
        decodeInstallRecord(await readFile(recordPath, "utf8"), recordPath),
      );
      expect(final.data.executable).toEqual({ ...metadata, ...candidate });
      expect(final.data.shellProfiles).toEqual(first ? [] : profiles);
    });
  }

  powershellTest("writes a valid install record and no legacy executable or temporary files", async () => {
    // Given a verified release and an empty destination.
    const fixture = await ownershipFixture();
    // When installed through the real PowerShell entry point.
    const result = await runInstaller(fixture.env);
    // Then bytes and the independently decoded record identify only Lando 4.
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect((await lstat(fixture.destination)).isFile()).toBe(true);
    expect(await readFile(fixture.destination)).toEqual(fixture.bytes);
    const { decodeInstallRecord } = await import("@lando/engine/install/record");
    const { Effect } = await import("effect");
    const decoded = await Effect.runPromise(
      decodeInstallRecord(await readFile(fixture.recordPath, "utf8"), fixture.recordPath),
    );
    expect(decoded).toEqual({
      version: 1,
      data: {
        ...fixture.record.data,
        executable: { ...fixture.record.data.executable, releaseVersion: "4.0.0-test" },
      },
    });
    expect((await lstat(fixture.recordPath)).isFile()).toBe(true);
    expect(await readdir(fixture.installDir)).toEqual(["lando.exe"]);
    expect(await readdir(join(fixture.env.LANDO_USER_DATA_ROOT, "install"))).toEqual(["record.json"]);
    await expect(lstat(join(fixture.installDir, "lando4.exe"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("repeats an owned install idempotently", async () => {
    // Given an already installed, record-owned executable.
    const fixture = await ownershipFixture();
    expect((await runInstaller(fixture.env)).exitCode).toBe(0);
    const record = await readFile(fixture.recordPath);
    // When the same release is installed again.
    const result = await runInstaller(fixture.env);
    // Then content and ownership remain unchanged, with no staging residue.
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(await readFile(fixture.destination)).toEqual(fixture.bytes);
    expect(await readFile(fixture.recordPath)).toEqual(record);
    expect(await readdir(fixture.installDir)).toEqual(["lando.exe"]);
    expect(await readdir(join(fixture.env.LANDO_USER_DATA_ROOT, "install"))).toEqual(["record.json"]);
  });

  /** Installs once, then gives the record `shellProfiles` the way `lando setup` rewrites it. */
  const installWithRecordedProfiles = async (shellProfiles: unknown) => {
    const fixture = await ownershipFixture();
    expect((await runInstaller(fixture.env)).exitCode).toBe(0);
    const installed = JSON.parse(await readFile(fixture.recordPath, "utf8"));
    await writeFile(
      fixture.recordPath,
      `${JSON.stringify({ ...installed, data: { ...installed.data, shellProfiles } }, null, 2)}\n`,
    );
    return fixture;
  };

  for (const shellProfiles of [
    [{ path: String.raw`C:\Users\me\Documents\PowerShell\profile.ps1`, blockSha256: "a".repeat(64) }],
    [
      { path: "/home/me/.zshrc", blockSha256: "a".repeat(64) },
      { path: 'C:\\Users\\me "q"\n\u00e9.ps1', blockSha256: "0123456789abcdef".repeat(4) },
    ],
  ]) {
    powershellTest(`a reinstall keeps ${shellProfiles.length} recorded shell profile(s)`, async () => {
      const fixture = await installWithRecordedProfiles(shellProfiles);

      expect((await runInstaller(fixture.env)).exitCode).toBe(0);

      const { decodeInstallRecord } = await import("@lando/engine/install/record");
      const { Effect } = await import("effect");
      const record = await Effect.runPromise(
        decodeInstallRecord(await readFile(fixture.recordPath, "utf8"), fixture.recordPath),
      );
      expect(record.data.shellProfiles).toEqual(shellProfiles);
    });
  }

  for (const [name, shellProfiles] of [
    ["an entry with another key", [{ path: "/p", blockSha256: "a".repeat(64), extra: 1 }]],
    ["an entry with an uppercase digest", [{ path: "/p", blockSha256: "A".repeat(64) }]],
    ["an entry whose path is not a string", [{ path: 1, blockSha256: "a".repeat(64) }]],
    ["a list that is a string", "/p"],
  ] as const) {
    powershellTest(`a reinstall starts the profile list empty when the record has ${name}`, async () => {
      const fixture = await installWithRecordedProfiles(
        Array.isArray(shellProfiles)
          ? [{ path: "/home/me/.zshrc", blockSha256: "a".repeat(64) }, ...shellProfiles]
          : shellProfiles,
      );

      expect((await runInstaller(fixture.env)).exitCode).toBe(0);

      expect(JSON.parse(await readFile(fixture.recordPath, "utf8")).data.shellProfiles).toEqual([]);
    });
  }

  powershellTest("a reinstall keeps a lone recorded profile object as a one-entry list", async () => {
    const profile = {
      path: String.raw`C:\Users\me\Documents\PowerShell\profile.ps1`,
      blockSha256: "b".repeat(64),
    };
    const fixture = await installWithRecordedProfiles(profile);

    expect((await runInstaller(fixture.env)).exitCode).toBe(0);

    expect(JSON.parse(await readFile(fixture.recordPath, "utf8")).data.shellProfiles).toEqual([profile]);
  });

  /** Runs one of the installer's own functions on PowerShell arguments and returns its output. */
  const callInstallerFunction = async (name: string, call: string): Promise<string> => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:LANDO_INSTALLER, [ref]$null, [ref]$null)",
      `$fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq '${name}' }, $true)`,
      ". ([scriptblock]::Create($fn.Extent.Text))",
      call,
    ].join("\n");
    const proc = Bun.spawn(["pwsh", "-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...hostEnvWithoutLandoRoots(), LANDO_INSTALLER: installerPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    return stdout.trim();
  };

  /** The installer's `ConvertTo-RecordedShellProfiles` on a PowerShell value, as JSON. */
  const recordedShellProfiles = async (value: string): Promise<unknown> =>
    JSON.parse(
      await callInstallerFunction(
        "ConvertTo-RecordedShellProfiles",
        `$result = ConvertTo-RecordedShellProfiles (${value})\nConvertTo-Json -InputObject @($result) -Depth 4 -Compress`,
      ),
    );

  const digest = "c".repeat(64);
  for (const [name, value, expected] of [
    [
      "keeps the lone object Windows PowerShell 5.1 unwraps a one-entry list into",
      `[pscustomobject]@{ path = 'C:\\Users\\me\\profile.ps1'; blockSha256 = '${digest}' }`,
      [{ path: String.raw`C:\Users\me\profile.ps1`, blockSha256: digest }],
    ],
    [
      "rejects a lone object with an uppercase digest",
      `[pscustomobject]@{ path = '/p'; blockSha256 = '${digest.toUpperCase()}' }`,
      [],
    ],
    [
      "rejects a lone object with another key",
      `[pscustomobject]@{ path = '/p'; blockSha256 = '${digest}'; extra = 1 }`,
      [],
    ],
    [
      "rejects a lone object whose path is not a string",
      `[pscustomobject]@{ path = 1; blockSha256 = '${digest}' }`,
      [],
    ],
    ["starts empty for no list", "$null", []],
    ["starts empty for a string", "'/p'", []],
  ] as const) {
    powershellTest(`the recorded profile list ${name}`, async () => {
      expect(await recordedShellProfiles(value)).toEqual(expected);
    });
  }

  const first = {
    path: String.raw`C:\Users\me\Documents\PowerShell\profile.ps1`,
    blockSha256: "d".repeat(64),
  };
  const second = { path: '/home/me/.config/fish/config "q".fish', blockSha256: "e".repeat(64) };
  const psProfile = (kind: "@" | "[ordered]@" | "[pscustomobject]@", { path, blockSha256 }: typeof first) =>
    `${kind}{ path = '${path.replaceAll("'", "''")}'; blockSha256 = '${blockSha256}' }`;
  const kinds = [
    ["hashtable", "@"],
    ["ordered dictionary", "[ordered]@"],
    ["PSCustomObject", "[pscustomobject]@"],
  ] as const;
  const recordCases: ReadonlyArray<readonly [string, string, ReadonlyArray<typeof first>]> = [
    ["no profiles", "@()", []],
    ["no list", "$null", []],
    ...kinds.flatMap(
      ([kind, literal]): ReadonlyArray<readonly [string, string, ReadonlyArray<typeof first>]> => [
        [`a lone ${kind}`, psProfile(literal, first), [first]],
        [`one ${kind} in a list`, `@(${psProfile(literal, first)})`, [first]],
        [
          `two of ${kind} in a list`,
          `@(${psProfile(literal, first)}, ${psProfile(literal, second)})`,
          [first, second],
        ],
      ],
    ),
  ];
  for (const [name, value, expected] of recordCases) {
    powershellTest(`the record the installer writes lists ${name} as a JSON array`, async () => {
      const text = await callInstallerFunction(
        "ConvertTo-InstallRecordJson",
        `ConvertTo-InstallRecordJson -Executable @{path='C:\\lando\\lando.exe'; sha256='${"f".repeat(64)}'; size=3; channel='stable'; platform='windows-x64'} -ShellProfiles (${value})`,
      );

      // The text itself, not only a parse of it: the list is an array however many entries it has.
      expect(text).toContain(`"shellProfiles":[`);
      const { decodeInstallRecord } = await import("@lando/engine/install/record");
      const { Effect } = await import("effect");
      const record = await Effect.runPromise(decodeInstallRecord(text, "record.json"));
      expect(record.data.shellProfiles).toEqual(expected);
      expect(record.data.executable).toEqual({
        path: String.raw`C:\lando\lando.exe`,
        sha256: "f".repeat(64),
        size: 3,
        channel: "stable",
        platform: "windows-x64",
      });
    });
  }

  for (const kind of ["file", "symlink"] as const) {
    powershellTest(`preserves legacy lando.exe and bare lando when seeded as ${kind}`, async () => {
      // Given hostile legacy executables, including a reparse target.
      const fixture = await ownershipFixture();
      const target = join(fixture.root, "legacy-target");
      await writeFile(target, "legacy target bytes");
      for (const name of ["lando.exe", "lando"]) {
        const path = join(fixture.installDir, name);
        if (kind === "symlink") await symlink(target, path);
        else {
          await writeFile(path, `legacy ${name}`);
          await chmod(path, 0o444);
        }
      }
      const before = await Promise.all(
        ["lando.exe", "lando"].map((name) => treeSnapshot(join(fixture.installDir, name))),
      );
      const targetBefore = await treeSnapshot(target);
      // When installation would replace the existing command.
      const result = await runInstaller(fixture.env);
      // Then installation refuses and every existing file is preserved.
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Back up or remove the existing executable");
      expect(
        await Promise.all(["lando.exe", "lando"].map((name) => treeSnapshot(join(fixture.installDir, name)))),
      ).toEqual(before);
      expect(await treeSnapshot(target)).toEqual(targetBefore);
    });
  }

  for (const kind of [
    "unrecorded",
    "directory",
    "symlink",
    "dangling",
    "digest-drift",
    "size-drift",
    "corrupt",
    "version",
    "path",
    "record-symlink",
    "record-directory",
  ] as const) {
    powershellTest(`rejects foreign destination before writing when ${kind}`, async () => {
      // Given an unowned destination or unusable ownership evidence.
      const fixture = await ownershipFixture();
      const target = join(fixture.root, "target");
      await mkdir(join(fixture.env.LANDO_USER_DATA_ROOT, "install"), { recursive: true });
      switch (kind) {
        case "directory":
          await mkdir(fixture.destination);
          break;
        case "symlink":
          await writeFile(target, fixture.bytes);
          await symlink(target, fixture.destination);
          break;
        case "dangling":
          await symlink(target, fixture.destination);
          break;
        default:
          await writeFile(fixture.destination, fixture.bytes);
      }
      switch (kind) {
        case "digest-drift":
          fixture.record.data.executable.sha256 = "0".repeat(64);
          break;
        case "size-drift":
          fixture.record.data.executable.size++;
          break;
        case "version":
          fixture.record.version = 2;
          break;
        case "path":
          fixture.record.data.executable.path = target;
          break;
        default:
          break;
      }
      if (kind === "record-directory") await mkdir(fixture.recordPath);
      else if (kind === "record-symlink") {
        await writeFile(target, JSON.stringify(fixture.record));
        await symlink(target, fixture.recordPath);
      } else if (kind !== "unrecorded")
        await writeFile(fixture.recordPath, kind === "corrupt" ? "{broken" : JSON.stringify(fixture.record));
      const before = await treeSnapshot(fixture.installDir);
      const dataBefore = await treeSnapshot(fixture.env.LANDO_USER_DATA_ROOT);
      // When the installer attempts replacement.
      const result = await runInstaller(fixture.env);
      // Then it fails with actionable ownership remediation and changes nothing.
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(fixture.destination);
      expect(result.stderr).toContain("LANDO_INSTALL_DIR");
      expect(await treeSnapshot(fixture.installDir)).toEqual(before);
      expect(await treeSnapshot(fixture.env.LANDO_USER_DATA_ROOT)).toEqual(dataBefore);
      await expect(lstat(fixture.logPath)).rejects.toMatchObject({ code: "ENOENT" });
      if (kind === "symlink") expect(await readFile(target)).toEqual(fixture.bytes);
      if (kind === "dangling") await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }

  for (const kind of ["pending-owned", "pending-mixed"] as const) {
    powershellTest(`bounds replacement when destination is ${kind}`, async () => {
      const fixture = await ownershipFixture();
      const previous = Buffer.alloc(fixture.bytes.length + 1, 65);
      await writeFile(fixture.destination, fixture.bytes);
      await mkdir(join(fixture.env.LANDO_USER_DATA_ROOT, "install"), { recursive: true });
      await writeFile(
        fixture.recordPath,
        JSON.stringify({
          ...fixture.record,
          data: {
            ...fixture.record.data,
            executable: {
              ...fixture.record.data.executable,
              sha256: sha256(previous),
              size: previous.length,
              pending: {
                sha256: sha256(fixture.bytes),
                size: kind === "pending-owned" ? fixture.bytes.length : previous.length,
                releaseVersion: "4.0.0-test",
              },
            },
          },
        }),
      );
      const before = await treeSnapshot(fixture.installDir);
      // When the installer attempts replacement.
      const result = await runInstaller(fixture.env);
      if (kind === "pending-owned") {
        // Then recovery installs and rewrites the record, pending cleared.
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(await readFile(fixture.destination)).toEqual(fixture.bytes);
        const record = JSON.parse(await readFile(fixture.recordPath, "utf8"));
        expect(record.data.executable.sha256).toBe(sha256(fixture.bytes));
        expect(record.data.executable.pending).toBeUndefined();
      } else {
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(fixture.destination);
        expect(await treeSnapshot(fixture.installDir)).toEqual(before);
      }
    });
  }

  for (const source of ["override", "localappdata", "home", "userprofile"] as const) {
    powershellTest(
      `ignores the entire hostile legacy state tree with ${source} root resolution`,
      async () => {
        // Given a legacy configuration that points installs inside Lando 3 state.
        const fixture = await ownershipFixture();
        const legacy = join(fixture.root, ".lando");
        await mkdir(join(legacy, "state"), { recursive: true });
        await writeFile(join(legacy, "config.yml"), `userDataRoot: ${join(legacy, "hijacked")}\n`);
        await writeFile(join(legacy, "state", "secret"), "legacy state\0");
        await symlink("state/secret", join(legacy, "link"));
        const before = await treeSnapshot(legacy);
        const local = join(fixture.root, "local");
        const expected =
          source === "override"
            ? fixture.env.LANDO_USER_DATA_ROOT
            : source === "localappdata"
              ? join(local, "Lando", "Data")
              : join(fixture.root, "AppData", "Local", "Lando", "Data");
        // When v4 resolves its roots independently of every legacy config override.
        const result = await runInstaller({
          ...fixture.env,
          HOME: source === "userprofile" ? undefined : fixture.root,
          USERPROFILE: fixture.root,
          LANDO_INSTALL_DIR: "",
          LANDO_USER_DATA_ROOT: source === "override" ? expected : "",
          LOCALAPPDATA: source === "localappdata" ? local : "",
          LANDO_USER_CONF_ROOT: legacy,
          LANDO_CONFIG__user_conf_root: legacy,
        });
        // Then only the v4 matrix root is used; the entire legacy tree is unchanged.
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(await readFile(join(expected, "bin", "lando.exe"))).toEqual(fixture.bytes);
        expect(await treeSnapshot(legacy)).toEqual(before);
      },
    );
  }
});

describe("scripts/install.ps1", () => {
  powershellTest("installs the verified windows-x64 binary into LANDO_INSTALL_DIR", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const installDir = join(root, "install dir with spaces");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("platform: windows-x64");
    expect(result.stdout).toContain(`installed: ${join(installDir, "lando.exe")}`);
    expect(await Bun.file(join(installDir, "lando.exe")).text()).toBe("lando windows fixture\n");
    const cosignLog = await Bun.file(logPath).text();
    expect(cosignLog).toContain("verify-blob");
    expect(cosignLog).toContain("SHA256SUMS.signature");
    expect(cosignLog).toContain("SHA256SUMS.crt");
  });

  powershellTest("prints canonical shellenv PATH guidance after install", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const userDataRoot = join(root, "data root with spaces");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_NONINTERACTIVE: "1",
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_DATA_ROOT: userDataRoot,
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Run this command to add Lando to PATH in this PowerShell session:");
    expect(result.stdout).toContain(
      `& '${join(userDataRoot, "bin", "lando.exe")}' shellenv --shell=powershell | Out-String | Invoke-Expression`,
    );
    expect(result.stdout).toContain(
      "To keep Lando on PATH in new PowerShell sessions, append its shellenv to $PROFILE:",
    );
    expect(result.stdout).toContain(
      "New-Item -ItemType Directory -Force -Path (Split-Path -Parent $PROFILE) | Out-Null",
    );
    expect(result.stdout).toContain(
      "if (-not (Test-Path -LiteralPath $PROFILE)) { New-Item -ItemType File -Path $PROFILE | Out-Null }",
    );
    expect(result.stdout).toContain(
      `& '${join(userDataRoot, "bin", "lando.exe")}' shellenv --shell=powershell | Add-Content -LiteralPath $PROFILE`,
    );
  });

  powershellTest("runs post-install setup when explicitly opted in", async () => {
    const root = await makeTempRoot();
    const setupLog = join(root, "setup.log");
    const fixture = await createReleaseFixture(root, "stable", {
      binaryScript: await createSetupBinary(root),
    });
    const { cosignPath, logPath } = await createFakeCosign(root);
    const installDir = join(root, "install");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_RUN_SETUP: "1",
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_SETUP_LOG: setupLog,
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("post-install setup: completed");
    expect(await Bun.file(setupLog).text()).toBe("setup --yes\n");
  });

  powershellTest("skips post-install setup in non-interactive mode", async () => {
    const root = await makeTempRoot();
    const setupLog = join(root, "setup.log");
    const fixture = await createReleaseFixture(root, "stable", {
      binaryScript: '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LANDO_SETUP_LOG"\nexit 0\n',
    });
    const { cosignPath, logPath } = await createFakeCosign(root);
    const installDir = join(root, "install");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_NONINTERACTIVE: "1",
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_SETUP_LOG: setupLog,
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("post-install setup: skipped");
    await expect(lstat(setupLog)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("uses the installer cosign trust root for checksum signature verification", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const trustRootPath = await writeCosignTrustRoot(root, {
      certificateIdentityRegexp:
        "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/v4\\..+$",
      certificateOidcIssuer: "https://token.actions.githubusercontent.com",
    });

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_COSIGN_TRUST_ROOT: trustRootPath,
      LANDO_INSTALL_DIR: join(root, "install"),
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const cosignLog = await Bun.file(logPath).text();
    expect(cosignLog).toContain(
      "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/v4\\..+$",
    );
    expect(cosignLog).toContain("https://token.actions.githubusercontent.com");
  });

  powershellTest("fails closed when the cosign trust root is missing", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const installDir = join(root, "install");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_COSIGN_TRUST_ROOT: join(root, "missing-cosign-trust-root.json"),
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Missing or malformed vendored cosign trust root");
    await expect(lstat(join(installDir, "lando.exe"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(logPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("resolves stable, next, and dev manifests from the selected channel", async () => {
    const root = await makeTempRoot();
    const channelRoot = join(root, "channels");
    for (const channel of ["stable", "next", "dev"] as const) {
      await createReleaseFixture(root, channel);
    }
    const { cosignPath, logPath } = await createFakeCosign(root);

    for (const channel of ["stable", "next", "dev"] as const) {
      const installDir = join(root, channel, "install");
      const result = await runInstaller({
        COSIGN_LOG: logPath,
        LANDO_CHANNEL: channel,
        LANDO_INSTALL_BASE_URL: fileUrl(channelRoot),
        LANDO_INSTALL_COSIGN: cosignPath,
        LANDO_INSTALL_DIR: installDir,
        LANDO_INSTALL_WINDOWS_ARCH: "x86_64",
      });

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`channel: ${channel}`);
      expect((await lstat(join(installDir, "lando.exe"))).isFile()).toBe(true);
    }
  });

  powershellTest("uses HOME/AppData/Local when LOCALAPPDATA and install env are unset", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      HOME: root,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_CONF_ROOT: join(root, "missing-conf"),
      LANDO_USER_DATA_ROOT: "",
      XDG_DATA_HOME: "",
      LOCALAPPDATA: "",
    });

    const installedPath = join(root, "AppData/Local/Lando/Data/bin/lando.exe");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`installed: ${installedPath}`);
    expect((await lstat(installedPath)).isFile()).toBe(true);
  });

  powershellTest("uses LOCALAPPDATA rather than XDG_DATA_HOME for the default userDataRoot", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const xdgDataHome = join(root, "xdg-data");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      HOME: root,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_CONF_ROOT: join(root, "missing-conf"),
      LANDO_USER_DATA_ROOT: "",
      XDG_DATA_HOME: xdgDataHome,
    });

    const installedPath = join(root, "LocalAppData/Lando/Data/bin/lando.exe");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`installed: ${installedPath}`);
    expect((await lstat(installedPath)).isFile()).toBe(true);
    await expect(lstat(xdgDataHome)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("ignores HOME/.lando as the legacy config root", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const confRoot = join(root, ".lando");
    const userDataRoot = join(root, "home-config-data-root");
    await mkdir(confRoot, { recursive: true });
    await writeFile(join(confRoot, "config.yml"), `userDataRoot: ${userDataRoot}\n`);

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      HOME: root,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_CONF_ROOT: "",
      LANDO_USER_DATA_ROOT: "",
      XDG_DATA_HOME: join(root, "xdg-data"),
    });

    const installedPath = join(root, "LocalAppData/Lando/Data/bin/lando.exe");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`installed: ${installedPath}`);
    expect((await lstat(installedPath)).isFile()).toBe(true);
    await expect(lstat(userDataRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("ignores userDataRoot from config.yml when install env overrides are unset", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const confRoot = join(root, "conf");
    const userDataRoot = join(root, "from-config-yml");
    await mkdir(confRoot, { recursive: true });
    await writeFile(join(confRoot, "config.yml"), `userDataRoot: ${userDataRoot}\n`);

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_CONF_ROOT: confRoot,
      LANDO_USER_DATA_ROOT: "",
      LOCALAPPDATA: join(root, "LocalAppData"),
    });

    const installedPath = join(root, "LocalAppData/Lando/Data/bin/lando.exe");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`installed: ${installedPath}`);
    expect((await lstat(installedPath)).isFile()).toBe(true);
    await expect(lstat(userDataRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("ignores indented top-level userDataRoot in legacy config", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const confRoot = join(root, "conf");
    const firstRoot = join(root, "first-root");
    const finalRoot = join(root, "final-root");
    await mkdir(confRoot, { recursive: true });
    await writeFile(
      join(confRoot, "config.yml"),
      `  userDataRoot: ${firstRoot}
  nested:
    userDataRoot: ${join(root, "nested-root")}
  userDataRoot: ${finalRoot}
`,
    );

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_CONF_ROOT: confRoot,
      LANDO_USER_DATA_ROOT: "",
      LOCALAPPDATA: join(root, "LocalAppData"),
    });

    const installedPath = join(root, "LocalAppData/Lando/Data/bin/lando.exe");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`installed: ${installedPath}`);
    expect((await lstat(installedPath)).isFile()).toBe(true);
    await expect(lstat(finalRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("ignores legacy config with a non-string YAML value", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const confRoot = join(root, "conf");
    const staleRoot = join(root, "stale-root");
    await mkdir(confRoot, { recursive: true });
    await writeFile(
      join(confRoot, "config.yml"),
      `userDataRoot: ${staleRoot}
userDataRoot: null
`,
    );

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_CONF_ROOT: confRoot,
      LANDO_USER_DATA_ROOT: "",
      HOME: root,
      XDG_DATA_HOME: "",
    });

    const installedPath = join(root, "LocalAppData/Lando/Data/bin/lando.exe");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`installed: ${installedPath}`);
    expect((await lstat(installedPath)).isFile()).toBe(true);
    await expect(lstat(staleRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("ignores legacy config containing a flow scalar", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const confRoot = join(root, "conf");
    const ignoredRoot = join(root, "ignored-root");
    await mkdir(confRoot, { recursive: true });
    await writeFile(
      join(confRoot, "config.yml"),
      `plugins: ["unsupported"]
userDataRoot: ${ignoredRoot}
`,
    );

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: "",
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
      LANDO_USER_CONF_ROOT: confRoot,
      LANDO_USER_DATA_ROOT: "",
      HOME: root,
      XDG_DATA_HOME: "",
    });

    const installedPath = join(root, "LocalAppData/Lando/Data/bin/lando.exe");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`installed: ${installedPath}`);
    expect((await lstat(installedPath)).isFile()).toBe(true);
    await expect(lstat(ignoredRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("ignores quoted YAML keywords in legacy config", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);

    for (const keyword of ["null", "true", "false"] as const) {
      const confRoot = join(root, `conf-${keyword}`);
      await mkdir(confRoot, { recursive: true });
      await writeFile(join(confRoot, "config.yml"), `userDataRoot: "${keyword}"\n`);

      const result = await runInstaller({
        COSIGN_LOG: logPath,
        LANDO_INSTALL_COSIGN: cosignPath,
        LANDO_INSTALL_DIR: "",
        LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
        LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
        LANDO_USER_CONF_ROOT: confRoot,
        LANDO_USER_DATA_ROOT: "",
        LOCALAPPDATA: join(root, "LocalAppData"),
      });

      const installedPath = join(root, "LocalAppData/Lando/Data/bin/lando.exe");
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`installed: ${installedPath}`);
      expect((await lstat(installedPath)).isFile()).toBe(true);
      expect(await readFile(join(confRoot, "config.yml"), "utf8")).toBe(`userDataRoot: "${keyword}"\n`);
    }
  });

  powershellTest("detects the x64 host architecture from 32-bit PowerShell sessions", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const installDir = join(root, "install");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "",
      PROCESSOR_ARCHITECTURE: "x86",
      PROCESSOR_ARCHITEW6432: "AMD64",
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("platform: windows-x64");
    expect((await lstat(join(installDir, "lando.exe"))).isFile()).toBe(true);
  });

  powershellTest("fails closed when signature verification fails", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath } = await createFakeCosign(root, 1);
    const installDir = join(root, "install");

    const result = await runInstaller({
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Signature verification failed");
    await expect(lstat(join(installDir, "lando.exe"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("rejects unsupported Windows architectures before installing", async () => {
    const root = await makeTempRoot();
    const fixture = await createReleaseFixture(root);
    const { cosignPath, logPath } = await createFakeCosign(root);
    const installDir = join(root, "install");

    const result = await runInstaller({
      COSIGN_LOG: logPath,
      LANDO_INSTALL_COSIGN: cosignPath,
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_MANIFEST_URL: fileUrl(fixture.manifestPath),
      LANDO_INSTALL_WINDOWS_ARCH: "ARM64",
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Unsupported Windows architecture");
    await expect(lstat(join(installDir, "lando.exe"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(logPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  powershellTest("prints execution policy remediation when PowerShell blocks the installer", async () => {
    const root = await makeTempRoot();
    const installDir = join(root, "install");

    const result = await runInstaller({
      LANDO_INSTALL_DIR: installDir,
      LANDO_INSTALL_EXECUTION_POLICY_BLOCKED: "1",
      LANDO_INSTALL_WINDOWS_ARCH: "AMD64",
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("PowerShell execution policy blocked install.ps1");
    expect(result.stderr).toContain("Set-ExecutionPolicy -Scope CurrentUser RemoteSigned");
    expect(result.stderr).toContain("powershell -ExecutionPolicy Bypass -File install.ps1");
    await expect(lstat(join(installDir, "lando.exe"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
