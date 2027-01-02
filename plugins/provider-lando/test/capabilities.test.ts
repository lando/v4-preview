import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { composeKnobsForDialect } from "@lando/container-runtime/podman/compose-knobs";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import {
  decodeProviderCapabilities,
  introspectProviderCapabilities,
  linuxMvpCapabilities,
  macosMvpCapabilities,
  layer as makeProviderLayer,
  makeRuntimeProvider,
  mvpProviderCapabilities,
} from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { makeMemoryLogFileAccess } from "@lando/sdk/log-follow";
import { AbsolutePath, ProviderCapabilities } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { podmanMarkerResponse } from "./provider-fixture.ts";

const UNDECLARED_COMPOSE_CAPABILITY_FIELDS = [
  "composePreservedPaths",
  "fileSyncTargets",
  "privateStorageReclaim",
];

const EXPECTED_CAPABILITY_FIELDS = Object.keys(ProviderCapabilities.fields)
  .filter((field) => !UNDECLARED_COMPOSE_CAPABILITY_FIELDS.includes(field))
  .sort();

const EXPECTED_CAPABILITY_FIELDS_WITHOUT_HOST_PROXY = EXPECTED_CAPABILITY_FIELDS.filter(
  (field) => field !== "hostProxy",
);

const resolveRuntimeProvider = (
  options: Omit<Parameters<typeof makeProviderLayer>[0], "sanitizeAppliedPlan">,
) =>
  Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(makeProviderLayer({ sanitizeAppliedPlan: stripHostProxyRunLando, ...options })),
    ),
  );

const podmanApiForArch = (arch: string) => ({
  info: Effect.succeed({ host: { arch } }),
  ping: Effect.succeed(undefined),
});

describe("provider-lando capabilities", () => {
  test("declares native service init on each managed platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(mvpProviderCapabilities(platform, platform === "darwin" ? "arm64" : "x64").serviceInit).toBe(
        true,
      );
    }
  });
  test("reports that nothing schedules native health on Linux, and machines schedule it natively", () => {
    expect(mvpProviderCapabilities("linux", "x64").serviceHealth).toBe("none");
    for (const platform of ["darwin", "win32"] as const) {
      expect(mvpProviderCapabilities(platform, "arm64").serviceHealth).toBe("native");
    }
  });
  test("declares prepared-volume targets only under the complete managed Windows preparation gate", async () => {
    const appliedPlanState = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/lando-sync-capabilities"),
      ownerOnlyFileAccess,
    );
    const podmanApi = {
      ...podmanApiForArch("x64"),
      request: ({ method, path }: EngineHttpRequest) =>
        method === "GET" && path === "/volumes/lando-storage-identity-v1"
          ? Effect.succeed({ status: 404, body: "" })
          : Effect.die("Capability introspection must not prepare targets"),
    };
    const base = { platform: "win32" as const, providerSocketPath: "managed", appliedPlanState, podmanApi };
    const eligible = await resolveRuntimeProvider(base);
    expect(eligible.capabilities.fileSyncTargets).toBe("prepared-volume");
    expect(eligible.prepareFileSyncTargets).toBeDefined();
    const { appliedPlanState: _state, ...withoutState } = base;
    for (const options of [
      { ...base, platform: "linux" as const },
      { ...base, socketPath: "external" },
      withoutState,
      { ...base, podmanApi: podmanApiForArch("x64") },
    ]) {
      const provider = await resolveRuntimeProvider(options);
      expect(provider.capabilities.fileSyncTargets).toBeUndefined();
      expect(provider.prepareFileSyncTargets).toBeUndefined();
    }
  });
  test.each(["linux", "darwin", "win32"] as const)(
    "%s lets the router join app networks except on the Windows machine",
    async (platform) => {
      // The Windows published-port recovery proves router ownership from exactly one network.
      const supported = platform !== "win32";
      expect(mvpProviderCapabilities(platform, "x64").appNetworkAttach).toBe(supported ? true : undefined);
      const provider = await resolveRuntimeProvider({
        platform,
        providerSocketPath: "managed",
        podmanApi: podmanApiForArch("x64"),
      });
      expect(provider.capabilities.appNetworkAttach === true).toBe(supported);
      expect(provider.reconcileAppNetworks !== undefined).toBe(supported);
    },
  );
  test.each(["linux", "darwin", "win32"] as const)(
    "%s declares its dialect realizations except resource controls its runtime cannot enforce",
    (platform) => {
      expect(mvpProviderCapabilities(platform).composeKnobs?.supported).toEqual(
        composeKnobsForDialect("libpod").filter((key) => key !== "deploy.resources"),
      );
    },
  );
  test("advertises agentSocket bind-directory on linux and guest-bridge on darwin and win32", () => {
    // Given: native and managed-machine host platforms.
    const platforms = ["linux", "darwin", "win32", "wsl"] as const;
    // When: their platform capabilities are built.
    const sockets = platforms.map((platform) => mvpProviderCapabilities(platform).agentSocket);
    // Then: WSL stays native and machine hosts require a guest bridge.
    expect(sockets).toEqual([
      { delivery: "bind-directory" },
      { delivery: "guest-bridge" },
      { delivery: "guest-bridge" },
      { delivery: "bind-directory" },
    ]);
  });

  test("declares every ProviderCapabilities field for Linux and macOS", () => {
    const linux = mvpProviderCapabilities("linux");
    const macos = mvpProviderCapabilities("darwin");
    const windows = mvpProviderCapabilities("win32");

    expect(Object.keys(linux).sort()).toEqual(EXPECTED_CAPABILITY_FIELDS_WITHOUT_HOST_PROXY);
    expect(Object.keys(macos).sort()).toEqual(EXPECTED_CAPABILITY_FIELDS_WITHOUT_HOST_PROXY);
    expect(Object.keys(windows).sort()).toEqual(
      EXPECTED_CAPABILITY_FIELDS.filter((field) => field !== "appNetworkAttach"),
    );
    expect(linux.bindMountPerformance).toBe("native");
    expect(macos.bindMountPerformance).toBe("slow");
    expect(windows.bindMountPerformance).toBe("slow");
    expect(linux.sharedCrossAppNetwork).toBe(true);
    expect(macos.sharedCrossAppNetwork).toBe(true);
    expect(windows.sharedCrossAppNetwork).toBe(true);
    expect(linux.architectureEmulation).toBe(false);
    expect(macos.architectureEmulation).toBe(false);
    expect(windows.architectureEmulation).toBe(false);
    expect(linux.artifactBuild).toBe(true);
    expect(macos.artifactBuild).toBe(true);
    expect(windows.artifactBuild).toBe(true);
    expect(linux.composeProjectFields).toEqual({ supported: ["configs"] });
    expect(macos.composeProjectFields).toEqual({ supported: ["configs"] });
    expect(windows.composeProjectFields).toEqual({ supported: ["configs"] });
  });

  test("reports the rootful Windows default and the mode of an existing machine", async () => {
    expect(mvpProviderCapabilities("win32").rootless).toBe(false);
    expect(mvpProviderCapabilities("linux").rootless).toBe(true);
    expect(mvpProviderCapabilities("darwin").rootless).toBe(true);

    const rootlessWindows = await Effect.runPromise(
      introspectProviderCapabilities(
        { info: Effect.succeed({ host: { security: { rootless: true } } }), ping: Effect.void },
        "win32",
      ),
    );
    expect(rootlessWindows.rootless).toBe(true);
  });
  test("keeps WSL identity while using Linux-family capabilities", async () => {
    // Given: a provider constructed with WSL identity.
    // When: the runtime provider is resolved.
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "wsl",
      podmanApi: podmanApiForArch("x64"),
    });

    // Then: identity remains WSL and behavior matches Linux.
    expect(runtimeProvider.platform).toBe("wsl");
    expect(runtimeProvider.capabilities).toEqual({
      ...mvpProviderCapabilities("linux", "x64"),
      serviceLogSources: false,
    });
  });

  test("does not advertise host-proxy container targets without runtime API introspection", () => {
    expect(linuxMvpCapabilities.hostProxy).toBeUndefined();
    expect(macosMvpCapabilities.hostProxy).toBeUndefined();
    expect(mvpProviderCapabilities("win32").hostProxy?.containerTargets).toEqual([]);
  });

  test("does not advertise artifact builds without a Podman API client", async () => {
    const runtimeProvider = await resolveRuntimeProvider({ platform: "linux" });

    expect(runtimeProvider.capabilities.artifactBuild).toBe(false);
    expect(runtimeProvider.capabilities.artifactPull).toBe(false);
  });

  test("advertises artifact pull only when a Podman API client is wired", async () => {
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "linux",
      podmanApi: podmanApiForArch("x64"),
    });

    expect(runtimeProvider.capabilities.artifactPull).toBe(true);
  });

  test("declares the Linux ProviderCapabilities through the provider layer", async () => {
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "linux",
      podmanApi: podmanApiForArch("x64"),
    });

    expect(runtimeProvider.capabilities).toEqual({
      ...linuxMvpCapabilities,
      hostProxy: { containerTargets: [{ os: "linux", arch: "x64" }] },
      serviceLogSources: false,
    });
    expect(runtimeProvider.capabilities.bindMountPerformance).toBe(
      mvpProviderCapabilities("linux").bindMountPerformance,
    );
    expect(runtimeProvider.capabilities.sharedCrossAppNetwork).toBe(true);
    expect(Object.keys(runtimeProvider.capabilities).sort()).toEqual(EXPECTED_CAPABILITY_FIELDS);
  });

  test("advertises service log source following only when file access is injected", async () => {
    const fs = makeMemoryLogFileAccess();
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "linux",
      podmanApi: podmanApiForArch("x64"),
      logFileAccess: fs.access,
    });

    expect(runtimeProvider.capabilities.serviceLogSources).toBe(true);
  });

  test("advertises service log source following when a helper payload matches Podman info architecture", async () => {
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "linux",
      podmanApi: podmanApiForArch("x86_64"),
      resolveContainerHelper: () => Effect.die("provider construction resolved helper bytes"),
    });

    expect(runtimeProvider.capabilities.serviceLogSources).toBe(true);
  });

  test("does not advertise service log source following when Podman info architecture has no helper payload", async () => {
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "linux",
      podmanApi: podmanApiForArch("riscv64"),
      resolveContainerHelper: () => Effect.die("provider construction resolved helper bytes"),
    });

    expect(runtimeProvider.capabilities.serviceLogSources).toBe(false);
  });

  test("declares macOS support with slow bind mount performance", async () => {
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "darwin",
      arch: "arm64",
      podmanApi: podmanApiForArch("arm64"),
    });

    expect(runtimeProvider.platform).toBe("darwin");
    expect(runtimeProvider.capabilities).toEqual({
      ...macosMvpCapabilities,
      hostProxy: { containerTargets: [{ os: "linux", arch: "arm64" }] },
      serviceLogSources: false,
    });
    expect(runtimeProvider.capabilities.bindMounts).toBe(true);
    expect(runtimeProvider.capabilities.bindMountPerformance).toBe("slow");
  });

  test("declares Windows support with slow bind mount performance", async () => {
    const runtimeProvider = await resolveRuntimeProvider({ platform: "win32", arch: "arm64" });

    expect(runtimeProvider.platform).toBe("win32");
    expect(runtimeProvider.capabilities).toEqual({
      ...mvpProviderCapabilities("win32", "arm64"),
      artifactBuild: false,
      artifactPull: false,
      serviceLogSources: false,
    });
    expect(runtimeProvider.capabilities.bindMounts).toBe(true);
    expect(runtimeProvider.capabilities.bindMountPerformance).toBe("slow");
    expect(runtimeProvider.capabilities.providerExtensions).toEqual([]);
    expect(runtimeProvider.capabilities.hostProxy).toEqual({
      containerTargets: [{ os: "linux", arch: "arm64" }],
      tcpHostGateway: "host.containers.internal",
    });
  });

  test("uses Podman info architecture over injected host architecture", async () => {
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "linux",
      arch: "x64",
      podmanApi: podmanApiForArch("arm64"),
    });

    expect(runtimeProvider.capabilities.hostProxy?.containerTargets).toEqual([
      { os: "linux", arch: "arm64" },
    ]);
  });

  test("omits host-proxy container targets when Podman info omits architecture despite injected host architecture", async () => {
    const runtimeProvider = await resolveRuntimeProvider({
      platform: "linux",
      arch: "arm64",
      podmanApi: { info: Effect.succeed({ host: {} }), ping: Effect.succeed(undefined) },
    });

    expect(runtimeProvider.capabilities.hostProxy).toBeUndefined();
  });

  test("managed capability resolution leaves storage identity to the on-demand read", async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), "lando-managed-identity-"));
    try {
      const calls: string[] = [];
      let hostname = "first-engine";
      const runtimeRunDir = join(runtimeDir, "run");
      const providerSocketPath = join(runtimeRunDir, "podman.sock");
      const providerPidPath = join(runtimeRunDir, "podman.pid");
      const pid = 4321;
      await mkdir(runtimeRunDir);
      await writeFile(providerPidPath, String(pid));
      const options = {
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        arch: "arm64",
        providerSocketPath,
        providerPidPath,
        runtimeBinDir: join(runtimeDir, "bin"),
        runtimeStorageDir: join(runtimeDir, "storage"),
        runtimeRunDir,
        runtimeConfigDir: join(runtimeDir, "config"),
        podmanService: {
          launch: () => Effect.die("Status must not launch Podman"),
          isAlive: (observedPid: number) => Effect.succeed(observedPid === pid),
          isServiceProcess: (observedPid: number) => Effect.succeed(observedPid === pid),
          terminate: () => Effect.die("Status must not terminate Podman"),
        },
        podmanApiFactory: (socketPath: string) => {
          expect(socketPath).toBe(providerSocketPath);
          return {
            info: Effect.sync(() => {
              calls.push(hostname);
              return { host: { arch: "x86_64", hostname }, store: { graphRoot: "/storage" } };
            }),
            ping: Effect.sync(() => {
              calls.push("ping");
            }),
            request: ({ method, path }: EngineHttpRequest) =>
              Effect.sync(() => {
                calls.push(`${method} ${path}`);
                return podmanMarkerResponse();
              }),
          };
        },
      } as const;
      const runtimeProvider = await Effect.runPromise(makeRuntimeProvider(options));

      expect(runtimeProvider.capabilities.hostProxy?.containerTargets).toEqual([
        { os: "linux", arch: "arm64" },
      ]);
      expect(runtimeProvider.capabilities.dataRootResources).toBe(true);
      expect(runtimeProvider.engineIdentity).toBeUndefined();
      expect(calls).toEqual([]);

      expect(await Effect.runPromise(runtimeProvider.getRuntimeServiceStatus)).toMatchObject({
        socketReachable: true,
        ownedServiceProcess: true,
        socketPath: providerSocketPath,
        pid,
      });
      expect(runtimeProvider.engineIdentity).toBeUndefined();
      expect(calls).toEqual(["first-engine"]);

      hostname = "replacement-engine";
      const reselected = await Effect.runPromise(makeRuntimeProvider(options));
      expect(calls).toEqual(["first-engine"]);
      expect(reselected.engineIdentity).toBeUndefined();
      expect(await Effect.runPromise(reselected.getRuntimeServiceStatus)).toMatchObject({
        socketReachable: true,
        ownedServiceProcess: true,
        socketPath: providerSocketPath,
        pid,
      });
      expect(reselected.engineIdentity).toBeUndefined();
      expect(calls).toEqual(["first-engine", "replacement-engine"]);

      const readIdentity = reselected.readEngineIdentity;
      if (readIdentity === undefined) throw new Error("Missing readEngineIdentity");
      expect(await Effect.runPromise(readIdentity)).toMatchObject({ endpoint: providerSocketPath });
      expect(calls).toEqual(["first-engine", "replacement-engine", "GET /volumes/lando-storage-identity-v1"]);
    } finally {
      await rm(runtimeDir, { recursive: true, force: true });
    }
  });

  test("identifies an explicit external endpoint by its marker, not hostname or graph root", async () => {
    const socketPath = "/tmp/lando-external-podman.sock";
    let hostname = "first-engine";
    let markerUuid = "c58cacbb-4dbe-4f0b-bd86-8dc9bf9a390c";
    const calls: string[] = [];
    const options = {
      platform: "linux",
      socketPath,
      podmanApiFactory: (endpoint: string) => {
        expect(endpoint).toBe(socketPath);
        return {
          info: Effect.sync(() => {
            calls.push(hostname);
            return { host: { arch: "x86_64", hostname }, store: { graphRoot: "/storage" } };
          }),
          ping: Effect.void,
          request: ({ method, path }: EngineHttpRequest) =>
            method === "GET" && path === "/volumes/lando-storage-identity-v1"
              ? Effect.sync(() => podmanMarkerResponse(markerUuid))
              : Effect.die("Expected read-only marker lookup"),
        };
      },
    } as const;

    const first = await resolveRuntimeProvider(options);
    const originalIdentity = first.engineIdentity;
    if (originalIdentity === undefined) throw new Error("Expected marker-backed identity");
    expect(originalIdentity.endpoint).toBe(socketPath);
    expect(calls).toEqual(["first-engine"]);

    const injected = await resolveRuntimeProvider({
      platform: "linux",
      podmanApi: options.podmanApiFactory(socketPath),
    });
    expect(injected.engineIdentity).toEqual({
      endpoint: "unknown endpoint",
      fingerprint: originalIdentity.fingerprint,
    });

    hostname = "renamed-engine";
    const renamed = await resolveRuntimeProvider(options);
    expect(renamed.engineIdentity).toEqual(first.engineIdentity);

    markerUuid = "32f5a63e-1ffc-40ec-9823-52c4bdb13531";
    const replacement = await resolveRuntimeProvider(options);
    expect(replacement.engineIdentity).toMatchObject({ endpoint: socketPath });
    expect(replacement.engineIdentity?.fingerprint).not.toBe(first.engineIdentity?.fingerprint);
    expect(calls).toEqual(["first-engine", "first-engine", "renamed-engine", "renamed-engine"]);
  });

  test("does not launch a managed runtime while resolving provider capabilities", async () => {
    const calls: string[] = [];
    let ready = false;
    const coldRuntimeFailure = (operation: "ping" | "info") =>
      new ProviderUnavailableError({
        providerId: "lando",
        operation,
        message: `${operation} called before runtime launch`,
        remediation: "test only",
      });
    const provider = await resolveRuntimeProvider({
      platform: "linux",
      arch: "arm64",
      providerSocketPath: "/tmp/lando-managed-cold.sock",
      providerPidPath: "/tmp/lando-managed-cold.pid",
      runtimeStorageDir: "/tmp/lando-managed-storage",
      runtimeRunDir: "/tmp/lando-managed-run",
      runtimeConfigDir: "/tmp/lando-managed-config",
      podmanService: {
        launch: () =>
          Effect.sync(() => {
            calls.push("launch");
            ready = true;
            return 1234;
          }),
        isAlive: () => Effect.succeed(false),
        terminate: () => Effect.void,
      },
      podmanApiFactory: () => ({
        ping: Effect.gen(function* () {
          yield* Effect.sync(() => calls.push("ping"));
          if (!ready) return yield* Effect.fail(coldRuntimeFailure("ping"));
        }),
        info: Effect.gen(function* () {
          yield* Effect.sync(() => calls.push("info"));
          if (!ready) return yield* Effect.fail(coldRuntimeFailure("info"));
          return { host: { arch: "aarch64" } };
        }),
      }),
    });

    expect(calls).toEqual([]);
    expect(provider.capabilities.hostProxy?.containerTargets).toEqual([{ os: "linux", arch: "arm64" }]);
  });

  test("advertises Podman Desktop host alias for Windows TCP transport", () => {
    expect(mvpProviderCapabilities("win32").hostProxy).toEqual({
      containerTargets: [],
      tcpHostGateway: "host.containers.internal",
    });
  });

  test("decodes capabilities through the SDK schema", async () => {
    const capabilities = await Effect.runPromise(
      introspectProviderCapabilities({ info: Effect.succeed({}), ping: Effect.succeed(undefined) }, "linux"),
    );

    expect(capabilities).toEqual(mvpProviderCapabilities("linux"));
  });

  test("invalid capability payload fails with ProviderCapabilityError", async () => {
    const exit = await Effect.runPromiseExit(
      decodeProviderCapabilities({ ...linuxMvpCapabilities, bindMountPerformance: "fast" }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.cause.toString()).toContain("ProviderCapabilityError");
    }
  });
});
