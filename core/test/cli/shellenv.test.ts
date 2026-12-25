import { beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { inspectShellenvBlocks, landoShellenvBlock } from "@lando/engine/host/shell-profile";
import { installRecordOwnsDestination } from "@lando/engine/install/record";
import { makeLandoPaths } from "@lando/paths";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";

import {
  type ShellenvShell,
  defaultShellenvShell,
  renderCshShellenv,
  renderFishShellenv,
  renderPosixShellenv,
  renderPowerShellShellenv,
  renderShellenv,
  shellProfileShellenvShell,
  shellenvBinDir,
  shellenvCurrentExecutablePath,
} from "../../src/cli/commands/shellenv.ts";
import {
  FISH_COMPLETION_STUB,
  POSIX_COMPLETION_STUB,
  POWERSHELL_COMPLETION_STUB,
} from "../../src/cli/completion/stubs.ts";
import { ensureCompiledCli } from "../_support/compiled-cli.ts";

const coreRoot = resolve(import.meta.dirname, "../..");
let binaryPath = "";

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runCommand = async (
  cmd: Array<string>,
  cwd = coreRoot,
  env: NodeJS.ProcessEnv = {},
): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd,
    cwd,
    env: {
      ...process.env,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

describe.skipIf(!["linux", "win32"].includes(process.platform) || process.arch !== "x64")(
  "compiled CLI shellenv command",
  () => {
    beforeAll(async () => {
      binaryPath = await ensureCompiledCli();
    }, 120_000);

    for (const shellArgs of [[], ["--shell=posix"], ["--shell=powershell"]]) {
      test(`integrates a relocated manual executable through ${shellArgs[0] ?? "the fast path"}`, async () => {
        const root = await mkdtemp(join(tmpdir(), "lando-manual-shellenv-"));
        try {
          const executableDir = join(root, "manual ' [bin]");
          const dataRoot = join(root, "data");
          const paths = makeLandoPaths({ userDataRoot: dataRoot });
          const relocated = join(executableDir, process.platform === "win32" ? "lando.exe" : "lando");
          await mkdir(executableDir);
          await copyFile(binaryPath, relocated);
          const env = {
            LANDO_USER_DATA_ROOT: dataRoot,
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_USER_CONF_ROOT: join(root, "conf"),
          };
          const result = await runCommand([relocated, "shellenv", ...shellArgs], root, env);
          const shell = shellArgs[0]?.endsWith("powershell")
            ? "powershell"
            : shellArgs.length === 0
              ? defaultShellenvShell()
              : "posix";

          expect(result.exitCode).toBe(0);
          expect(result.stderr).toBe("");
          expect(result.stdout.trim()).toBe(renderShellenv(shell, dataRoot, relocated));
          expect(result.stdout).not.toContain(paths.binDir);
          expect(await Bun.file(paths.installRecordFile).exists()).toBe(false);
        } finally {
          await removeFixtureRoot(root);
        }
      }, 120_000);
    }
  },
);

describe("shellenv executable detection", () => {
  test.each([
    ["userDataRoot: private-first\nuserDataRoot: private-last\n", /line 2, column 1.*line 1, column 1/],
    ["notes:\n\tuserDataRoot: private-body\n", /line 2, column 1/],
    ["notes: [private-body\n", /line 1, column 8/],
  ] as const)(
    "cold and dispatched shellenv emit no shell code for rejected configuration: %s",
    async (yaml, location) => {
      const root = await mkdtemp(join(tmpdir(), "lando-shellenv-duplicate-"));
      try {
        const file = join(root, "config.yml");
        await writeFile(file, yaml);
        const env = {
          LANDO_USER_CONF_ROOT: root,
          LANDO_USER_DATA_ROOT: "",
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
        };
        for (const flags of [[], ["--shell=posix"]]) {
          const result = await runCommand(
            [process.execPath, resolve(coreRoot, "bin/lando.ts"), "meta:shellenv", ...flags],
            root,
            env,
          );
          expect(result.exitCode).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(file);
          expect(result.stderr).toMatch(location);
          expect(result.stderr).toContain("Edit");
          expect(result.stderr).toContain("code: ConfigError");
          expect(result.stderr).not.toContain("private-");
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("uses only compiled executable paths, including Windows virtual entries", () => {
    const windowsExe = String.raw`C:\Users\Lando\Programs\Lando\lando.exe`;
    const posixExe = "/opt/lando/bin/lando";
    expect(
      shellenvCurrentExecutablePath(posixExe, [posixExe, "/$bunfs/root/lando.ts"], { standalone: undefined }),
    ).toBe(posixExe);
    expect(
      shellenvCurrentExecutablePath(windowsExe, [windowsExe, String.raw`B:\~BUN\root\lando.ts`], {
        standalone: undefined,
      }),
    ).toBe(windowsExe);
    expect(
      shellenvCurrentExecutablePath(windowsExe, [windowsExe, "B:/~BUN/root/lando.ts"], {
        standalone: undefined,
      }),
    ).toBe(windowsExe);
    expect(shellenvCurrentExecutablePath(windowsExe, [windowsExe, "shellenv"], { standalone: true })).toBe(
      windowsExe,
    );
    expect(
      shellenvCurrentExecutablePath("/usr/bin/bun", ["/usr/bin/bun", "core/bin/lando.ts"], {
        standalone: false,
      }),
    ).toBeUndefined();
    expect(
      shellenvCurrentExecutablePath("/usr/bin/bun", ["/usr/bin/bun", "/$bunfs/root/lando.ts"], {
        standalone: false,
      }),
    ).toBeUndefined();
  });

  for (const executable of [
    "/opt/Lando User's/bin/lando",
    String.raw`C:\Users\Lando User's\Programs\Lando\lando.exe`,
    String.raw`\\host\share\Lando\lando.exe`,
  ]) {
    test(`renders manual executable directory without adopting ownership: ${executable}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-shellenv-manual-"));
      try {
        const paths = makeLandoPaths({ userDataRoot: root });
        const expectedDir = executable.includes("\\") ? win32.dirname(executable) : dirname(executable);
        expect(shellenvBinDir(root, executable)).toBe(expectedDir);
        expect(renderPosixShellenv(root, executable)).not.toContain(paths.binDir);
        expect(renderPowerShellShellenv(root, executable)).toContain(expectedDir.replaceAll("'", "''"));
        expect(await Bun.file(paths.installRecordFile).exists()).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  for (const [shellArgs, shell] of [
    [[], defaultShellenvShell()],
    [["--shell=posix"], "posix"],
    ...["sh", "bash", "zsh", "ksh"].map((shell) => [[`--shell=${shell}`], "posix"] as const),
    [["--shell=powershell"], "powershell"],
    [["--shell=fish"], "fish"],
    [["--shell=csh"], "csh"],
    [["--shell=tcsh"], "csh"],
  ] as ReadonlyArray<readonly [ReadonlyArray<string>, ShellenvShell]>) {
    test(`source dispatch retains data-root bin through ${shellArgs[0] ?? "the fast path"}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-source-shellenv-"));
      try {
        const paths = makeLandoPaths({ userDataRoot: root });
        const result = await runCommand(
          [process.execPath, resolve(coreRoot, "bin/lando.ts"), "shellenv", ...shellArgs],
          root,
          {
            LANDO_USER_DATA_ROOT: root,
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_USER_CONF_ROOT: join(root, "conf"),
          },
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe(renderShellenv(shell, root));
        expect(result.stdout).toContain(paths.binDir);
        expect(await Bun.file(paths.installRecordFile).exists()).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test.skipIf(process.platform === "win32").each([
    ["/usr/bin/fish", "fish"],
    ["/bin/tcsh", "csh"],
    ["/bin/ksh", "posix"],
  ] as const)("cold and dispatched shellenv print the syntax of SHELL=%s", async (userShell, shell) => {
    const root = await mkdtemp(join(tmpdir(), "lando-shellenv-user-shell-"));
    try {
      const env = {
        SHELL: userShell,
        LANDO_USER_DATA_ROOT: root,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
      };
      const cli = [process.execPath, resolve(coreRoot, "bin/lando.ts"), "shellenv"];
      const cold = await runCommand(cli, root, env);
      const dispatched = await runCommand([...cli, "--format=json"], root, env);

      expect(cold.exitCode).toBe(0);
      expect(cold.stdout.trim()).toBe(renderShellenv(shell, root));
      expect(dispatched.exitCode).toBe(0);
      expect(JSON.parse(dispatched.stdout).result).toBe(renderShellenv(shell, root));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("shellenv default shell", () => {
  test("uses PowerShell on native Windows and POSIX in a Windows POSIX shell", () => {
    expect(defaultShellenvShell("win32", {})).toBe("powershell");
    expect(defaultShellenvShell("win32", { SHELL: "/usr/bin/bash" })).toBe("posix");
    expect(defaultShellenvShell("win32", { SHELL: "/usr/bin/fish" })).toBe("powershell");
    expect(defaultShellenvShell("win32", { SHELL: "powershell.exe", MSYSTEM: "MINGW64" })).toBe("posix");
    expect(defaultShellenvShell("win32", { SHELL: "C:\\Program Files\\Git\\bin\\bash.exe" })).toBe("posix");
    expect(defaultShellenvShell("linux", {})).toBe("posix");
    expect(defaultShellenvShell("darwin", {})).toBe("posix");
  });

  test("follows the user's shell outside Windows", () => {
    expect(defaultShellenvShell("linux", { SHELL: "/usr/bin/fish" })).toBe("fish");
    expect(defaultShellenvShell("darwin", { SHELL: "/opt/homebrew/bin/fish" })).toBe("fish");
    expect(defaultShellenvShell("linux", { SHELL: "/bin/csh" })).toBe("csh");
    expect(defaultShellenvShell("darwin", { SHELL: "/bin/tcsh" })).toBe("csh");
    expect(defaultShellenvShell("linux", { SHELL: "/bin/ksh" })).toBe("posix");
    expect(defaultShellenvShell("darwin", { SHELL: "/bin/zsh" })).toBe("posix");
  });

  test.each([
    ["/home/me/.config/fish/config.fish", "fish"],
    ["/home/me/.config/fish/conf.d/lando.fish", "fish"],
    ["/home/me/.cshrc", "csh"],
    ["/home/me/.tcshrc", "csh"],
    ["/home/me/.login", "csh"],
    ["/home/me/.profile", "posix"],
    ["/home/me/.zshrc", "posix"],
    ["/home/me/dotfiles/fish", "posix"],
    ["/home/me/.cshrc.local", "csh"],
    ["/home/me/.tcshrc.mine", "csh"],
    ["/home/me/.login.d", "csh"],
    ["/home/me/.cshrcx", "posix"],
    ["/home/me/.logins", "posix"],
  ] as const)("a LANDO_SHELL_PROFILE of %s takes %s syntax whatever $SHELL is", (profile, syntax) => {
    for (const shell of ["/bin/zsh", "/usr/bin/fish", "/bin/tcsh"]) {
      expect(shellProfileShellenvShell("linux", { SHELL: shell, LANDO_SHELL_PROFILE: profile })).toBe(syntax);
    }
  });

  test("without LANDO_SHELL_PROFILE the profile syntax follows $SHELL", () => {
    expect(shellProfileShellenvShell("linux", { SHELL: "/usr/bin/fish", LANDO_SHELL_PROFILE: "" })).toBe(
      "fish",
    );
    expect(shellProfileShellenvShell("darwin", { SHELL: "/bin/tcsh" })).toBe("csh");
    expect(shellProfileShellenvShell("linux", { SHELL: "/bin/bash" })).toBe("posix");
  });
});

describe("shellenv snippet rendering", () => {
  // An executable file on a mounted Windows drive does not guarantee working WSL interop.
  const gitBashRunnable = (executable: string, timeout = 5_000): boolean => {
    const marker = "lando-msys-probe";
    try {
      const result = Bun.spawnSync([executable, "--noprofile", "--norc", "-s"], {
        stdin: new TextEncoder().encode(`printf '%s' ${marker}\n`),
        stdout: "pipe",
        stderr: "ignore",
        timeout,
        killSignal: "SIGKILL",
      });
      return result.success && result.stdout.toString().trim() === marker;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" ||
          error.code === "EACCES" ||
          error.code === "ENOEXEC" ||
          error.code === "EPERM")
      )
        return false;
      throw error;
    }
  };

  test.skipIf(process.platform === "win32")(
    "Git Bash probe distinguishes runnable shells from unavailable executables",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-msys-probe-"));
      const executable = join(root, "bash.exe");
      try {
        expect(gitBashRunnable(executable)).toBe(false);
        await writeFile(executable, "MZ invalid executable\n", { mode: 0o755 });
        expect(Bun.which(executable)).not.toBeNull();
        expect(gitBashRunnable(executable)).toBe(false);
        await writeFile(executable, "#!/bin/sh\nprintf prefix-lando-msys-probe\n");
        expect(gitBashRunnable(executable)).toBe(false);
        await writeFile(executable, "#!/bin/sh\nexec /bin/sh\n");
        expect(gitBashRunnable(executable)).toBe(true);
        // Run the probe command but don't exit before its timeout.
        await writeFile(executable, "#!/bin/sh\n/bin/sh\nexec /bin/sleep 8\n");
        expect(gitBashRunnable(executable, 500)).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("Git Bash probe propagates unexpected launch errors", () => {
    expect(() => gitBashRunnable("invalid\0path")).toThrow();
  });

  const gitBash =
    process.platform === "win32"
      ? "C:/Program Files/Git/bin/bash.exe"
      : "/mnt/c/Program Files/Git/bin/bash.exe";
  test.skipIf(!["linux", "win32"].includes(process.platform) || !gitBashRunnable(gitBash))(
    "MSYS converts native Windows bin paths once and retains native data-root values",
    async () => {
      const nativeRoot = String.raw`C:\Lando User's\data $store [x]`;
      const nativeExe = String.raw`C:\Lando User's\current $store [x]\lando.exe`;
      const convertedBin = "/c/Lando User's/current $store [x]";
      const snippet = renderPosixShellenv(nativeRoot, nativeExe);
      for (const initialPath of ["/usr/bin:/bin", `/legacy:${convertedBin}:/usr/bin:/bin`]) {
        const script = [
          `PATH='${initialPath.replaceAll("'", "'\"'\"'")}'`,
          snippet,
          '_lando_first_path="$PATH"',
          snippet,
          `printf '%s\\n%s\\n%s' "$_lando_first_path" "$PATH" "$LANDO_USER_DATA_ROOT"`,
        ].join("\n");
        const proc = Bun.spawn([gitBash, "--noprofile", "--norc", "-s"], {
          stdin: new TextEncoder().encode(script),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        const [first, second, dataRoot] = stdout.split(/\r?\n/u);
        const expected = [
          convertedBin,
          ...initialPath.split(":").filter((entry) => entry !== convertedBin),
        ].join(":");
        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        expect(first).toBe(expected);
        expect(second).toBe(first);
        expect(dataRoot).toBe(nativeRoot);
      }
    },
  );

  test("native Windows POSIX paths leave PATH unchanged when cygpath is missing", async () => {
    const nativeRoot = String.raw`C:\Lando\data`;
    const snippet = renderPosixShellenv(nativeRoot, String.raw`C:\Lando\bin\lando.exe`);
    const proc = Bun.spawn(["/bin/sh", "-c", `${snippet}\nprintf '%s' "$PATH"`], {
      env: { PATH: "/no-cygpath" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toBe("/no-cygpath");
    expect(stderr).toContain("Lando PATH setup needs cygpath");
  });

  for (const initial of ["/a:/b", "/a:DIR:/b", "/a:DIRx:/b", "DIR:/a:/b", "/a:DIR:/b:DIR", ":/a:DIR:"]) {
    test(`promotes one selected directory and preserves other PATH elements with ${initial}`, async () => {
      const root = "/tmp/Lando User's $Data [x]";
      const dir = `${root}/bin`;
      const initialPath = initial.replaceAll("DIR", dir);
      const expected = [dir, ...initialPath.split(":").filter((entry) => entry !== dir)].join(":");
      const snippet = renderPosixShellenv(root);
      const proc = Bun.spawn(["/bin/sh", "-c", `${snippet}\n${snippet}\nprintf '%s' "$PATH"`], {
        env: { PATH: initialPath },
        stdout: "pipe",
        stderr: "pipe",
      });
      const result = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(result).toBe(expected);
      expect(result.split(":").filter((entry) => entry === dir)).toHaveLength(1);
    });
  }

  test("resolves the current lando before an older executable already first on PATH", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-shellenv-resolution-"));
    try {
      const current = join(root, "current");
      const legacy = join(root, "legacy");
      await mkdir(current);
      await mkdir(legacy);
      await writeFile(join(current, "lando"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await writeFile(join(legacy, "lando"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const snippet = renderPosixShellenv(join(root, "data"), join(current, "lando"));
      const proc = Bun.spawn(["/bin/sh", "-c", `${snippet}\n${snippet}\ncommand -v lando`], {
        env: { PATH: `${legacy}:${current}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect((await new Response(proc.stdout).text()).trim()).toBe(join(current, "lando"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["posix", POSIX_COMPLETION_STUB],
    ["fish", FISH_COMPLETION_STUB],
    ["powershell", POWERSHELL_COMPLETION_STUB],
  ] as const)("%s output, and so the profile block, turns completion on", (shell, stub) => {
    expect(renderShellenv(shell, "/opt/lando")).toContain(stub);
  });

  test("csh, which has no completion script, gets only its environment", () => {
    expect(renderShellenv("csh", "/opt/lando")).not.toContain("completion");
  });

  test("escapes POSIX paths with spaces and single quotes", () => {
    const snippet = renderPosixShellenv("/tmp/Lando User's Data");
    expect(snippet).toContain("export LANDO_USER_DATA_ROOT='/tmp/Lando User'\"'\"'s Data'");
    expect(snippet).toContain("_lando_shellenv_path='/tmp/Lando User'\"'\"'s Data/bin'");
  });

  test("escapes fish paths with spaces, single quotes, and backslashes", () => {
    const snippet = renderFishShellenv(String.raw`/tmp/Lando User's \Data`);
    expect(snippet).toContain(String.raw`set -gx LANDO_USER_DATA_ROOT '/tmp/Lando User\'s \\Data'`);
    expect(snippet).toContain(String.raw`set -l _lando_shellenv_path '/tmp/Lando User\'s \\Data/bin'`);
  });

  test("escapes csh paths with spaces, single quotes, and history characters", () => {
    const snippet = renderCshShellenv("/tmp/Lando User's Data!");
    expect(snippet).toContain(String.raw`setenv LANDO_USER_DATA_ROOT '/tmp/Lando User'\''s Data\!';`);
    expect(snippet).toContain(String.raw`set path = ( '/tmp/Lando User'\''s Data\!/bin' $path:q );`);
  });

  const hostileRoot = String.raw`/tmp/Lando User's $Data [x] \y!z`;
  const hostileBin = `${hostileRoot}/bin`;
  const pathCases = ["/a:/b", "/a:DIR:/b", "DIR:/a:/b", "/a:DIR:/b:DIR"].map((initial) =>
    initial.replaceAll("DIR", hostileBin),
  );
  const runShell = async (cmd: Array<string>, path: string | undefined) => {
    const proc = Bun.spawn(cmd, {
      env: path === undefined ? {} : { PATH: path },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };

  const fish = Bun.which("fish");
  test.skipIf(fish === null).each(pathCases)(
    "fish promotes one selected directory and preserves other PATH elements with %s",
    async (initialPath) => {
      const snippet = renderFishShellenv(hostileRoot);
      const result = await runShell(
        [
          fish as string,
          "--no-config",
          "-c",
          `${snippet}\n${snippet}\nprintf '%s\\n' "$PATH" $LANDO_USER_DATA_ROOT (set -n | string match '_lando_*')`,
        ],
        initialPath,
      );
      expect(result).toEqual({
        exitCode: 0,
        stderr: "",
        stdout: `${[hostileBin, ...initialPath.split(":").filter((entry) => entry !== hostileBin)].join(":")}\n${hostileRoot}\n`,
      });
    },
  );

  // A pattern-safe root takes the `!~` check; a root holding `[` takes the first-entry fallback.
  const patternSafeRoot = String.raw`/tmp/Lando User's $Data {x} \y!z`;
  for (const name of ["tcsh", "csh"]) {
    const csh = Bun.which(name);
    const loadCsh = async (root: string, initialPath: string | undefined) => {
      const directory = await mkdtemp(join(tmpdir(), "lando-shellenv-csh-"));
      try {
        const file = join(directory, "shellenv.csh");
        await writeFile(file, `${renderCshShellenv(root)}\n`);
        const show = 'set echo_style = none; echo "$PATH"; echo "$LANDO_USER_DATA_ROOT"';
        return await Promise.all(
          [`source ${file}`, `eval "\`/bin/cat ${file}\`"`].map((load) =>
            runShell([csh as string, "-f", "-c", `${load}; ${load}; ${show}`], initialPath),
          ),
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    };
    const casesFor = (root: string) =>
      ["/a:/b", "/a:DIR:/b", "DIR:/a:/b", "/a:DIR:/b:DIR", "/a:DIRx:/b:xDIR"].map((initial) =>
        initial.replaceAll("DIR", `${root}/bin`),
      );
    test.skipIf(csh === null).each(casesFor(patternSafeRoot))(
      `${name} adds the selected directory only when PATH lacks it, sourced or evaluated, with %s`,
      async (initialPath) => {
        const bin = `${patternSafeRoot}/bin`;
        const expected = initialPath.split(":").includes(bin) ? initialPath : `${bin}:${initialPath}`;
        for (const result of await loadCsh(patternSafeRoot, initialPath)) {
          expect(result).toEqual({ exitCode: 0, stderr: "", stdout: `${expected}\n${patternSafeRoot}\n` });
        }
      },
    );
    test.skipIf(csh === null)(
      `${name} exports PATH with the selected directory when PATH is unset`,
      async () => {
        const bin = `${patternSafeRoot}/bin`;
        for (const result of await loadCsh(patternSafeRoot, undefined)) {
          const [path] = result.stdout.split("\n");
          expect(result.exitCode).toBe(0);
          expect(path?.split(":")[0]).toBe(bin);
          expect(path?.split(":").filter((entry) => entry === bin)).toHaveLength(1);
        }
      },
    );
    test.skipIf(csh === null).each(casesFor(hostileRoot))(
      `${name} puts a directory holding glob characters first unless it already is, with %s`,
      async (initialPath) => {
        const expected = initialPath.startsWith(`${hostileBin}:`)
          ? initialPath
          : `${hostileBin}:${initialPath}`;
        for (const result of await loadCsh(hostileRoot, initialPath)) {
          expect(result).toEqual({ exitCode: 0, stderr: "", stdout: `${expected}\n${hostileRoot}\n` });
        }
      },
    );
  }

  for (const name of ["ksh", "ksh93", "mksh"]) {
    const ksh = Bun.which(name);
    test.skipIf(ksh === null).each(pathCases)(
      `${name} runs the POSIX snippet and promotes one selected directory with %s`,
      async (initialPath) => {
        const snippet = renderPosixShellenv(hostileRoot);
        const result = await runShell(
          [
            ksh as string,
            "-c",
            `${snippet}\n${snippet}\nprint -r -- "$PATH"\nprint -r -- "$LANDO_USER_DATA_ROOT"`,
          ],
          initialPath,
        );
        expect(result).toEqual({
          exitCode: 0,
          stderr: "",
          stdout: `${[hostileBin, ...initialPath.split(":").filter((entry) => entry !== hostileBin)].join(":")}\n${hostileRoot}\n`,
        });
      },
    );
  }

  test("escapes PowerShell paths with spaces and single quotes", () => {
    expect(renderPowerShellShellenv("C:/Users/Lando User's Data").split("\n").slice(0, 2).join("\n")).toBe(
      "$Env:LANDO_USER_DATA_ROOT = 'C:/Users/Lando User''s Data'\n" +
        "$Env:PATH = (@('C:/Users/Lando User''s Data/bin') + @($Env:PATH -split [IO.Path]::PathSeparator | Where-Object { $_ -ne 'C:/Users/Lando User''s Data/bin' })) -join [IO.Path]::PathSeparator",
    );
  });

  const posixPowershell = process.platform === "win32" ? null : Bun.which("pwsh");
  test.skipIf(posixPowershell === null)(
    "POSIX PowerShell preserves distinct directories differing only by case",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-shellenv-posix-powershell-"));
      try {
        const selected = "/opt/Lando/bin";
        const distinct = "/opt/lando/bin";
        const snippet = renderPowerShellShellenv(root, `${selected}/lando`);
        const script = [
          `$Env:PATH = '/other:${distinct}:${selected}'`,
          snippet,
          snippet,
          "[Console]::Write($Env:PATH)",
        ].join("\n");
        const result = await runCommand([
          posixPowershell as string,
          "-NoProfile",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe(`${selected}:/other:${distinct}`);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  const powershell = Bun.which("powershell.exe") ?? Bun.which("pwsh");
  const windowsShell = powershell?.toLowerCase().endsWith(".exe") === true;
  const current = windowsShell ? String.raw`C:\Lando User's\current` : "/tmp/Lando User's/current";
  const legacy = windowsShell ? String.raw`C:\legacy` : "/legacy";
  const delimiter = windowsShell ? ";" : ":";
  for (const initial of [
    [legacy, current],
    [current, legacy],
    [legacy, current, "", current],
    [legacy, current.toUpperCase(), current],
  ]) {
    test.skipIf(powershell === null || powershell === undefined)(
      `PowerShell promotes current directory idempotently from ${initial.join(delimiter)}`,
      async () => {
        const root = await mkdtemp(join(tmpdir(), "lando-shellenv-powershell-"));
        try {
          const executable = windowsShell ? `${current}\\lando.exe` : `${current}/lando`;
          const snippet = renderPowerShellShellenv(root, executable);
          const initialPath = initial.join(delimiter);
          const script = [
            `$Env:PATH = '${initialPath.replaceAll("'", "''")}'`,
            snippet,
            snippet,
            "[Console]::Write($Env:PATH)",
          ].join("\n");
          const result = await runCommand([
            powershell as string,
            "-NoProfile",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64"),
          ]);
          expect(result.exitCode).toBe(0);
          expect(result.stdout.trim()).toBe(
            [
              current,
              ...initial.filter((entry) =>
                windowsShell ? entry.toLowerCase() !== current.toLowerCase() : entry !== current,
              ),
            ].join(delimiter),
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  }
});

describe("shellenv profile blocks", () => {
  for (const shell of ["posix", "fish", "csh"] as const) {
    test.each([
      "/opt/lando",
      "/tmp/Lando User's $Data [x]",
      String.raw`/tmp/back\slash\!bang!`,
      String.raw`/tmp/quote\'d`,
      "/tmp/Lando\nData",
      "/tmp/it's\n!new\\\nline\n",
    ])(`uninstall reads back the data root %p from the ${shell} block setup writes`, (root) => {
      const block = landoShellenvBlock(renderShellenv(shell, root));

      expect(inspectShellenvBlocks(`before\n${block}\nafter\n`, (decoded) => decoded === root)).toEqual({
        content: "before\nafter\n",
        found: true,
        stripped: true,
        manual: false,
        foreignRoots: [],
      });
      expect(inspectShellenvBlocks(`${block}\n`, () => false)).toEqual({
        content: `${block}\n`,
        found: true,
        stripped: false,
        manual: false,
        foreignRoots: [root],
      });
    });
  }
});

const installFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando4-record-"));
  const custom = join(root, "custom ' $ [bin]");
  const paths = makeLandoPaths({ userDataRoot: root });
  const path = join(custom, "lando4");
  const bytes = "installed executable";
  const record = {
    version: 1 as const,
    data: {
      executable: {
        path,
        sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        channel: "dev",
        platform: "linux-x64",
      },
      shellProfiles: [],
    },
  };
  await mkdir(custom);
  await mkdir(join(root, "install"));
  await writeFile(path, bytes);
  await writeFile(paths.installRecordFile, JSON.stringify(record));
  return {
    root,
    custom,
    paths,
    record,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
};

describe("record-backed shellenv", () => {
  test("uses the owned custom directory in both shell renderings", async () => {
    await using fixture = await installFixture();
    const { root, custom, paths } = fixture;
    expect(shellenvBinDir(root, "/opt/manual/lando")).toBe(custom);
    const posix = renderPosixShellenv(root);
    const powershell = renderPowerShellShellenv(root);
    const proc = Bun.spawn(["/bin/sh", "-c", `${posix}\n${posix}\nprintf '%s' "$PATH"`], {
      env: { PATH: "/a:/b" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe(`${custom}:/a:/b`);
    expect(powershell).toContain(
      `Where-Object { $_ ${process.platform === "win32" ? "-ne" : "-cne"} '${custom.replaceAll("'", "''")}'`,
    );
    expect(powershell).toContain(`$Env:PATH = (@('${custom.replaceAll("'", "''")}'`);
    expect(posix + powershell).not.toContain(paths.binDir);
  });
  test("falls back to binDir only when the record is absent", async () => {
    await using fixture = await installFixture();
    await rm(fixture.paths.installRecordFile);
    expect(shellenvBinDir(fixture.root)).toBe(fixture.paths.binDir);
    expect(shellenvBinDir(fixture.root, "/opt/manual/lando")).toBe("/opt/manual");
  });
  for (const failure of ["json", "version", "schema", "digest", "symlink", "directory", "missing"] as const) {
    test(`fails closed with remediation when the record has ${failure} failure`, async () => {
      await using fixture = await installFixture();
      const { root, paths, record } = fixture;
      const file = paths.installRecordFile;
      switch (failure) {
        case "json":
          await writeFile(file, "{");
          break;
        case "version":
          await writeFile(file, JSON.stringify({ ...record, version: 2 }));
          break;
        case "schema":
          await writeFile(file, JSON.stringify({ ...record, extra: true }));
          break;
        case "digest":
          await writeFile(record.data.executable.path, "drifted");
          break;
        case "symlink":
          await rm(file);
          await symlink(record.data.executable.path, file);
          break;
        case "directory":
          await rm(file);
          await mkdir(file);
          break;
        case "missing":
          await rm(record.data.executable.path);
          break;
      }
      expect(() => shellenvBinDir(root, "/opt/manual/lando")).toThrow(
        expect.objectContaining({ _tag: "InstallRecordError" }),
      );
      for (const shellArgs of [[], ["--shell=powershell"]]) {
        const result = await runCommand(
          [process.execPath, "bin/lando.ts", "shellenv", ...shellArgs],
          coreRoot,
          {
            LANDO_USER_DATA_ROOT: root,
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_USER_CONF_ROOT: join(root, "conf"),
          },
        );
        expect(result.exitCode).not.toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("InstallRecordError");
        expect(result.stderr).toMatch(/remediation|repair|installer/iu);
      }
    });
  }
  test("treats a regular executable under a parent directory symlink as owned", async () => {
    await using fixture = await installFixture();
    const { root, custom, record, paths } = fixture;
    const alias = join(root, "alias");
    await symlink(custom, alias);
    const recordedPath = join(alias, "lando4");
    const candidate = {
      ...record,
      data: {
        ...record.data,
        executable: { ...record.data.executable, path: recordedPath },
      },
    };
    await writeFile(paths.installRecordFile, JSON.stringify(candidate));
    const expected = installRecordOwnsDestination(
      candidate,
      recordedPath,
      { isFile: true, isSymbolicLink: false, isDirectory: false, size: record.data.executable.size },
      record.data.executable.sha256,
    );
    expect(expected).toEqual({ owned: true });
    expect(shellenvBinDir(root)).toBe(alias);
  });
  test("accepts the pending candidate an interrupted update published (#2090)", async () => {
    await using fixture = await installFixture();
    const { root, custom, record, paths } = fixture;
    const candidate = "candidate executable v2";
    const pending = {
      sha256: new Bun.CryptoHasher("sha256").update(candidate).digest("hex"),
      size: candidate.length,
      releaseVersion: "4.3.0",
    };
    const withPending = {
      ...record,
      data: { ...record.data, executable: { ...record.data.executable, pending } },
    };
    await writeFile(paths.installRecordFile, JSON.stringify(withPending));
    // Interrupted before publication: the installed binary still owns.
    expect(shellenvBinDir(root)).toBe(custom);
    // Interrupted after publication, before refresh: the candidate owns.
    await writeFile(record.data.executable.path, candidate);
    expect(shellenvBinDir(root)).toBe(custom);
    // A digest/size pair split across candidates proves nothing.
    await writeFile(
      paths.installRecordFile,
      JSON.stringify({
        ...withPending,
        data: {
          ...withPending.data,
          executable: {
            ...withPending.data.executable,
            pending: { ...pending, size: record.data.executable.size },
          },
        },
      }),
    );
    expect(() => shellenvBinDir(root)).toThrow(
      expect.objectContaining({
        _tag: "InstallRecordError",
        detail: expect.stringContaining("size-mismatch"),
      }),
    );
    // A malformed pending entry is a schema failure, as in the engine.
    await writeFile(
      paths.installRecordFile,
      JSON.stringify({
        ...withPending,
        data: {
          ...withPending.data,
          executable: { ...withPending.data.executable, pending: { ...pending, extra: true } },
        },
      }),
    );
    expect(() => shellenvBinDir(root)).toThrow(
      expect.objectContaining({ _tag: "InstallRecordError", reason: "schema" }),
    );
  });
  test("agrees with the engine ownership predicate for owned and every rejection verdict", async () => {
    for (const reason of ["owned", "not-regular-file", "digest-mismatch", "size-mismatch"] as const) {
      await using fixture = await installFixture();
      const { record, root, paths } = fixture;
      const executable = record.data.executable;
      const destination = executable.path;
      const stat = {
        isFile: reason !== "not-regular-file",
        isSymbolicLink: false,
        isDirectory: reason === "not-regular-file",
        size: executable.size,
      };
      const digest = reason === "digest-mismatch" ? "0".repeat(64) : executable.sha256;
      const candidate = {
        ...record,
        data: {
          ...record.data,
          executable: {
            ...executable,
            size: reason === "size-mismatch" ? executable.size + 1 : executable.size,
          },
        },
      };
      await writeFile(paths.installRecordFile, JSON.stringify(candidate));
      if (reason === "not-regular-file") {
        await rm(destination);
        await mkdir(destination);
      }
      if (reason === "digest-mismatch") await writeFile(destination, "changed");
      const expected = installRecordOwnsDestination(candidate, destination, stat, digest);
      if (expected.owned) expect(shellenvBinDir(root)).toBe(fixture.custom);
      else
        expect(() => shellenvBinDir(root)).toThrow(
          expect.objectContaining({
            _tag: "InstallRecordError",
            detail: expect.stringContaining(expected.reason),
            remediation: expect.any(String),
          }),
        );
    }
  });
});
