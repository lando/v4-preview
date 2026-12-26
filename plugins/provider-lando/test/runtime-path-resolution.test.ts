import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { type PodmanApiClient, type PodmanServiceRunner, makeRuntimeProvider } from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { catatonitFixture, installCatatonitFixture } from "./fixtures/catatonit.ts";
import { installLinuxRuntimeFixture } from "./support/installed-runtime-fixture.ts";

const fakeServiceRunner: PodmanServiceRunner = {
  launch: () => Effect.succeed(4242),
  isAlive: () => Effect.succeed(false),
  isServiceProcess: () => Effect.succeed(false),
  terminate: () => Effect.void,
};

describe("provider-lando runtime path resolution", () => {
  test("uses providerSocketPath as the default socket when LANDO_TEST_PODMAN_SOCKET is unset", async () => {
    const previousSocket = process.env.LANDO_TEST_PODMAN_SOCKET;
    Reflect.deleteProperty(process.env, "LANDO_TEST_PODMAN_SOCKET");
    const tempDir = await mkdtemp(join(tmpdir(), "lando-runtime-paths-"));
    const observedSockets: string[] = [];
    const init = catatonitFixture();
    try {
      await installLinuxRuntimeFixture(join(tempDir, "runtime", "bin"));
      await installCatatonitFixture(join(tempDir, "runtime", "bin"), init);
      const providerSocketPath = join(tempDir, "runtime", "run", "podman.sock");
      const providerPidPath = join(tempDir, "runtime", "run", "podman.pid");
      const podmanApiFactory = (socketPath: string): PodmanApiClient => {
        observedSockets.push(socketPath);
        return { info: Effect.succeed({}), ping: Effect.succeed(undefined) };
      };
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "linux",
          artifactDownload: () =>
            Effect.die("native init helper ships in the bundle and is never downloaded"),
          _catatonitPackage: init.pkg,
          podmanApiFactory,
          podmanService: fakeServiceRunner,
          providerSocketPath,
          providerPidPath,
          runtimeBinDir: join(tempDir, "runtime", "bin"),
          runtimeStorageDir: join(tempDir, "runtime", "storage"),
          runtimeRunDir: join(tempDir, "runtime", "run"),
          runtimeConfigDir: join(tempDir, "runtime", "config"),
          rootlessProbes: {
            probe: () => ({
              subidConfigured: true,
              subidRangeSufficient: true,
              subidRangesDisjoint: true,
              hasUidmapTools: true,
              cgroupsV2Delegated: true,
              xdgRuntimeDir: {
                privateRuntimeDir: "/run/user/1000/lando-test",
                base: "/run/user/1000",
                rejected: [],
              },
            }),
          },
        }),
      );

      await Effect.runPromiseExit(provider.ensureReady ?? Effect.die("managed readiness is missing"));

      expect(observedSockets).toEqual([providerSocketPath]);
      expect(await readFile(providerPidPath, "utf8")).toBe("4242");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
      if (previousSocket === undefined) Reflect.deleteProperty(process.env, "LANDO_TEST_PODMAN_SOCKET");
      else process.env.LANDO_TEST_PODMAN_SOCKET = previousSocket;
    }
  });

  test("ignores LANDO_TEST_PODMAN_SOCKET in production and uses the injected managed socket", async () => {
    const previousSocket = process.env.LANDO_TEST_PODMAN_SOCKET;
    process.env.LANDO_TEST_PODMAN_SOCKET = "/tmp/should-never-be-used.sock";
    const tempDir = await mkdtemp(join(tmpdir(), "lando-runtime-paths-env-"));
    const observedSockets: string[] = [];
    const init = catatonitFixture();
    try {
      await installLinuxRuntimeFixture(join(tempDir, "runtime", "bin"));
      await installCatatonitFixture(join(tempDir, "runtime", "bin"), init);
      const providerSocketPath = join(tempDir, "runtime", "run", "podman.sock");
      const providerPidPath = join(tempDir, "runtime", "run", "podman.pid");
      const podmanApiFactory = (socketPath: string): PodmanApiClient => {
        observedSockets.push(socketPath);
        return { info: Effect.succeed({}), ping: Effect.succeed(undefined) };
      };
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "linux",
          artifactDownload: () =>
            Effect.die("native init helper ships in the bundle and is never downloaded"),
          _catatonitPackage: init.pkg,
          podmanApiFactory,
          podmanService: fakeServiceRunner,
          providerSocketPath,
          providerPidPath,
          runtimeBinDir: join(tempDir, "runtime", "bin"),
          runtimeStorageDir: join(tempDir, "runtime", "storage"),
          runtimeRunDir: join(tempDir, "runtime", "run"),
          runtimeConfigDir: join(tempDir, "runtime", "config"),
          rootlessProbes: {
            probe: () => ({
              subidConfigured: true,
              subidRangeSufficient: true,
              subidRangesDisjoint: true,
              hasUidmapTools: true,
              cgroupsV2Delegated: true,
              xdgRuntimeDir: {
                privateRuntimeDir: "/run/user/1000/lando-test",
                base: "/run/user/1000",
                rejected: [],
              },
            }),
          },
        }),
      );

      await Effect.runPromiseExit(provider.ensureReady ?? Effect.die("managed readiness is missing"));

      expect(observedSockets).toEqual([providerSocketPath]);
      expect(observedSockets).not.toContain("/tmp/should-never-be-used.sock");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
      if (previousSocket === undefined) Reflect.deleteProperty(process.env, "LANDO_TEST_PODMAN_SOCKET");
      else process.env.LANDO_TEST_PODMAN_SOCKET = previousSocket;
    }
  });

  test("win32 managed runtime uses the Podman machine API pipe", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lando-runtime-paths-win32-"));
    const observedSockets: string[] = [];
    try {
      await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "win32",
          podmanApiFactory: (socketPath) => {
            observedSockets.push(socketPath);
            return { info: Effect.succeed({}), ping: Effect.succeed(undefined) };
          },
          providerSocketPath: join(tempDir, "runtime", "run", "podman.sock"),
          providerPidPath: join(tempDir, "runtime", "run", "podman.pid"),
          runtimeBinDir: join(tempDir, "runtime", "bin"),
          runtimeStorageDir: join(tempDir, "runtime", "storage"),
          runtimeRunDir: join(tempDir, "runtime", "run"),
          runtimeConfigDir: join(tempDir, "runtime", "config"),
        }),
      );

      expect(observedSockets).toEqual(["\\\\.\\pipe\\podman-lando"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("win32 managed setup skips Linux rootless probes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lando-runtime-setup-win32-"));
    let rootlessProbeCount = 0;
    const machineCalls: string[] = [];
    let machineStatus: "missing" | "running" = "missing";
    const machine = {
      inspect: Effect.sync(() => {
        machineCalls.push("inspect");
        return machineStatus;
      }),
      create: Effect.sync(() => machineCalls.push("create")).pipe(Effect.asVoid),
      start: Effect.sync(() => {
        machineCalls.push("start");
        machineStatus = "running";
      }),
      stop: Effect.void,
      upgrade: Effect.void,
      teardown: Effect.void,
    };
    try {
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "win32",
          podmanApi: { info: Effect.succeed({ version: { Version: "6.0.2" } }), ping: Effect.void },
          podmanCommand: { version: Effect.succeed("podman version 6.0.2") },
          podmanMachine: machine,
          providerSocketPath: join(tempDir, "runtime", "run", "podman.sock"),
          providerPidPath: join(tempDir, "runtime", "run", "podman.pid"),
          runtimeBinDir: join(tempDir, "runtime", "bin"),
          runtimeStorageDir: join(tempDir, "runtime", "storage"),
          runtimeRunDir: join(tempDir, "runtime", "run"),
          runtimeConfigDir: join(tempDir, "runtime", "config"),
          rootlessProbes: {
            probe: () => {
              rootlessProbeCount++;
              return {
                subidConfigured: false,
                subidRangeSufficient: false,
                subidRangesDisjoint: false,
                hasUidmapTools: false,
                cgroupsV2Delegated: false,
                xdgRuntimeDir: { privateRuntimeDir: undefined, base: undefined, rejected: [] },
              };
            },
          },
        }),
      );
      await Effect.runPromise(Effect.scoped(provider.setup({ force: false })));
      expect(machineCalls).toEqual(["inspect", "create", "start", "inspect"]);
      expect(rootlessProbeCount).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
  test("darwin managed runtime fails without bundled machine tooling instead of falling back to system Podman", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lando-runtime-paths-darwin-missing-"));
    try {
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "darwin",
          arch: "arm64",
          podmanApiFactory: () => ({ info: Effect.succeed({}), ping: Effect.succeed(undefined) }),
          podmanService: fakeServiceRunner,
          providerSocketPath: join(tempDir, "runtime", "run", "podman.sock"),
          providerPidPath: join(tempDir, "runtime", "run", "podman.pid"),
          runtimeStorageDir: join(tempDir, "runtime", "storage"),
          runtimeRunDir: join(tempDir, "runtime", "run"),
          runtimeConfigDir: join(tempDir, "runtime", "config"),
        }),
      );

      const exit = await Effect.runPromiseExit(
        provider.ensureReady ?? Effect.die("managed readiness is missing"),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
          expect(failure.value.message).toContain("Podman machine runner is required");
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("darwin managed runtime resolves machine commands from the bundled Podman path", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lando-runtime-paths-darwin-bundle-"));
    try {
      const runtimeBinDir = join(tempDir, "runtime", "bin");
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "darwin",
          arch: "arm64",
          podmanApiFactory: () => ({ info: Effect.succeed({}), ping: Effect.succeed(undefined) }),
          podmanService: fakeServiceRunner,
          providerSocketPath: join(tempDir, "runtime", "run", "podman.sock"),
          providerPidPath: join(tempDir, "runtime", "run", "podman.pid"),
          runtimeBinDir,
          runtimeStorageDir: join(tempDir, "runtime", "storage"),
          runtimeRunDir: join(tempDir, "runtime", "run"),
          runtimeConfigDir: join(tempDir, "runtime", "config"),
        }),
      );

      const exit = await Effect.runPromiseExit(
        provider.ensureReady ?? Effect.die("managed readiness is missing"),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
          expect(failure.value.message).toContain("Podman machine inspect failed");
          expect(String(failure.value.cause)).toContain(`${runtimeBinDir}/podman`);
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
