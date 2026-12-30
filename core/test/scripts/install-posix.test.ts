import { describe, expect, test } from "bun:test";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { capturePty } from "../../../scripts/pty-capture.ts";
import {
  type InstallerFixture,
  installFinished,
  runBootstrap,
  shellStandIn,
  withInstallerFixture,
} from "./fixtures/installer.ts";

const supported = [
  ["Linux", "x86_64", "lando-linux-x64", "0"],
  ["Linux", "amd64", "lando-linux-x64", "0"],
  ["Linux", "aarch64", "lando-linux-arm64", "0"],
  ["Linux", "arm64", "lando-linux-arm64", "0"],
  ["Darwin", "x86_64", "lando-darwin-x64", "0"],
  ["Darwin", "arm64", "lando-darwin-arm64", "1"],
  ["Darwin", "x86_64", "lando-darwin-arm64", "1"],
] as const;

const platformEnv = async (
  fixture: InstallerFixture,
  [os, arch, libc, arm64 = "0"] = ["Linux", "x86_64", "glibc"],
) => {
  await Promise.all([
    writeFile(
      join(fixture.workspace, "uname"),
      `#!/bin/sh\ncase "$1" in -s) echo '${os}';; -m) echo '${arch}';; *) exit 1;; esac\n`,
      { mode: 0o755 },
    ),
    writeFile(join(fixture.workspace, "ldd"), `#!/bin/sh\necho '${libc}'\n`, { mode: 0o755 }),
    writeFile(
      join(fixture.workspace, "sysctl"),
      `#!/bin/sh\n[ "$*" = '-n hw.optional.arm64' ] && echo '${arm64}'\n`,
      {
        mode: 0o755,
      },
    ),
  ]);
  return { PATH: `${fixture.workspace}:${fixture.env.PATH ?? "/usr/bin:/bin"}` };
};

describe.skipIf(process.platform === "win32")("POSIX release bootstrap", () => {
  test.each(supported)("%s / %s selects and verifies %s", async (os, arch, artifact, arm64) => {
    await withInstallerFixture(async (fixture) => {
      await fixture.render();
      const env = await platformEnv(fixture, [os, arch, "glibc", arm64]);
      const result = await runBootstrap(["sh", fixture.posix], fixture, env);

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toContain(`Downloading Lando 4.0.0-dev.123 for ${artifact.slice(6)}...`);
      expect((await fixture.calls()).map(([selected, , ...args]) => [selected, ...args])).toEqual([
        [artifact, "meta:install"],
      ]);
      expect(await fixture.leftovers()).toEqual([]);
    });
  });

  test.each(["mismatched", "truncated"] as const)("%s executable bytes never run", async (kind) => {
    await withInstallerFixture(async (fixture) => {
      const artifact = "lando-linux-x64";
      const source = fixture.artifactPath(artifact);
      if (kind === "truncated") await appendFile(source, "# Release binary trailer\n");
      await fixture.render();
      if (kind === "truncated") await writeFile(source, shellStandIn(artifact));
      else await appendFile(source, "# Modified mirror bytes\n");
      const env = await platformEnv(fixture);

      const result = await runBootstrap(["sh", fixture.posix], fixture, {
        ...env,
        LANDO_INSTALL_RUN_SETUP: "1",
      });

      expect(result.exitCode).not.toBe(0);
      expect(await fixture.calls()).toEqual([]);
      expect(await fixture.leftovers()).toEqual([]);
    });
  });

  test.skipIf(!Bun.which("curl"))("honors curl configuration when downloading from a mirror", async () => {
    await withInstallerFixture(async (fixture) => {
      await fixture.render();
      await writeFile(join(fixture.workspace, ".curlrc"), 'header = "X-Lando-Test: allowed"\n');
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) =>
          request.headers.get("X-Lando-Test") === "allowed"
            ? new Response(Bun.file(fixture.artifactPath("lando-linux-x64")))
            : new Response(null, { status: 403 }),
      });
      try {
        const result = await runBootstrap(["sh", fixture.posix], fixture, {
          ...(await platformEnv(fixture)),
          CURL_HOME: fixture.workspace,
          LANDO_INSTALL_BASE_URL: server.url.href,
        });

        expect(result.exitCode, result.stderr).toBe(0);
        expect(await fixture.calls()).toHaveLength(1);
      } finally {
        await server.stop(true);
      }
    });
  });

  test("an incomplete installer piped to sh takes no action", async () => {
    await withInstallerFixture(async (fixture) => {
      await fixture.render();
      const script = (await readFile(fixture.posix, "utf8")).trimEnd().split("\n");
      const partial = join(fixture.workspace, "incomplete.sh");
      await writeFile(partial, `${script.slice(0, -1).join("\n")}\n`);
      const env = await platformEnv(fixture);

      await runBootstrap(["sh", "-c", 'cat "$1" | sh', "pipe-fixture", partial], fixture, {
        ...env,
        LANDO_INSTALL_RUN_SETUP: "1",
      });

      expect(await fixture.calls()).toEqual([]);
      expect(await fixture.leftovers()).toEqual([]);
    });
  });

  test("passes the install directory intact and runs setup from the installed copy", async () => {
    await withInstallerFixture(async (fixture) => {
      await fixture.render();
      const dir = join(fixture.workspace, `bin "quotes" $cash; & café`);
      const env = await platformEnv(fixture);
      const result = await runBootstrap(["sh", fixture.posix], fixture, {
        ...env,
        LANDO_INSTALL_DIR: dir,
        LANDO_INSTALL_ALLOW_DOWNGRADE: "1",
        LANDO_INSTALL_RUN_SETUP: "1",
        LANDO_INSTALL_NONINTERACTIVE: "1",
      });

      expect(result.exitCode, result.stderr).toBe(0);
      const calls = await fixture.calls();
      const staged = calls[0]?.[1] ?? "";
      expect(isAbsolute(staged)).toBe(true);
      expect(relative(fixture.temp, staged)).not.toMatch(/^\.\./u);
      expect(calls).toEqual([
        ["lando-linux-x64", staged, "meta:install", "--dir", dir, "--allow-downgrade"],
        ["lando-linux-x64", staged, "shellenv", "--shell=posix"],
        ["lando-linux-x64", join(dir, "lando"), "setup", "--yes"],
      ]);
      expect(await fixture.leftovers()).toEqual([]);
    });
  });

  test("explicit skip overrides explicit setup", async () => {
    await withInstallerFixture(async (fixture) => {
      await fixture.render();
      const env = await platformEnv(fixture);
      const result = await runBootstrap(["sh", fixture.posix], fixture, {
        ...env,
        LANDO_INSTALL_RUN_SETUP: "1",
        LANDO_INSTALL_SKIP_SETUP: "1",
      });

      expect(result.exitCode, result.stderr).toBe(0);
      expect((await fixture.calls()).map(([, , command]) => command)).toEqual(["meta:install"]);
    });
  });

  test.each([
    ["tty accepts interactive setup", "y", "", ["meta:install", "shellenv", "setup"], "unused"],
    ["tty defaults to no", "", "", ["meta:install"], "unused"],
    ["noninteractive suppresses the tty prompt", "y", "1", ["meta:install"], "y"],
  ] as const)(
    "%s with the installer piped on stdin",
    async (_, reply, noninteractive, commands, unread) => {
      await withInstallerFixture(async (fixture) => {
        await fixture.render();
        const env = await platformEnv(fixture);
        const cmd = [
          "sh",
          "-c",
          'cat "$1" | sh; status=$?; IFS= read -r answer; printf "%s" "$answer" > "$2"; exit "$status"',
          "pipe-fixture",
          fixture.posix,
          join(fixture.workspace, "tty-remainder"),
        ];
        const result = await capturePty(
          {
            cmd,
            cwd: fixture.workspace,
            env: { ...fixture.env, ...env, LANDO_INSTALL_NONINTERACTIVE: noninteractive },
          },
          {
            processTimeoutMs: 8_000,
            spawn: (options, callbacks) => {
              let output = "";
              let answered = false;
              return Bun.spawn({
                cmd: [...options.cmd],
                cwd: options.cwd,
                env: options.env,
                terminal: {
                  data: (terminal, data) => {
                    callbacks.data(data);
                    output += Buffer.from(data).toString();
                    if (!answered && output.includes(installFinished)) {
                      answered = true;
                      terminal.write(`${reply}\nunused\n`);
                    }
                  },
                  exit: () => callbacks.exit(),
                },
              });
            },
          },
        );

        expect(result.code, result.output).toBe(0);
        const calls = await fixture.calls();
        expect(calls.map(([, , command]) => command)).toEqual([...commands]);
        if (commands.some((command) => command === "setup")) {
          expect(calls.at(-1)?.slice(1)).toEqual([join(fixture.workspace, "default bin", "lando"), "setup"]);
        }
        expect(await readFile(join(fixture.workspace, "tty-remainder"), "utf8")).toBe(unread);
      });
    },
    12_000,
  );

  test.each([
    ["Linux", "riscv64", "glibc"],
    ["Linux", "x86_64", "musl"],
  ])("refuses unsupported %s / %s / %s", async (os, arch, libc) => {
    await withInstallerFixture(async (fixture) => {
      await fixture.render();
      const env = await platformEnv(fixture, [os, arch, libc]);

      const result = await runBootstrap(["sh", fixture.posix], fixture, env);

      expect(result.exitCode).not.toBe(0);
      expect(await fixture.calls()).toEqual([]);
      expect(await fixture.leftovers()).toEqual([]);
    });
  });

  test.each([
    ["install", "23", "0", 23, ["meta:install"]],
    ["setup", "0", "37", 37, ["meta:install", "shellenv", "setup"]],
  ] as const)(
    "propagates %s failure and removes the staged executable",
    async (_, install, setup, status, commands) => {
      await withInstallerFixture(async (fixture) => {
        await fixture.render();
        const env = await platformEnv(fixture);
        const result = await runBootstrap(["sh", fixture.posix], fixture, {
          ...env,
          FIXTURE_INSTALL_STATUS: install,
          FIXTURE_SETUP_STATUS: setup,
          LANDO_INSTALL_RUN_SETUP: "1",
        });

        expect(result.exitCode, result.stderr).toBe(status);
        expect((await fixture.calls()).map(([, , command]) => command)).toEqual([...commands]);
        expect(await fixture.leftovers()).toEqual([]);
      });
    },
  );
});
