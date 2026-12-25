import { describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect, Fiber } from "effect";

import {
  type ManagedPodmanVersionSpawn,
  PodmanNotInstalledError,
  makeManagedLinuxPodmanCommandRunner,
  managedMachineCliEnv,
  setupProviderLando,
} from "../src/setup.ts";

const withTempDir = async (prefix: string, body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const writeExecutable = async (path: string, script: string): Promise<string> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, script, "utf8");
  await chmod(path, 0o755);
  return path;
};

const streamFromText = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      if (text.length > 0) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

const parseKeyValueLines = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
};

describe("managed machine/version CLI spawn env", () => {
  test("drops Podman redirect and pause-control variables", () => {
    const env = managedMachineCliEnv({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      USER: "dev",
      LANG: "C.UTF-8",
      HTTP_PROXY: "http://proxy.example",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      CONTAINER_HOST: "unix:///nonexistent.sock",
      CONTAINER_CONNECTION: "hostile",
      CONTAINER_SSHKEY: "/tmp/key",
      CONTAINER_PASSPHRASE: "secret",
      CONTAINER_PROXY: "socks5://proxy",
      PODMAN_CONNECTIONS_CONF: "/tmp/connections.json",
      CONTAINERS_CONF_OVERRIDE: "/tmp/override.conf",
      _PODMAN_PAUSE: "1",
      PODMAN_NO_PAUSE_PROCESS: "1",
      _CONTAINERS_USERNS_CONFIGURED: "1",
      _CONTAINERS_ROOTLESS_UID: "1000",
      _CONTAINERS_ROOTLESS_GID: "1000",
      STORAGE_OPTS: "should-remain-as-unlisted-host-var-is-kept-for-machine-cli",
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/dev");
    expect(env.USER).toBe("dev");
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.HTTP_PROXY).toBe("http://proxy.example");
    expect(env.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
    // Machine CLI uses a denylist, so ordinary host vars stay.
    expect(env.STORAGE_OPTS).toBe("should-remain-as-unlisted-host-var-is-kept-for-machine-cli");
    for (const key of [
      "CONTAINER_HOST",
      "CONTAINER_CONNECTION",
      "CONTAINER_SSHKEY",
      "CONTAINER_PASSPHRASE",
      "CONTAINER_PROXY",
      "PODMAN_CONNECTIONS_CONF",
      "CONTAINERS_CONF_OVERRIDE",
      "_PODMAN_PAUSE",
      "PODMAN_NO_PAUSE_PROCESS",
      "_CONTAINERS_USERNS_CONFIGURED",
      "_CONTAINERS_ROOTLESS_UID",
      "_CONTAINERS_ROOTLESS_GID",
    ]) {
      expect(env).not.toHaveProperty(key);
    }
  });

  test("injected spawn seam verifies isolated env, 0700 probeDir, and cleanup on success and failure", async () => {
    const runtimeBinDir = "/opt/lando/runtime/bin";
    const podmanBin = `${runtimeBinDir}/podman`;
    const hostileEnv = {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      CONTAINERS_CONF: "/host/bad-containers.conf",
      CONTAINERS_STORAGE_CONF: "/host/bad-storage.conf",
      CONTAINERS_REGISTRIES_CONF: "/host/bad-registries.conf",
      STORAGE_OPTS: "overlay.mount_program=/host/evil",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/9999/bus",
      XDG_CONFIG_HOME: "/host/xdg-config",
      XDG_RUNTIME_DIR: "/host/xdg-runtime",
      HOME: "/host/home",
      TMPDIR: "/host/tmp",
      LD_PRELOAD: "/nonexistent/evil-preload.so",
      CONTAINER_HOST: "unix:///host/evil.sock",
    };

    let capturedArgv: ReadonlyArray<string> | undefined;
    let capturedEnv: Readonly<Record<string, string>> | undefined;
    let observedMode: number | undefined;
    let existedDuringSpawn = false;
    const successSpawn: ManagedPodmanVersionSpawn = (argv, options) => {
      capturedArgv = argv;
      capturedEnv = options.env;
      const probeDir = options.env.HOME;
      if (probeDir !== undefined) {
        existedDuringSpawn = existsSync(probeDir);
        observedMode = statSync(probeDir).mode & 0o777;
      }
      return {
        stdout: streamFromText("podman version 6.0.2\n"),
        stderr: streamFromText(""),
        exited: Promise.resolve(0),
        exitCode: 0,
        kill: () => undefined,
      };
    };

    const version = await Effect.runPromise(
      makeManagedLinuxPodmanCommandRunner(podmanBin, runtimeBinDir, hostileEnv, successSpawn).version,
    );

    expect(version).toBe("podman version 6.0.2");
    expect(capturedArgv).toEqual([podmanBin, "--version"]);
    expect(capturedEnv).toBeDefined();
    const probeDir = capturedEnv?.HOME;
    expect(probeDir).toBeDefined();
    if (probeDir === undefined || capturedEnv === undefined) throw new Error("expected captured probeDir");
    expect(existedDuringSpawn).toBe(true);
    if (process.platform !== "win32") expect(observedMode).toBe(0o700);
    expect(probeDir).not.toBe("/host/home");
    expect(capturedEnv.TMPDIR).toBe(probeDir);
    expect(capturedEnv.XDG_RUNTIME_DIR).toBe(probeDir);
    expect(capturedEnv.XDG_CONFIG_HOME).toBe(`${probeDir}/config`);
    expect(capturedEnv.XDG_DATA_HOME).toBe(`${probeDir}/data`);
    expect(capturedEnv.CONTAINERS_CONF).toBe("/dev/null");
    expect(capturedEnv.CONTAINERS_STORAGE_CONF).toBe("/dev/null");
    expect(capturedEnv.CONTAINERS_REGISTRIES_CONF).toBe("/dev/null");
    expect(capturedEnv.PATH).toBe(`${runtimeBinDir}${delimiter}/usr/bin:/bin`);
    expect(capturedEnv.LANG).toBe("C.UTF-8");
    for (const forbidden of ["STORAGE_OPTS", "DBUS_SESSION_BUS_ADDRESS", "LD_PRELOAD", "CONTAINER_HOST"]) {
      expect(capturedEnv).not.toHaveProperty(forbidden);
    }
    expect(existsSync(probeDir)).toBe(false);

    let failedProbeDir: string | undefined;
    const failureSpawn: ManagedPodmanVersionSpawn = (_argv, options) => {
      failedProbeDir = options.env.HOME;
      return {
        stdout: streamFromText(""),
        stderr: streamFromText("broken binary\n"),
        exited: Promise.resolve(125),
        exitCode: 125,
        kill: () => undefined,
      };
    };
    const failed = await Effect.runPromise(
      makeManagedLinuxPodmanCommandRunner(podmanBin, runtimeBinDir, hostileEnv, failureSpawn).version.pipe(
        Effect.result,
      ),
    );
    expect(failed._tag).toBe("Failure");
    if (failed._tag === "Failure") {
      expect(failed.failure).toBeInstanceOf(PodmanNotInstalledError);
      expect(failed.failure.cause).toMatchObject({ exitCode: 125, stderr: "broken binary\n" });
    }
    expect(failedProbeDir).toBeDefined();
    if (failedProbeDir !== undefined) expect(existsSync(failedProbeDir)).toBe(false);
  });

  test("injected spawn seam kills child with SIGKILL and removes probeDir on interruption", async () => {
    const runtimeBinDir = "/opt/lando/runtime/bin";
    const podmanBin = `${runtimeBinDir}/podman`;
    let probeDir: string | undefined;
    const killSignals: Array<number | NodeJS.Signals | undefined> = [];
    const started = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<number>();
    let exitCode: number | null = null;

    const hangingSpawn: ManagedPodmanVersionSpawn = (_argv, options) => {
      probeDir = options.env.HOME;
      started.resolve();
      return {
        stdout: null,
        stderr: null,
        exited: exited.promise,
        get exitCode() {
          return exitCode;
        },
        kill: (signal) => {
          killSignals.push(signal);
          exitCode = 137;
          exited.resolve(137);
        },
      };
    };

    const runner = makeManagedLinuxPodmanCommandRunner(
      podmanBin,
      runtimeBinDir,
      { PATH: "/usr/bin:/bin" },
      hangingSpawn,
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runner.version);
        yield* Effect.promise(() => started.promise);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(killSignals).toEqual(["SIGKILL"]);
    expect(probeDir).toBeDefined();
    if (probeDir !== undefined) expect(existsSync(probeDir)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "rejects a non-executable bundled POSIX podman as missing bundle tooling before spawn",
    () =>
      withTempDir("lando-setup-nonexec-podman-", async (root) => {
        const runtimeBinDir = join(root, "runtime", "bin");
        const podmanBin = join(runtimeBinDir, "podman");
        await mkdir(runtimeBinDir, { recursive: true });
        await writeFile(podmanBin, "#!/bin/sh\necho 'podman version 6.0.2'\n", "utf8");
        await chmod(podmanBin, 0o644);

        const result = await Effect.runPromise(
          setupProviderLando({
            platform: "linux",
            runtimeBinDir,
            skipSocketProbe: true,
            managedRuntimeSetup: () => Effect.void,
          }).pipe(Effect.result),
        );

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
          if (!(result.failure instanceof ProviderUnavailableError)) return;
          expect(result.failure.message).toBe(
            "The installed Lando runtime bundle does not provide Podman tooling for linux.",
          );
          expect(result.failure.details).toEqual({ platform: "linux", podmanBin });
        }
      }),
  );

  test.each(["linux", "wsl"] as const).skipIf(process.platform === "win32")(
    "isolates bundled %s podman --version probe from hostile host env and cleans up probeDir",
    (platform) =>
      withTempDir(`lando-setup-probe-${platform}-`, async (root) => {
        const runtimeBinDir = join(root, "runtime", "bin");
        const envCapturePath = join(root, "captured.env");
        await writeExecutable(
          join(runtimeBinDir, "podman"),
          `#!/bin/sh\nenv > '${envCapturePath}'\nmkdir -p "$HOME/libpod"\necho 'podman version 6.0.2'\n`,
        );

        const result = await Effect.runPromise(
          setupProviderLando({
            platform,
            runtimeBinDir,
            skipSocketProbe: true,
            managedRuntimeSetup: () => Effect.void,
            env: {
              PATH: "/usr/bin:/bin",
              LANG: "C.UTF-8",
              CONTAINERS_CONF: "/host/bad-containers.conf",
              CONTAINERS_STORAGE_CONF: "/host/bad-storage.conf",
              CONTAINERS_REGISTRIES_CONF: "/host/bad-registries.conf",
              STORAGE_OPTS: "overlay.mount_program=/host/evil",
              DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/9999/bus",
              XDG_CONFIG_HOME: "/host/xdg-config",
              XDG_RUNTIME_DIR: "/host/xdg-runtime",
              HOME: "/host/home",
              TMPDIR: "/host/tmp",
              LD_PRELOAD: "/nonexistent/evil-preload.so",
              CONTAINER_HOST: "unix:///host/evil.sock",
            },
          }),
        );

        expect(result.podmanVersion).toBe("6.0.2");
        const captured = parseKeyValueLines(await readFile(envCapturePath, "utf8"));
        const probeDir = captured.HOME;
        expect(probeDir).toBeDefined();
        if (probeDir === undefined) throw new Error("expected probe HOME");
        expect(probeDir).not.toBe("/host/home");
        expect(captured.TMPDIR).toBe(probeDir);
        expect(captured.XDG_RUNTIME_DIR).toBe(probeDir);
        expect(captured.XDG_CONFIG_HOME).toBe(`${probeDir}/config`);
        expect(captured.XDG_DATA_HOME).toBe(`${probeDir}/data`);
        expect(captured.CONTAINERS_CONF).toBe("/dev/null");
        expect(captured.CONTAINERS_STORAGE_CONF).toBe("/dev/null");
        expect(captured.CONTAINERS_REGISTRIES_CONF).toBe("/dev/null");
        expect(captured.PATH).toBe(`${runtimeBinDir}:/usr/bin:/bin`);
        expect(captured.LANG).toBe("C.UTF-8");
        for (const forbidden of [
          "STORAGE_OPTS",
          "DBUS_SESSION_BUS_ADDRESS",
          "LD_PRELOAD",
          "CONTAINER_HOST",
        ]) {
          expect(captured).not.toHaveProperty(forbidden);
        }
        expect(existsSync(probeDir)).toBe(false);
      }),
  );

  test.skipIf(process.platform === "win32")(
    "cleans up ephemeral probeDir on non-zero exit and preserves stderr/exitCode in failure cause",
    () =>
      withTempDir("lando-setup-probe-fail-", async (root) => {
        const runtimeBinDir = join(root, "runtime", "bin");
        const probeDirRecord = join(root, "probe-dir.txt");
        const podmanBin = await writeExecutable(
          join(runtimeBinDir, "podman"),
          `#!/bin/sh\nprintf '%s' "$HOME" > '${probeDirRecord}'\necho 'broken binary' >&2\nexit 125\n`,
        );

        const result = await Effect.runPromise(
          setupProviderLando({
            platform: "linux",
            runtimeBinDir,
            skipSocketProbe: true,
            managedRuntimeSetup: () => Effect.void,
            env: { PATH: "/usr/bin:/bin" },
          }).pipe(Effect.result),
        );

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.message).toContain(`Podman executable at ${podmanBin} failed to launch`);
          expect(result.failure.cause).toMatchObject({
            exitCode: 125,
            stderr: expect.stringContaining("broken binary"),
          });
        }
        const probeDir = await readFile(probeDirRecord, "utf8");
        expect(probeDir.length).toBeGreaterThan(0);
        expect(existsSync(probeDir)).toBe(false);
      }),
  );

  test.skipIf(process.platform === "win32")(
    "kills a hanging bundled Linux version probe and removes probeDir on fiber interruption",
    () =>
      withTempDir("lando-setup-probe-interrupt-", async (root) => {
        const runtimeBinDir = join(root, "runtime", "bin");
        const readyFifo = join(root, "ready.fifo");
        const probeDirRecord = join(root, "probe-dir.txt");
        await Bun.$`mkfifo ${readyFifo}`;
        const podmanBin = await writeExecutable(
          join(runtimeBinDir, "podman"),
          `#!/bin/sh\nprintf '%s' "$HOME" > '${probeDirRecord}'\necho started > '${readyFifo}'\nexec sleep 60\n`,
        );

        const runner = makeManagedLinuxPodmanCommandRunner(podmanBin, runtimeBinDir, {
          PATH: "/usr/bin:/bin",
        });
        await Effect.runPromise(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(runner.version);
            yield* Effect.promise(async () => {
              expect((await readFile(readyFifo, "utf8")).trim()).toBe("started");
            });
            yield* Fiber.interrupt(fiber);
          }),
        );

        const probeDir = await readFile(probeDirRecord, "utf8");
        expect(probeDir.length).toBeGreaterThan(0);
        expect(existsSync(probeDir)).toBe(false);
      }),
  );

  test
    .each([
      { label: "system CLI (no runtimeBinDir)", platform: "linux" as const, bundled: false },
      { label: "darwin bundled machine CLI", platform: "darwin" as const, bundled: true },
      { label: "win32 bundled machine CLI", platform: "win32" as const, bundled: true },
    ])
    .skipIf(process.platform === "win32")(
    "$label retains managedMachineCliEnv instead of Linux probe isolation",
    ({ platform, bundled }) =>
      withTempDir(`lando-setup-cli-env-${platform}-`, async (root) => {
        const binDir = join(root, "bin");
        const envCapturePath = join(root, "captured.env");
        const binName = bundled && platform === "win32" ? "podman.exe" : "podman";
        await writeExecutable(
          join(binDir, binName),
          `#!/bin/sh\nenv > '${envCapturePath}'\necho 'podman version 6.0.2'\n`,
        );

        const result = await Effect.runPromise(
          setupProviderLando({
            platform,
            arch: platform === "darwin" ? "arm64" : "x64",
            ...(bundled ? { runtimeBinDir: binDir } : {}),
            skipSocketProbe: true,
            ...(platform === "darwin" || platform === "win32"
              ? {
                  podmanMachine: {
                    inspect: Effect.succeed("running"),
                    create: Effect.void,
                    start: Effect.void,
                    stop: Effect.void,
                    upgrade: Effect.void,
                    teardown: Effect.void,
                  },
                }
              : {}),
            env: {
              PATH: `${binDir}:/usr/bin:/bin`,
              HOME: "/host/home",
              XDG_CONFIG_HOME: "/host/xdg-config",
              STORAGE_OPTS: "preserved-for-machine-and-system-cli",
              CONTAINER_HOST: "unix:///should-be-stripped.sock",
            },
          }),
        );

        expect(result.podmanVersion).toBe("6.0.2");
        const captured = parseKeyValueLines(await readFile(envCapturePath, "utf8"));
        expect(captured.HOME).toBe("/host/home");
        expect(captured.XDG_CONFIG_HOME).toBe("/host/xdg-config");
        expect(captured.STORAGE_OPTS).toBe("preserved-for-machine-and-system-cli");
        expect(captured).not.toHaveProperty("CONTAINER_HOST");
      }),
  );
});
