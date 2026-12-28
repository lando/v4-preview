import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { renderInstallers } from "../../../../scripts/render-installers.ts";
import { withFixtureCleanup } from "../../../../scripts/test-fixture-cleanup.ts";

const artifacts = [
  "lando-linux-x64",
  "lando-linux-arm64",
  "lando-darwin-x64",
  "lando-darwin-arm64",
  "lando-windows-x64.exe",
  "lando-windows-arm64.exe",
] as const;

export type InstallerArtifact = (typeof artifacts)[number];

export const installFinished = "fixture-finished-install";

export const shellStandIn = (artifact: InstallerArtifact): string => `#!/bin/sh
{
  printf '%s\\000' '${artifact}' "$0" "$@"
  printf '\\n'
} >> "$FIXTURE_CALLS"
case "$1" in
  meta:install)
    [ "\${FIXTURE_INSTALL_STATUS:-0}" = 0 ] || exit "$FIXTURE_INSTALL_STATUS"
    shift
    dir=$FIXTURE_DEFAULT_DIR
    if [ "\${1:-}" = --dir ]; then dir=$2; fi
    mkdir -p "$dir" && cp "$0" "$dir/lando" && printf '%s\\n' "$dir" > "$FIXTURE_INSTALLED_DIR" || exit 65
    printf '%s\\n' '${installFinished}'
    ;;
  shellenv)
    [ "\${2:-}" = --shell=posix ] || exit 64
    dir=$(sed "s/'/'\\\\\\\\''/g" "$FIXTURE_INSTALLED_DIR")
    printf "export PATH='%s':\\"\\$PATH\\"\\n" "$dir" ;;
  setup) exit "\${FIXTURE_SETUP_STATUS:-0}" ;;
  *) exit 64 ;;
esac
`;

export const withInstallerFixture = async <T>(run: (fixture: InstallerFixture) => Promise<T>) => {
  // Windows CI names its temporary directory in 8.3 form, which programs report in full.
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-bootstrap-")));
  return withFixtureCleanup([root], async () => {
    const workspace = join(root, "O'Neil 日本語");
    const distDir = join(workspace, "release files");
    const outputDir = join(workspace, "rendered scripts");
    const temp = join(workspace, "temporary downloads");
    const log = join(workspace, "argv.log");
    await Promise.all([mkdir(distDir, { recursive: true }), mkdir(temp, { recursive: true })]);
    await writeFile(log, "");

    const artifactPath = (artifact: InstallerArtifact) => join(distDir, artifact);
    await Promise.all(
      artifacts.map((artifact) => writeFile(artifactPath(artifact), shellStandIn(artifact), { mode: 0o755 })),
    );

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("LANDO_INSTALL_")),
    );
    return run({
      workspace,
      temp,
      artifactPath,
      posix: join(outputDir, "install.sh"),
      windows: join(outputDir, "install.ps1"),
      env: {
        ...env,
        TMPDIR: temp,
        TMP: temp,
        TEMP: temp,
        FIXTURE_CALLS: log,
        FIXTURE_DEFAULT_DIR: join(workspace, "default bin"),
        FIXTURE_INSTALLED_DIR: join(workspace, "installed-dir"),
        FIXTURE_INSTALL_STATUS: "0",
        FIXTURE_SETUP_STATUS: "0",
      },
      render: (version = "4.0.0-dev.123") =>
        renderInstallers({
          version,
          distDir,
          baseUrl: pathToFileURL(distDir).href,
          outputDir,
        }),
      calls: async () => {
        const lines = (await Bun.file(log).text()).split("\n");
        return lines.slice(0, -1).map((line) => line.split("\0").slice(0, -1));
      },
      leftovers: () => readdir(temp),
    });
  });
};

export type InstallerFixture = {
  readonly workspace: string;
  readonly temp: string;
  readonly artifactPath: (artifact: InstallerArtifact) => string;
  readonly posix: string;
  readonly windows: string;
  readonly env: NodeJS.ProcessEnv;
  readonly render: (version?: string) => Promise<unknown>;
  readonly calls: () => Promise<readonly (readonly string[])[]>;
  readonly leftovers: () => Promise<readonly string[]>;
};

export const runBootstrap = async (
  cmd: string[],
  fixture: InstallerFixture,
  env: NodeJS.ProcessEnv,
  timeout = 15_000,
) => {
  const deadline = AbortSignal.timeout(timeout);
  const proc = Bun.spawn(cmd, {
    cwd: fixture.workspace,
    env: { ...fixture.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // Drop the controlling terminal on POSIX. Windows PowerShell needs its console process.
    detached: process.platform !== "win32",
    signal: deadline,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  // A killed script exits nonzero, which must not pass for the refusal a test expects.
  if (deadline.aborted) throw new Error(`${cmd[0]} did not finish in time.\n${stdout}\n${stderr}`);
  return { exitCode, stdout, stderr };
};

/**
 * Runs `script` with only PowerShell's own modules on its path. The Windows ARM64 CI image installs
 * so many others that Windows PowerShell needs over 20 seconds to find a built-in cmdlet.
 */
export const runPowerShell = (
  script: string,
  fixture: InstallerFixture,
  env: NodeJS.ProcessEnv,
  shell = "powershell.exe",
  timeout?: number,
) =>
  runBootstrap(
    [
      shell,
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `$env:PSModulePath = "$PSHOME\\Modules"; ${script}`,
    ],
    fixture,
    { ...env, FIXTURE_INSTALLER: fixture.windows },
    timeout,
  );
