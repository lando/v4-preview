import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedPodmanSocketUrl } from "@lando/container-runtime/podman/managed-invocation";
import type { ManagedRuntimeDirFsSeam } from "@lando/container-runtime/podman/managed-runtime-base";
import { prepareManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";

import {
  type PodmanServiceRunner,
  RuntimeLaunchError,
  buildPodmanServiceArgs,
  isManagedPodmanServiceArgv,
  makeSystemPodmanServiceRunner,
  podmanServiceLogPath,
} from "../src/podman-service-runner.ts";

describe("PodmanServiceRunner", () => {
  test("buildPodmanServiceArgs emits canonical podman system service argv with private-root flags and unix socket bind", () => {
    const spec = buildPodmanServiceArgs({
      podmanBin: "/data/runtime/bin/podman",
      storageDir: "/data/runtime/storage",
      runRoot: "/data/runtime/run",
      configDir: "/data/runtime/config",
      socketPath: "/data/runtime/run/podman.sock",
      privateRuntimeDir: "/private/selected-runtime",
    });

    expect(spec.command).toBe("/data/runtime/bin/podman");
    expect(spec.env).toMatchObject({
      CONTAINERS_CONF: "/data/runtime/config/containers.conf",
      CONTAINERS_REGISTRIES_CONF: "/data/runtime/config/registries.conf",
      XDG_CONFIG_HOME: "/data/runtime/config",
      DISABLE_HC_SYSTEMD: "true",
      XDG_RUNTIME_DIR: "/private/selected-runtime",
    });
    expect(spec.env?.PATH?.startsWith("/data/runtime/bin")).toBe(true);
    expect(spec.cwd).toBe("/data/runtime/run");
    expect(spec.args).toEqual([
      "--root",
      "/data/runtime/storage",
      "--runroot",
      "/data/runtime/run",
      "--config",
      "/data/runtime/config",
      "--storage-opt",
      "overlay.mount_program=/data/runtime/bin/fuse-overlayfs",
      "system",
      "service",
      "--time=0",
      "unix:///data/runtime/run/podman.sock",
    ]);
    expect(spec.socketPath).toBe("/data/runtime/run/podman.sock");
  });

  test("buildPodmanServiceArgs always prepends runtime/bin so netavark can find nft", () => {
    const spec = buildPodmanServiceArgs({
      podmanBin: "/data/runtime/bin/podman",
      storageDir: "/data/runtime/storage",
      runRoot: "/data/runtime/run",
      configDir: "/data/runtime/config",
      socketPath: "/data/runtime/run/podman.sock",
      privateRuntimeDir: undefined,
    });

    expect(spec.env?.PATH?.startsWith("/data/runtime/bin")).toBe(true);
    if (process.env.PATH !== undefined && process.env.PATH.length > 0) {
      expect(spec.env?.PATH).toContain(process.env.PATH);
    }
  });

  test("isManagedPodmanServiceArgv matches canonical and legacy argv without storage-opt", () => {
    const spec = buildPodmanServiceArgs({
      podmanBin: "/data/runtime/bin/podman",
      storageDir: "/data/runtime/storage",
      runRoot: "/data/runtime/run",
      configDir: "/data/runtime/config",
      socketPath: "/data/runtime/run/podman.sock",
      privateRuntimeDir: undefined,
    });
    const canonical = [spec.command, ...spec.args];
    const legacy = [
      spec.command,
      "--root",
      "/data/runtime/storage",
      "--runroot",
      "/data/runtime/run",
      "--config",
      "/data/runtime/config",
      "system",
      "service",
      "--time=0",
      "unix:///data/runtime/run/podman.sock",
    ];

    expect(isManagedPodmanServiceArgv(canonical, spec)).toBe(true);
    expect(isManagedPodmanServiceArgv(legacy, spec)).toBe(true);
    expect(
      isManagedPodmanServiceArgv(
        [
          spec.command,
          "--root",
          "/other",
          "--runroot",
          "/data/runtime/run",
          "--config",
          "/data/runtime/config",
          "system",
          "service",
          "--time=0",
          "unix:///data/runtime/run/podman.sock",
        ],
        spec,
      ),
    ).toBe(false);
  });

  test("buildPodmanServiceArgs binds unix://<socketPath> and keeps the service alive with --time=0", () => {
    const spec = buildPodmanServiceArgs({
      podmanBin: "/data/runtime/bin/podman",
      storageDir: "/data/runtime/storage",
      runRoot: "/data/runtime/run",
      configDir: "/data/runtime/config",
      socketPath: "/data/runtime/run/podman.sock",
      privateRuntimeDir: undefined,
    });

    expect(spec.args).toContain("--time=0");
    expect(spec.args.at(-1)).toBe("unix:///data/runtime/run/podman.sock");
  });

  test("system runner launches Podman with managed config and runtime bin prepended to PATH", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-service-runner-"));
    const previousHost = process.env.CONTAINER_HOST;
    process.env.CONTAINER_HOST = "unix:///hostile.sock";
    try {
      let launchedEnv: Readonly<Record<string, string | undefined>> | undefined;
      let launchedCwd: string | undefined;
      const runner = makeSystemPodmanServiceRunner(
        (_argv, options) => {
          launchedEnv = options.env;
          launchedCwd = options.cwd;
          return { pid: 4321 };
        },
        (_runtimeDir, resolved) => Effect.succeed(resolved.privateRuntimeDir ?? "/wrong/runtime"),
      );
      const runRoot = join(dir, "run");
      const spec = buildPodmanServiceArgs({
        podmanBin: "/data/runtime/bin/podman",
        storageDir: "/data/runtime/storage",
        runRoot,
        configDir: "/data/runtime/config",
        socketPath: join(dir, "podman.sock"),
        privateRuntimeDir: "/private/test-runtime",
      });

      const pid = await Effect.runPromise(runner.launch(spec));

      expect(pid).toBe(4321);
      expect(launchedEnv?.CONTAINERS_CONF).toBe("/data/runtime/config/containers.conf");
      expect(launchedEnv?.CONTAINERS_REGISTRIES_CONF).toBe("/data/runtime/config/registries.conf");
      expect(launchedEnv?.XDG_CONFIG_HOME).toBe("/data/runtime/config");
      expect(launchedEnv?.XDG_RUNTIME_DIR).toBe("/private/test-runtime");
      expect(launchedEnv?.CONTAINER_HOST).toBeUndefined();
      expect(launchedEnv?.PATH?.startsWith("/data/runtime/bin")).toBe(true);
      expect(launchedCwd).toBe(runRoot);
      if (process.env.PATH !== undefined && process.env.PATH.length > 0) {
        expect(launchedEnv?.PATH).toContain(process.env.PATH);
      }
    } finally {
      if (previousHost === undefined) Reflect.deleteProperty(process.env, "CONTAINER_HOST");
      else process.env.CONTAINER_HOST = previousHost;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("buildPodmanServiceArgs uses the invocation env PATH rather than process.env", () => {
    const spec = buildPodmanServiceArgs({
      podmanBin: "/data/runtime/bin/podman",
      storageDir: "/data/runtime/storage",
      runRoot: "/data/runtime/run",
      configDir: "/data/runtime/config",
      socketPath: "/data/runtime/run/podman.sock",
      privateRuntimeDir: "/private/runtime",
      env: { PATH: "/invocation/bin" },
    });

    expect(spec.env?.PATH).toBe("/data/runtime/bin:/invocation/bin");
  });

  test("system runner launches with the invocation host env, not process.env", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-service-hostenv-"));
    try {
      let launchedEnv: Readonly<Record<string, string | undefined>> | undefined;
      const invocationEnv = {
        HOME: "/invocation/home",
        LANG: "cy_GB.UTF-8",
        PATH: "/invocation/bin",
        CONTAINER_HOST: "unix:///hostile.sock",
      };
      const runner = makeSystemPodmanServiceRunner(
        (_argv, options) => {
          launchedEnv = options.env;
          return { pid: 4321 };
        },
        (_runtimeDir, resolved) => Effect.succeed(resolved.privateRuntimeDir ?? "/wrong/runtime"),
        undefined,
        invocationEnv,
      );
      const spec = {
        command: "/bin/true",
        args: ["--runroot", join(dir, "run")],
        env: { XDG_RUNTIME_DIR: "/private/runtime" },
        socketPath: join(dir, "podman.sock"),
      };

      await Effect.runPromise(runner.launch(spec));

      expect(launchedEnv?.HOME).toBe("/invocation/home");
      expect(launchedEnv?.LANG).toBe("cy_GB.UTF-8");
      expect(launchedEnv?.CONTAINER_HOST).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an explicitly absent carried resolution fails with its candidates and never re-resolves", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-service-absent-"));
    try {
      const rejected = [{ path: "/run/user/1000", reason: "shared-group-writable", mode: "0775" }] as const;
      const dyingFs: ManagedRuntimeDirFsSeam = {
        realpath: () => Effect.die("must not re-resolve a base"),
        stat: () => Effect.die("must not re-resolve a base"),
        lstat: () => Effect.die("must not inspect a private dir"),
        mkdir: () => Effect.die("must not create a private dir"),
        chmod: () => Effect.die("must not chmod a private dir"),
      };
      const spawnCalls: string[] = [];
      const runner = makeSystemPodmanServiceRunner(
        (argv) => {
          spawnCalls.push(...argv);
          return { pid: 1 };
        },
        (runtimeDir, resolved) =>
          prepareManagedRuntimeDir(runtimeDir, { fs: dyingFs, getuid: () => 1000 }, resolved),
      );
      const spec = {
        command: "/bin/true",
        args: ["--runroot", join(dir, "run")],
        socketPath: join(dir, "podman.sock"),
      };

      const failure = await Effect.runPromise(
        runner.launch(spec, undefined, { privateRuntimeDir: undefined, rejected }).pipe(Effect.flip),
      );

      expect(spawnCalls).toEqual([]);
      expect(failure).toBeInstanceOf(RuntimeLaunchError);
      expect(failure).toMatchObject({
        details: {
          prerequisite: "xdg-runtime-dir",
          candidates: rejected,
        },
      });
      expect(failure.cause).toBeInstanceOf(ProviderUnavailableError);
      expect(failure.cause).toMatchObject({
        details: {
          prerequisite: "xdg-runtime-dir",
          candidates: rejected,
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("system runner writes managed service output to a service log", async () => {
    // Given: a managed service command that writes startup evidence to stderr.
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-service-runner-"));
    try {
      const runner = makeSystemPodmanServiceRunner();
      const spec = {
        command: "/bin/sh",
        args: ["-c", "echo boom >&2; exit 1"],
        socketPath: join(dir, "podman.sock"),
      };

      // When: the service is launched by the system runner.
      const pid = await Effect.runPromise(runner.launch(spec));
      await Effect.runPromise(runner.waitForExit?.(pid) ?? Effect.die("exit observer missing"));

      // Then: stderr lands in the fresh service log next to the runtime socket.
      const content = await readFile(podmanServiceLogPath(spec.socketPath), "utf8");
      expect(content).toContain("boom");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("system runner truncates the service log for each fresh launch", async () => {
    // Given: a previous service log contains stale startup evidence.
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-service-runner-"));
    try {
      const runner = makeSystemPodmanServiceRunner();
      const socketPath = join(dir, "podman.sock");
      const logPath = podmanServiceLogPath(socketPath);
      await writeFile(logPath, "old failure\n");
      const spec = {
        command: "/bin/sh",
        args: ["-c", "echo fresh >&2; exit 1"],
        socketPath,
      };

      // When: a new service launch starts.
      const pid = await Effect.runPromise(runner.launch(spec));
      await Effect.runPromise(runner.waitForExit?.(pid) ?? Effect.die("exit observer missing"));

      // Then: the log contains only the new launch evidence.
      const content = await readFile(logPath, "utf8");
      expect(content).toContain("fresh");
      expect(content).not.toContain("old failure");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a delegated launch wraps the exact service argv and keeps the launched PID through the exec chain", async () => {
    // Given: a stand-in launcher that, like `systemd-run --scope`, records its environment and
    // execs the command after `--` in the same process.
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-scope-launch-"));
    const launcher = join(dir, "systemd-run");
    const launcherEnv = join(dir, "launcher.env");
    await writeFile(
      launcher,
      `#!/bin/sh\nenv > '${launcherEnv}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`,
    );
    await chmod(launcher, 0o755);
    const runRoot = join(dir, "run");
    const ready = join(dir, "ready.fifo");
    await Bun.$`mkfifo ${ready}`;
    const spec = {
      command: "/bin/sh",
      args: ["-c", 'echo ready > "$1"; while :; do sleep 1; done', "sh", ready, "--runroot", runRoot],
      env: { XDG_RUNTIME_DIR: "/private/scope-runtime", DISABLE_HC_SYSTEMD: "true" },
      socketPath: join(dir, "podman.sock"),
    };
    let launchedArgv: ReadonlyArray<string> = [];
    const runner = makeSystemPodmanServiceRunner(
      (argv, options) => {
        launchedArgv = argv;
        return Bun.spawn([...argv], options);
      },
      (_runtimeDir, resolved) => Effect.succeed(resolved.privateRuntimeDir ?? "/wrong"),
      () => Effect.succeed(255),
    );
    const previousBus = process.env.DBUS_SESSION_BUS_ADDRESS;
    process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/4242/bus";
    try {
      // When: the launcher hands over to the service, which then reports ready.
      const pid = await Effect.runPromise(
        runner.launch(spec, { systemdRun: launcher, userRuntimeDir: "/run/user/4242" }),
      );
      expect((await readFile(ready, "utf8")).trim()).toBe("ready");

      // Then: the launcher is the outer argv, `/bin/sh` restores the private dir, then the exact argv.
      expect(launchedArgv).toEqual([
        launcher,
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "-p",
        "Delegate=yes",
        "--expand-environment=no",
        "--description=Lando managed Podman runtime",
        "--",
        "/bin/sh",
        "-c",
        'export XDG_RUNTIME_DIR="$1"; shift; exec "$@"',
        "lando-podman-scope",
        "/private/scope-runtime",
        spec.command,
        ...spec.args,
      ]);
      expect(await Effect.runPromise(runner.isServiceProcess?.(pid, spec) ?? Effect.succeed(false))).toBe(
        true,
      );
      const environ = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
      expect(environ).toContain("XDG_RUNTIME_DIR=/private/scope-runtime");
      const outer = await readFile(launcherEnv, "utf8");
      expect(outer).toContain("XDG_RUNTIME_DIR=/run/user/4242");
      expect(outer).not.toContain("DBUS_SESSION_BUS_ADDRESS");

      // And the exit observer still belongs to the launched PID.
      await Effect.runPromise(runner.terminate(pid));
      expect(
        await Effect.runPromise(runner.waitForExit?.(pid) ?? Effect.die("exit observer missing")),
      ).not.toBe(0);
    } finally {
      if (previousBus === undefined) Reflect.deleteProperty(process.env, "DBUS_SESSION_BUS_ADDRESS");
      else process.env.DBUS_SESSION_BUS_ADDRESS = previousBus;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a delegated launch handles '=' in the managed Podman binary and runtime paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-scope-eq-"));
    const launcher = join(dir, "systemd-run");
    await writeFile(launcher, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    await chmod(launcher, 0o755);
    const dataRoot = join(dir, "root=with=equals");
    const binDir = join(dataRoot, "runtime", "bin");
    const runRoot = join(dataRoot, "runtime", "run");
    await mkdir(binDir, { recursive: true });
    await mkdir(runRoot, { recursive: true });
    const ready = join(dir, "ready.fifo");
    await Bun.$`mkfifo ${ready}`;
    // Symlink an ELF executable whose path contains '=' so `/proc/<pid>/cmdline` keeps argv[0] intact
    // (a '#!' script would be rewritten by the kernel to `/bin/sh <script>`).
    const podmanLink = join(binDir, "podman=stub");
    await symlink("/bin/sh", podmanLink);
    const spec = {
      command: podmanLink,
      args: [
        "-c",
        'printf "%s" "$XDG_RUNTIME_DIR" > "$1"; trap \'kill $p 2>/dev/null; exit 0\' TERM; sleep 60 & p=$!; wait $p',
        "sh",
        ready,
        "--runroot",
        runRoot,
      ],
      env: { XDG_RUNTIME_DIR: "/private/dir=with=equals", DISABLE_HC_SYSTEMD: "true" },
      socketPath: join(runRoot, "podman.sock"),
    };
    const runner = makeSystemPodmanServiceRunner(
      (argv, options) => Bun.spawn([...argv], options),
      (_runtimeDir, resolved) => Effect.succeed(resolved.privateRuntimeDir ?? "/wrong"),
      () => Effect.succeed(255),
    );
    try {
      const pid = await Effect.runPromise(
        runner.launch(spec, { systemdRun: launcher, userRuntimeDir: "/run/user/4242" }),
      );
      expect(await readFile(ready, "utf8")).toBe("/private/dir=with=equals");
      expect(await Effect.runPromise(runner.isServiceProcess?.(pid, spec) ?? Effect.succeed(false))).toBe(
        true,
      );
      await Effect.runPromise(runner.terminate(pid));
      await Effect.runPromise(runner.waitForExit?.(pid) ?? Effect.die("exit observer missing"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("encodes %, %20, # and spaces in socket URLs and recognizes both encoded and pre-fix raw daemons", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-podman-socket-encode-"));
    try {
      const socketPath = "/tmp/lando%zz%20# root/runtime/run/podman.sock";
      const spec = buildPodmanServiceArgs({
        podmanBin: "/tmp/lando%zz%20# root/runtime/bin/podman",
        storageDir: "/tmp/lando%zz%20# root/runtime/storage",
        runRoot: "/tmp/lando%zz%20# root/runtime/run",
        configDir: "/tmp/lando%zz%20# root/runtime/config",
        socketPath,
        privateRuntimeDir: "/private/encoded-runtime",
      });

      expect(spec.args.at(-1)).toBe("unix:///tmp/lando%25zz%2520%23%20root/runtime/run/podman.sock");
      expect(spec.socketPath).toBe(socketPath);

      const encodedArgv = [spec.command, ...spec.args];
      const rawLegacyArgv = [spec.command, ...spec.args.slice(0, -1), `unix://${socketPath}`];
      const otherSocketArgv = [spec.command, ...spec.args.slice(0, -1), "unix:///tmp/other/podman.sock"];

      expect(isManagedPodmanServiceArgv(encodedArgv, spec)).toBe(true);
      expect(isManagedPodmanServiceArgv(rawLegacyArgv, spec)).toBe(true);
      expect(isManagedPodmanServiceArgv(otherSocketArgv, spec)).toBe(false);

      // Verify live process check recognizes a pre-fix raw unix:// cmdline as our service process.
      const ready = join(dir, "ready.fifo");
      await Bun.$`mkfifo ${ready}`;
      const podmanLink = join(dir, "podman");
      await symlink("/bin/sh", podmanLink);
      const liveSpec = {
        command: podmanLink,
        args: ["-c", 'echo ok > "$1"; read _', "sh", ready, managedPodmanSocketUrl(socketPath)],
        env: { XDG_RUNTIME_DIR: "/private/encoded-runtime" },
        socketPath,
      };
      const legacyProc = Bun.spawn(
        [liveSpec.command, ...liveSpec.args.slice(0, -1), `unix://${socketPath}`],
        {
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      try {
        expect((await readFile(ready, "utf8")).trim()).toBe("ok");
        const runner = makeSystemPodmanServiceRunner();
        expect(
          await Effect.runPromise(
            runner.isServiceProcess?.(legacyProc.pid, liveSpec) ?? Effect.succeed(false),
          ),
        ).toBe(true);
      } finally {
        legacyProc.kill("SIGKILL");
        await legacyProc.exited;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("PodmanServiceRunner interface is usable with a fake runner", async () => {
    const fakeRunner: PodmanServiceRunner = {
      launch: () => Effect.succeed(4321),
      isAlive: () => Effect.succeed(true),
      terminate: () => Effect.void,
    };

    const pid = await Effect.runPromise(
      fakeRunner.launch({
        command: "/data/runtime/bin/podman",
        args: ["system", "service", "--time=0", "unix:///data/runtime/run/podman.sock"],
        socketPath: "/data/runtime/run/podman.sock",
      }),
    );
    const isAlive = await Effect.runPromise(fakeRunner.isAlive(4321));
    const terminateResult = await Effect.runPromise(fakeRunner.terminate(4321));

    expect(pid).toBe(4321);
    expect(isAlive).toBe(true);
    expect(terminateResult).toBeUndefined();
  });
});
