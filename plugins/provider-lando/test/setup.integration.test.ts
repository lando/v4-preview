import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import {
  type ArtifactDownload,
  PodmanMachinePrerequisiteError,
  PodmanNotInstalledError,
  PodmanSocketUnreachableError,
  ProviderBundleChecksumError,
  RUNTIME_BUNDLE_MANIFEST_ENV,
  WindowsMachinePrerequisiteError,
  ensureMacOSPodmanMachine,
  ensureWindowsPodmanMachine,
  layer as makeProviderLayer,
  makeRuntimeProvider,
  makeSystemPodmanMachineRunner,
  providerStatePath,
  setupProviderLando,
  stopMacOSPodmanMachine,
  stopWindowsPodmanMachine,
  teardownMacOSPodmanMachine,
  teardownWindowsPodmanMachine,
  upgradeMacOSPodmanMachine,
  upgradeWindowsPodmanMachine,
} from "@lando/provider-lando";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import { RuntimeProvider } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
import type { PodmanMachineRunner, PodmanMachineStatus } from "../src/setup.ts";

const podmanCommand = (version: string) => ({ version: Effect.succeed(version) });
const nftDeb = {
  url: "https://deb.debian.org/debian/pool/main/n/nftables/nftables_1.1.3-1_amd64.deb",
  expectedSha256: "a".repeat(64),
  directory: "/tmp/nft-downloads",
  filename: "nftables_1.1.3-1_amd64.deb",
  allowFileSource: false,
} as const;
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const withoutRuntimeBundleManifestEnv = async <A>(run: () => Promise<A>): Promise<A> => {
  const previous = process.env[RUNTIME_BUNDLE_MANIFEST_ENV];
  delete process.env[RUNTIME_BUNDLE_MANIFEST_ENV];
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      delete process.env[RUNTIME_BUNDLE_MANIFEST_ENV];
    } else {
      process.env[RUNTIME_BUNDLE_MANIFEST_ENV] = previous;
    }
  }
};

const machineRunner = (status: PodmanMachineStatus, calls: string[]): PodmanMachineRunner => ({
  inspect: Effect.sync(() => {
    calls.push("inspect");
    return status;
  }),
  create: Effect.sync(() => calls.push("create")).pipe(Effect.asVoid),
  start: Effect.sync(() => calls.push("start")).pipe(Effect.asVoid),
  stop: Effect.sync(() => calls.push("stop")).pipe(Effect.asVoid),
  upgrade: Effect.sync(() => calls.push("upgrade")).pipe(Effect.asVoid),
  teardown: Effect.sync(() => calls.push("teardown")).pipe(Effect.asVoid),
});

describe("provider-lando setup", () => {
  test("fails with remediation when Podman is not installed", async () => {
    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "linux",
        podmanCommand: { version: Effect.fail(new PodmanNotInstalledError()) },
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        expect(failure.value).toBeInstanceOf(PodmanNotInstalledError);
        expect(failure.value.remediation).toContain("Install Podman >=");
      }
    }
  });

  test("fails with remediation when the Podman socket is not reachable", async () => {
    const previousSocket = process.env.LANDO_TEST_PODMAN_SOCKET;
    delete process.env.LANDO_TEST_PODMAN_SOCKET;

    try {
      const exit = await Effect.runPromiseExit(
        setupProviderLando({ platform: "linux", podmanCommand: podmanCommand("podman version 6.0.2") }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
          expect(failure.value).toBeInstanceOf(PodmanSocketUnreachableError);
          expect(failure.value.remediation).toBe(
            "Run `systemctl --user start podman.socket` and rerun `lando setup`.",
          );
        }
      }
    } finally {
      if (previousSocket === undefined) {
        delete process.env.LANDO_TEST_PODMAN_SOCKET;
      } else {
        process.env.LANDO_TEST_PODMAN_SOCKET = previousSocket;
      }
    }
  });

  test("external setup reports the detected version without installing a managed bundle", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-state-"));
    const bundleBytes = new TextEncoder().encode("fake lando runtime bundle");
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
            podmanApi: {
              info: Effect.succeed({ version: { Version: "6.0.2" } }),
              ping: Effect.succeed(undefined),
            },
            podmanCommand: podmanCommand("podman version 6.0.2"),
            runtimeBundleDownloader: {
              download: Effect.succeed({
                version: "0.0.0-test",
                bytes: bundleBytes,
                sha256: sha256(bundleBytes),
              }),
            },
            socketPath: "/tmp/lando-test.sock",
            stateDir,
          }),
        ),
      ),
    );

    try {
      await Effect.runPromise(Effect.scoped(provider.setup({ force: false })));

      const versions = await Effect.runPromise(provider.getVersions);
      expect(versions.runtime).toBe("6.0.2");

      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state).toEqual({
        podmanVersion: "6.0.2",
        socketPath: "/tmp/lando-test.sock",
      });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("creates and starts the macOS Podman machine when it is missing", async () => {
    const calls: string[] = [];

    await Effect.runPromise(ensureMacOSPodmanMachine(machineRunner("missing", calls)));

    expect(calls).toEqual(["inspect", "create", "start"]);
  });

  test("starts the macOS Podman machine when it is stopped", async () => {
    const calls: string[] = [];

    await Effect.runPromise(ensureMacOSPodmanMachine(machineRunner("stopped", calls)));

    expect(calls).toEqual(["inspect", "start"]);
  });

  test("leaves the macOS Podman machine running when it is already running", async () => {
    const calls: string[] = [];

    await Effect.runPromise(ensureMacOSPodmanMachine(machineRunner("running", calls)));

    expect(calls).toEqual(["inspect"]);
  });

  test("stops, upgrades, and tears down the macOS Podman machine through the fake client", async () => {
    const calls: string[] = [];
    const machine = machineRunner("running", calls);

    await Effect.runPromise(stopMacOSPodmanMachine(machine));
    await Effect.runPromise(upgradeMacOSPodmanMachine(machine));
    await Effect.runPromise(teardownMacOSPodmanMachine(machine));

    expect(calls).toEqual(["stop", "upgrade", "teardown"]);
  });

  test("runs macOS machine setup before validating the Podman API socket", async () => {
    const calls: string[] = [];
    const result = await Effect.runPromise(
      setupProviderLando({
        platform: "darwin",
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.succeed(undefined),
        },
        podmanCommand: podmanCommand("podman version 6.0.2"),
        podmanMachine: machineRunner("missing", calls),
      }),
    );

    expect(calls).toEqual(["inspect", "create", "start"]);
    expect(result.podmanVersion).toBe("6.0.2");
  });

  test("fails with actionable remediation when macOS machine prerequisites are missing", async () => {
    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "darwin",
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.succeed(undefined),
        },
        podmanCommand: podmanCommand("podman version 6.0.2"),
        podmanMachine: {
          ...machineRunner("missing", []),
          create: Effect.fail(
            new PodmanMachinePrerequisiteError({ stderr: "vfkit virtualization helper missing" }),
          ),
        },
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(PodmanMachinePrerequisiteError);
        expect(failure.value.remediation).toContain("virtualization");
        expect(failure.value.remediation).toContain("lando setup");
      }
    }
  });

  test("fails closed when the runtime bundle checksum does not match", async () => {
    const bundleBytes = new TextEncoder().encode("tampered lando runtime bundle");
    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "linux",
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.succeed(undefined),
        },
        podmanCommand: podmanCommand("podman version 6.0.2"),
        runtimeBundleDownloader: {
          download: Effect.succeed({ version: "0.0.0-test", bytes: bundleBytes, sha256: "bad-checksum" }),
        },
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        expect(failure.value).toBeInstanceOf(ProviderBundleChecksumError);
        expect(failure.value.remediation).toContain("checksum");
        expect(failure.value.remediation).toContain("lando setup");
      }
    }
  });

  test("honors runtime-bundle-url over the default runtime-bundle downloader", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-override-bundle-"));
    const calls: string[] = [];
    let fetchedUrl: string | undefined;
    const artifactDownload: ArtifactDownload = (request) =>
      Effect.sync(() => {
        fetchedUrl = request.url;
        return {
          bytes: new TextEncoder().encode("tampered override runtime bundle"),
          sha256: request.expectedSha256,
          path: `${request.directory}/${request.filename}`,
        };
      });

    try {
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "win32",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("running", calls),
          artifactDownload,
          stateDir,
          providerSocketPath: join(stateDir, "podman.sock"),
        }),
      );

      const exit = await Effect.runPromiseExit(
        provider
          .setup({
            force: false,
            runtimeBundleUrl: "https://example.invalid/custom-runtime.zip",
            runtimeBundleSha256: "a".repeat(64),
          })
          .pipe(Effect.scoped),
      );

      expect(fetchedUrl).toBe("https://example.invalid/custom-runtime.zip");
      expect(calls).toEqual([]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderBundleChecksumError);
        }
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("wires the default runtime-bundle downloader when provider setup has a state directory", async () => {
    await withoutRuntimeBundleManifestEnv(async () => {
      const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-default-bundle-"));
      const calls: string[] = [];
      let fetchedUrl: string | undefined;
      const artifactDownload: ArtifactDownload = (request) =>
        Effect.sync(() => {
          fetchedUrl = request.url;
          return {
            bytes: new TextEncoder().encode("tampered windows runtime bundle"),
            sha256: request.expectedSha256,
            path: `${request.directory}/${request.filename}`,
          };
        });

      try {
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "win32",
            podmanApi: {
              info: Effect.succeed({ version: { Version: "6.0.2" } }),
              ping: Effect.succeed(undefined),
            },
            podmanCommand: podmanCommand("podman version 6.0.2"),
            podmanMachine: machineRunner("running", calls),
            artifactDownload,
            stateDir,
            providerSocketPath: join(stateDir, "podman.sock"),
          }),
        );
        const exit = await Effect.runPromiseExit(provider.setup({ force: false }).pipe(Effect.scoped));

        expect(fetchedUrl).toContain("lando-runtime-win32-x64.zip");
        expect(calls).toEqual([]);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.findErrorOption(exit.cause);
          expect(failure._tag).toBe("Some");
          if (failure._tag === "Some") {
            expect(failure.value).toBeInstanceOf(ProviderBundleChecksumError);
          }
        }
      } finally {
        await rm(stateDir, { recursive: true, force: true });
      }
    });
  });

  test.skipIf(process.platform !== "darwin" || !process.env.LANDO_TEST_PROVIDER_LANDO_MACOS)(
    "runs provider-lando macOS machine setup against the host Podman machine",
    async () => {
      expect(process.platform).toBe("darwin");
      await Effect.runPromise(setupProviderLando({ platform: "darwin" }));
    },
    120_000,
  );

  test("publishes a task tree with one child task per setup phase on the happy path", async () => {
    const captured: Array<{ readonly _tag: string; readonly [key: string]: unknown }> = [];
    const bundleBytes = new TextEncoder().encode("fake lando runtime bundle");
    const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-setup-events-"));

    try {
      await Effect.runPromise(
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: {
            download: Effect.succeed({
              version: "0.0.0-test",
              bytes: bundleBytes,
              sha256: sha256(bundleBytes),
            }),
          },
          stateDir,
          eventService: {
            publish: (event) =>
              Effect.sync(() => {
                captured.push(event);
              }),
          },
        }),
      );

      const tags = captured.map((event) => event._tag);
      expect(tags[0]).toBe("task.tree.start");
      expect(tags[tags.length - 1]).toBe("task.tree.complete");

      const treeStart = captured[0];
      expect(treeStart?.parentId).toBe("provider-setup");
      expect(treeStart?.label).toBe("Setting up Lando runtime");
      expect(treeStart?.mode).toBe("list");
      expect(treeStart?.children).toEqual([
        { id: "bundle", label: "Verify runtime bundle" },
        { id: "podman", label: "Detect Podman" },
        { id: "socket", label: "Probe Podman API" },
        { id: "state", label: "Persist setup state" },
      ]);

      const started = captured.filter((event) => event._tag === "task.start");
      const completed = captured.filter((event) => event._tag === "task.complete");
      expect(started.map((event) => event.taskId)).toEqual(["bundle", "podman", "socket", "state"]);
      expect(completed.map((event) => event.taskId)).toEqual(["bundle", "podman", "socket", "state"]);
      expect(started.map((event) => event.parentId)).toEqual([
        "provider-setup",
        "provider-setup",
        "provider-setup",
        "provider-setup",
      ]);
      expect(started.map((event) => event.label)).toEqual([
        "Verify runtime bundle",
        "Detect Podman",
        "Probe Podman API",
        "Persist setup state",
      ]);
      expect(completed.map((event) => event.summary)).toEqual([
        "Verify runtime bundle",
        "Detect Podman",
        "Probe Podman API",
        "Persist setup state",
      ]);

      const treeComplete = captured[captured.length - 1];
      expect(treeComplete?.parentId).toBe("provider-setup");
      expect(treeComplete?.summary).toBe("Lando runtime ready");
      expect(treeComplete?.succeeded).toBe(4);
      expect(treeComplete?.failed).toBe(0);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("omits the socket task when managed setup skips the socket probe", async () => {
    const captured: Array<{ readonly _tag: string; readonly [key: string]: unknown }> = [];

    await Effect.runPromise(
      setupProviderLando({
        platform: "linux",
        podmanCommand: podmanCommand("podman version 6.0.2"),
        skipSocketProbe: true,
        eventService: {
          publish: (event) =>
            Effect.sync(() => {
              captured.push(event);
            }),
        },
      }),
    );

    const treeStart = captured[0];
    expect(treeStart?.children).toEqual([{ id: "podman", label: "Detect Podman" }]);

    const startedIds = captured
      .filter((event) => event._tag === "task.start")
      .map((event) => event.taskId as string);
    const completedIds = captured
      .filter((event) => event._tag === "task.complete")
      .map((event) => event.taskId as string);
    expect(startedIds).toEqual(["podman"]);
    expect(completedIds).toEqual(["podman"]);

    const treeComplete = captured[captured.length - 1];
    expect(treeComplete?.succeeded).toBe(1);
    expect(treeComplete?.failed).toBe(0);
  });

  type CapturedEvent = { readonly _tag: string; readonly [key: string]: unknown };
  const captureEvents = () => {
    const captured: CapturedEvent[] = [];
    return {
      captured,
      eventService: {
        publish: (event: CapturedEvent) =>
          Effect.sync(() => {
            captured.push(event);
          }),
      },
      ids: (tag: string) => captured.filter((event) => event._tag === tag).map((event) => event.taskId),
      treeComplete: () => captured.find((event) => event._tag === "task.tree.complete"),
    };
  };

  test("fails only the provisioning step when provisioning fails; later steps stay pending", async () => {
    const events = captureEvents();
    const failure = new ProviderUnavailableError({
      providerId: "lando",
      operation: "setup",
      message: "uidmap provisioning failed",
      remediation: "Install uidmap manually.",
    });

    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "linux",
        podmanCommand: podmanCommand("podman version 6.0.2"),
        skipSocketProbe: true,
        managedRuntimeSetup: (progress) => progress.run("prerequisites", Effect.fail(failure)),
        eventService: events.eventService,
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(events.captured.find((event) => event._tag === "task.tree.start")?.children).toEqual([
      { id: "podman", label: "Detect Podman" },
      { id: "prerequisites", label: "Provision and preflight runtime prerequisites" },
      { id: "launch", label: "Launch managed runtime" },
      { id: "readiness", label: "Verify managed runtime readiness" },
    ]);
    expect(events.ids("task.start")).toEqual(["podman", "prerequisites"]);
    expect(events.ids("task.fail")).toEqual(["prerequisites"]);
    const prerequisiteFail = events.captured.find((event) => event._tag === "task.fail");
    expect(prerequisiteFail?.summary).toBe("uidmap provisioning failed");
    expect(prerequisiteFail?.remediation).toBe("Install uidmap manually.");
    expect(events.treeComplete()).toMatchObject({
      parentId: "provider-setup",
      summary: "Lando runtime setup failed",
      failed: 1,
    });
  });

  test("an interrupted managed runtime child fails only that child", async () => {
    const events = captureEvents();

    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "linux",
        podmanCommand: podmanCommand("podman version 6.0.2"),
        skipSocketProbe: true,
        managedRuntimeSetup: (progress) => progress.run("launch", Effect.interrupt),
        eventService: events.eventService,
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(events.ids("task.start")).toEqual(["podman", "launch"]);
    expect(events.ids("task.fail")).toEqual(["launch"]);
    expect(events.captured.find((event) => event._tag === "task.fail")?.summary).toBe("Setup interrupted.");
    expect(events.treeComplete()).toMatchObject({
      summary: "Lando runtime setup interrupted",
      failed: 1,
      outcome: "interrupted",
    });
  });

  const nftDownloadFailure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message: "Failed to download nftables_1.1.3-1_amd64.deb from https://deb.debian.org: connection reset",
    remediation: "Check connectivity to https://deb.debian.org, then retry.",
  });
  const failingNftDownload: ArtifactDownload = () => Effect.fail(nftDownloadFailure);

  test("an nft download failure on the direct path fails only the helper step", async () => {
    const runtimeBinDir = await mkdtemp(join(tmpdir(), "lando-setup-helpers-direct-"));
    const events = captureEvents();
    try {
      const exit = await Effect.runPromiseExit(
        setupProviderLando({
          platform: "linux",
          arch: "x64",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          skipSocketProbe: true,
          runtimeBinDir,
          nftArtifactDownload: failingNftDownload,
          nftCacheDir: join(runtimeBinDir, "nft-downloads"),
          eventService: events.eventService,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(events.captured.find((event) => event._tag === "task.tree.start")?.children).toEqual([
        { id: "podman", label: "Detect Podman" },
        { id: "helpers", label: "Prepare runtime helpers" },
      ]);
      expect(events.ids("task.complete")).toEqual(["podman"]);
      expect(events.ids("task.fail")).toEqual(["helpers"]);
      expect(events.captured.find((event) => event._tag === "task.fail")).toMatchObject({
        summary: nftDownloadFailure.message,
        remediation: nftDownloadFailure.remediation,
      });
      expect(events.treeComplete()).toMatchObject({ failed: 1 });
    } finally {
      await rm(runtimeBinDir, { recursive: true, force: true });
    }
  });

  test("an nft download failure inside the managed ensure path fails only the helper step", async () => {
    const runtimeBinDir = await mkdtemp(join(tmpdir(), "lando-setup-helpers-managed-"));
    const events = captureEvents();
    try {
      const exit = await Effect.runPromiseExit(
        setupProviderLando({
          platform: "linux",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          skipSocketProbe: true,
          runtimeBinDir,
          // The ensure path runs its helper repair under the setup-provided helpers phase.
          managedRuntimeSetup: (progress) =>
            progress
              .run("prerequisites", Effect.void)
              .pipe(Effect.andThen(progress.run("helpers", failingNftDownload(nftDeb)))),
          eventService: events.eventService,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(events.captured.find((event) => event._tag === "task.tree.start")?.children).toEqual([
        { id: "podman", label: "Detect Podman" },
        { id: "prerequisites", label: "Provision and preflight runtime prerequisites" },
        { id: "helpers", label: "Prepare runtime helpers" },
        { id: "launch", label: "Launch managed runtime" },
        { id: "readiness", label: "Verify managed runtime readiness" },
      ]);
      expect(events.ids("task.start")).toEqual(["podman", "prerequisites", "helpers"]);
      expect(events.ids("task.fail")).toEqual(["helpers"]);
      expect(events.treeComplete()).toMatchObject({ succeeded: 2, failed: 1 });
    } finally {
      await rm(runtimeBinDir, { recursive: true, force: true });
    }
  });

  test("a failure outside every step fails no step and marks the tree failed", async () => {
    const events = captureEvents();
    const lockFailure = new StateStoreError({
      reason: "lock",
      operation: "lock",
      remediation: "Wait for the lock holder to finish.",
    });

    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "linux",
        podmanCommand: podmanCommand("podman version 6.0.2"),
        skipSocketProbe: true,
        withRuntimeLock: () => Effect.fail(lockFailure),
        managedRuntimeSetup: () => Effect.void,
        eventService: events.eventService,
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    // Nothing ran, so every declared step stays pending; the tree outcome carries the failure.
    expect(events.ids("task.start")).toEqual([]);
    expect(events.ids("task.fail")).toEqual([]);
    expect(events.treeComplete()).toMatchObject({
      summary: "Lando runtime setup failed",
      failed: 0,
      outcome: "failure",
    });
  });

  test("a state-store failure inside the installation lock is not reported as lock contention", async () => {
    const events = captureEvents();
    const bodyFailure = new StateStoreError({
      reason: "io",
      operation: "write",
      remediation: "Check the state directory is writable, then retry `lando setup`.",
    });

    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "linux",
        podmanCommand: podmanCommand("podman version 6.0.2"),
        skipSocketProbe: true,
        withRuntimeLock: (body) => body,
        managedRuntimeSetup: () => Effect.fail(bodyFailure),
        eventService: events.eventService,
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        expect(failure.value.message).toBe(bodyFailure.message);
        expect(failure.value.message).not.toContain("installation lock");
        expect((failure.value as ProviderUnavailableError).remediation).toContain("writable");
      }
    }
  });

  test("runs readiness before persisting setup state or reporting the setup tree ready", async () => {
    const captured: Array<{ readonly _tag: string; readonly [key: string]: unknown }> = [];
    const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-readiness-fail-"));
    const readinessError = new ProviderUnavailableError({
      providerId: "lando",
      operation: "setup",
      message: "Runtime did not become ready.",
      remediation: "Install or start the `lando` provider and confirm it can perform `setup`.",
    });

    try {
      const exit = await Effect.runPromiseExit(
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          stateDir,
          readinessCheck: Effect.fail(readinessError),
          eventService: {
            publish: (event) =>
              Effect.sync(() => {
                captured.push(event);
              }),
          },
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(existsSync(providerStatePath(stateDir))).toBe(false);

      const treeComplete = captured.find((event) => event._tag === "task.tree.complete");
      expect(treeComplete?.summary).toBe("Lando runtime setup failed");
      // The fallback readiness check runs outside every step; no step is blamed for it.
      expect(treeComplete?.failed).toBe(0);
      expect(treeComplete?.outcome).toBe("failure");
      expect(captured.some((event) => event.summary === "Lando runtime ready")).toBe(false);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("publishes task.fail and task.tree.complete when the Podman socket is unreachable", async () => {
    const previousSocket = process.env.LANDO_TEST_PODMAN_SOCKET;
    delete process.env.LANDO_TEST_PODMAN_SOCKET;
    const captured: Array<{ readonly _tag: string; readonly [key: string]: unknown }> = [];
    try {
      const exit = await Effect.runPromiseExit(
        setupProviderLando({
          platform: "linux",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          eventService: {
            publish: (event) =>
              Effect.sync(() => {
                captured.push(event);
              }),
          },
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);

      const taskFail = captured.find((event) => event._tag === "task.fail");
      expect(taskFail).toBeDefined();
      expect(taskFail?.taskId).toBe("socket");

      const treeComplete = captured.find((event) => event._tag === "task.tree.complete");
      expect(treeComplete).toBeDefined();
      expect(treeComplete?.failed).toBeGreaterThanOrEqual(1);
    } finally {
      if (previousSocket === undefined) {
        delete process.env.LANDO_TEST_PODMAN_SOCKET;
      } else {
        process.env.LANDO_TEST_PODMAN_SOCKET = previousSocket;
      }
    }
  });

  test("creates and starts the Windows Podman machine when it is missing", async () => {
    const calls: string[] = [];

    await Effect.runPromise(ensureWindowsPodmanMachine(machineRunner("missing", calls)));

    expect(calls).toEqual(["inspect", "create", "start"]);
  });

  test("starts the Windows Podman machine when it is stopped", async () => {
    const calls: string[] = [];

    await Effect.runPromise(ensureWindowsPodmanMachine(machineRunner("stopped", calls)));

    expect(calls).toEqual(["inspect", "start"]);
  });

  test("leaves the Windows Podman machine running when it is already running", async () => {
    const calls: string[] = [];

    await Effect.runPromise(ensureWindowsPodmanMachine(machineRunner("running", calls)));

    expect(calls).toEqual(["inspect"]);
  });

  test("stops, upgrades, and tears down the Windows Podman machine through the fake client", async () => {
    const calls: string[] = [];
    const machine = machineRunner("running", calls);

    await Effect.runPromise(stopWindowsPodmanMachine(machine));
    await Effect.runPromise(upgradeWindowsPodmanMachine(machine));
    await Effect.runPromise(teardownWindowsPodmanMachine(machine));

    expect(calls).toEqual(["stop", "upgrade", "teardown"]);
  });

  test("runs Windows machine setup before validating the Podman API socket", async () => {
    const calls: string[] = [];
    const result = await Effect.runPromise(
      setupProviderLando({
        platform: "win32",
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.succeed(undefined),
        },
        podmanCommand: podmanCommand("podman version 6.0.2"),
        podmanMachine: machineRunner("missing", calls),
      }),
    );

    expect(calls).toEqual(["inspect", "create", "start"]);
    expect(result.podmanVersion).toBe("6.0.2");
  });

  test("fails with actionable remediation when Windows virtualization prerequisites are missing", async () => {
    const exit = await Effect.runPromiseExit(
      setupProviderLando({
        platform: "win32",
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.succeed(undefined),
        },
        podmanCommand: podmanCommand("podman version 6.0.2"),
        podmanMachine: {
          ...machineRunner("missing", []),
          create: Effect.fail(
            new WindowsMachinePrerequisiteError({ stderr: "Hyper-V is not enabled on this system" }),
          ),
        },
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(WindowsMachinePrerequisiteError);
        expect(failure.value.remediation).toContain("Hyper-V");
        expect(failure.value.remediation).toContain("WSL2");
        expect(failure.value.remediation).toContain("lando setup");
      }
    }
  });

  test("maps Windows system runner prerequisite stderr to actionable remediation", async () => {
    const fakePodmanDir = await mkdtemp(join(tmpdir(), "lando-provider-windows-podman-"));
    const fakePodman = join(fakePodmanDir, "podman");
    await writeFile(
      fakePodman,
      [
        "#!/usr/bin/env sh",
        'echo "Virtualization support is disabled. Enable Hyper-V, WSL2, and Virtual Machine Platform." >&2',
        "exit 1",
        "",
      ].join("\n"),
    );
    await chmod(fakePodman, 0o755);

    try {
      const exit = await Effect.runPromiseExit(
        makeSystemPodmanMachineRunner(fakePodman, "lando", "win32").create,
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(WindowsMachinePrerequisiteError);
          expect(failure.value.remediation).toContain("Hyper-V");
          expect(failure.value.remediation).toContain("WSL2");
          expect(failure.value.remediation).toContain("Virtual Machine Platform");
        }
      }
    } finally {
      await rm(fakePodmanDir, { recursive: true, force: true });
    }
  });

  test("Windows setup task tree includes the machine step", async () => {
    const captured: Array<{ readonly _tag: string; readonly [key: string]: unknown }> = [];

    await Effect.runPromise(
      setupProviderLando({
        platform: "win32",
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.succeed(undefined),
        },
        podmanCommand: podmanCommand("podman version 6.0.2"),
        podmanMachine: machineRunner("running", []),
        eventService: {
          publish: (event) =>
            Effect.sync(() => {
              captured.push(event);
            }),
        },
      }),
    );

    const treeStart = captured[0];
    expect(treeStart?.children).toContainEqual({ id: "machine", label: "Ensure Podman machine" });

    const completedIds = captured
      .filter((event) => event._tag === "task.complete")
      .map((event) => event.taskId as string);
    expect(completedIds).toContain("machine");
  });

  test.skipIf(process.platform !== "win32" || process.env.LANDO_TEST_WINDOWS_PROVIDER_LANDO !== "1")(
    "runs provider-lando Windows machine setup against the host Podman machine",
    async () => {
      await Effect.runPromise(setupProviderLando({ platform: "win32" }));
    },
    120_000,
  );
});

const octal = (value: number, length: number): string => `${value.toString(8).padStart(length - 1, "0")}\0`;

interface TarEntrySpec {
  readonly path: string;
  readonly bytes?: Uint8Array;
  readonly mode?: number;
  readonly typeflag?: string;
}

const tarHeader = (entry: TarEntrySpec): Uint8Array => {
  const bytes = entry.bytes ?? new Uint8Array();
  const header = new Uint8Array(512);
  header.set(Buffer.from(entry.path, "latin1"), 0);
  header.set(Buffer.from(octal(entry.mode ?? 0o644, 8), "ascii"), 100);
  header.set(Buffer.from(octal(0, 8), "ascii"), 108);
  header.set(Buffer.from(octal(0, 8), "ascii"), 116);
  header.set(Buffer.from(octal(bytes.byteLength, 12), "ascii"), 124);
  header.set(Buffer.from(octal(0, 12), "ascii"), 136);
  header.fill(0x20, 148, 156);
  header[156] = (entry.typeflag ?? "0").charCodeAt(0);
  header.set(Buffer.from("ustar\0", "ascii"), 257);
  header.set(Buffer.from("00", "ascii"), 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.set(Buffer.from(octal(checksum, 8), "ascii"), 148);
  return header;
};

const buildTarGz = (entries: ReadonlyArray<TarEntrySpec>): Uint8Array => {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const bytes = entry.bytes ?? new Uint8Array();
    chunks.push(tarHeader(entry));
    chunks.push(bytes);
    const padding = (512 - (bytes.byteLength % 512)) % 512;
    if (padding > 0) chunks.push(new Uint8Array(padding));
  }
  chunks.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
};

const downloaderFor = (archiveBytes: Uint8Array, version = "0.0.0-test") => ({
  download: Effect.succeed({ version, bytes: archiveBytes, sha256: sha256(archiveBytes) }),
});

describe("provider-lando setup runtime bundle extraction", () => {
  test("passes the installed bundle version to managed runtime setup", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-extract-runtime-version-"));
    const runtimeBinDir = join(root, "runtime", "bin");
    let observedVersion: string | undefined;
    try {
      const archiveBytes = buildTarGz([{ path: "podman", bytes: new TextEncoder().encode("podman") }]);

      await Effect.runPromise(
        setupProviderLando({
          platform: "linux",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: downloaderFor(archiveBytes, "0.0.2"),
          runtimeBinDir,
          skipSocketProbe: true,
          managedRuntimeSetup: (progress) =>
            Effect.sync(() => {
              observedVersion = progress.runtimeBundleVersion;
            }),
        }),
      );

      expect(observedVersion).toBe("0.0.2");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("extracts the verified runtime bundle into runtimeBinDir with executable bits", async () => {
    const { catatonitFixture } = await import("./fixtures/catatonit.ts");
    const helper = catatonitFixture();
    const root = await mkdtemp(join(tmpdir(), "lando-extract-state-"));
    const stateDir = join(root, "providers");
    const runtimeBinDir = join(root, "runtime", "bin");
    const runtimeConfigDir = join(root, "runtime", "config");
    try {
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: new TextEncoder().encode("podman"), mode: 0o755 },
        { path: "gvproxy", bytes: new TextEncoder().encode("gvproxy"), mode: 0o755 },
        { path: "catatonit", bytes: helper.elf, mode: 0o755 },
        { path: "licenses/catatonit/COPYING", bytes: helper.licenseBytes },
      ]);
      const result = await Effect.runPromise(
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: downloaderFor(archiveBytes, "0.1.8"),
          artifactDownload: () =>
            Effect.die("native init helper ships in the bundle and is never downloaded"),
          _catatonitPackage: helper.pkg,
          stateDir,
          runtimeBinDir,
          runtimeConfigDir,
          socketPath: "/tmp/lando-extract.sock",
        }),
      );

      expect(result.runtimeBinDir).toBe(runtimeBinDir);
      expect(await readFile(join(runtimeConfigDir, "containers.conf"), "utf8")).toContain(
        `helper_binaries_dir = ["${runtimeBinDir}"]`,
      );
      expect(await readFile(join(runtimeConfigDir, "containers", "policy.json"), "utf8")).toBe(`{
  "default": [
    {
      "type": "insecureAcceptAnything"
    }
  ],
  "transports": {
    "docker-daemon": {
      "": [
        {
          "type": "insecureAcceptAnything"
        }
      ]
    }
  }
}
`);
      expect(existsSync(join(runtimeBinDir, "podman"))).toBe(true);
      expect(existsSync(join(runtimeBinDir, "gvproxy"))).toBe(true);
      expect(statSync(join(runtimeBinDir, "podman")).mode & 0o111).not.toBe(0);

      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.runtimeBinDir).toBe(runtimeBinDir);
      expect(state.runtimeBundleVersion).toBe("0.1.8");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Windows setup repairs a corrupted managed Docker alias on rerun", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-windows-alias-repair-"));
    const runtimeBinDir = join(root, "runtime", "bin");
    const podmanBytes = new TextEncoder().encode("verified-podman");
    const archiveBytes = buildTarGz([
      { path: "podman.exe", bytes: podmanBytes },
      { path: "gvproxy.exe", bytes: new TextEncoder().encode("gvproxy") },
      { path: "win-sshproxy.exe", bytes: new TextEncoder().encode("win-sshproxy") },
    ]);
    const options = {
      platform: "win32" as const,
      podmanCommand: podmanCommand("podman version 6.0.2"),
      podmanMachine: machineRunner("running", []),
      runtimeBundleDownloader: downloaderFor(archiveBytes, "6.0.0"),
      runtimeBinDir,
      skipSocketProbe: true,
    };
    try {
      await Effect.runPromise(setupProviderLando(options));
      const alias = join(runtimeBinDir, "docker-compat", "docker.exe");
      expect(await readFile(alias)).toEqual(Buffer.from(podmanBytes));

      await writeFile(alias, "corrupt");
      await Effect.runPromise(setupProviderLando(options));
      expect(await readFile(alias)).toEqual(Buffer.from(podmanBytes));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Windows setup recreates the managed Docker alias when the runtime bundle version changes", async () => {
    // Given an installed Windows bundle with its verified alias.
    const root = await mkdtemp(join(tmpdir(), "lando-windows-alias-upgrade-"));
    const runtimeBinDir = join(root, "runtime", "bin");
    const podmanA = new TextEncoder().encode("verified-podman-A");
    const podmanB = new TextEncoder().encode("verified-podman-B");
    const helpers = [
      { path: "gvproxy.exe", bytes: new TextEncoder().encode("gvproxy") },
      { path: "win-sshproxy.exe", bytes: new TextEncoder().encode("win-sshproxy") },
    ];
    const options = {
      platform: "win32" as const,
      podmanCommand: podmanCommand("podman version 6.0.2"),
      podmanMachine: machineRunner("running", []),
      runtimeBinDir,
      skipSocketProbe: true,
    };
    try {
      await Effect.runPromise(
        setupProviderLando({
          ...options,
          runtimeBundleDownloader: downloaderFor(
            buildTarGz([{ path: "podman.exe", bytes: podmanA }, ...helpers]),
            "6.0.0",
          ),
        }),
      );
      const alias = join(runtimeBinDir, "docker-compat", "docker.exe");
      expect(await readFile(alias)).toEqual(Buffer.from(podmanA));

      // When setup installs a new bundle, replacing the entire runtime bin tree.
      await Effect.runPromise(
        setupProviderLando({
          ...options,
          runtimeBundleDownloader: downloaderFor(
            buildTarGz([{ path: "podman.exe", bytes: podmanB }, ...helpers]),
            "6.0.1",
          ),
        }),
      );

      // Then the recreated alias contains the new bundle's Podman bytes.
      expect(await readFile(alias)).toEqual(Buffer.from(podmanB));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("writes nothing into runtimeBinDir when the bundle checksum does not match", async () => {
    const runtimeBinDir = join(await mkdtemp(join(tmpdir(), "lando-extract-mismatch-")), "runtime", "bin");
    try {
      const archiveBytes = buildTarGz([{ path: "podman", bytes: new TextEncoder().encode("podman") }]);
      const exit = await Effect.runPromiseExit(
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: {
            download: Effect.succeed({ version: "0.0.0-test", bytes: archiveBytes, sha256: "deadbeef" }),
          },
          runtimeBinDir,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderBundleChecksumError);
        }
      }
      expect(existsSync(join(runtimeBinDir, "podman"))).toBe(false);
    } finally {
      await rm(runtimeBinDir, { recursive: true, force: true });
    }
  });

  test("rejects a runtime bundle entry that escapes runtimeBinDir with remediation", async () => {
    const runtimeBinDir = join(await mkdtemp(join(tmpdir(), "lando-extract-traversal-")), "runtime", "bin");
    try {
      const archiveBytes = buildTarGz([{ path: "../escape", bytes: new TextEncoder().encode("evil") }]);
      const exit = await Effect.runPromiseExit(
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: downloaderFor(archiveBytes),
          runtimeBinDir,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
          expect((failure.value as ProviderUnavailableError).remediation).toBeDefined();
        }
      }
      expect(existsSync(runtimeBinDir)).toBe(false);
      expect(existsSync(join(runtimeBinDir, "..", "escape"))).toBe(false);
    } finally {
      await rm(runtimeBinDir, { recursive: true, force: true });
    }
  });

  test("is version-idempotent and replaces the bin tree atomically on a version change", async () => {
    const runtimeBinDir = join(await mkdtemp(join(tmpdir(), "lando-extract-idem-")), "runtime", "bin");
    try {
      const v1 = buildTarGz([
        { path: "podman", bytes: new TextEncoder().encode("podman") },
        { path: "old-only", bytes: new TextEncoder().encode("old") },
      ]);
      const setupV1 = () =>
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: downloaderFor(v1, "0.0.1"),
          managedRuntimeSetup: () => Effect.void,
          runtimeBinDir,
        });

      await Effect.runPromise(setupV1());
      const markerPath = join(runtimeBinDir, ".runtime-installed-version");
      expect((await readFile(markerPath, "utf8")).trim()).toBe("0.0.1");
      const firstMtime = statSync(markerPath).mtimeMs;

      await Effect.runPromise(setupV1());
      expect(statSync(markerPath).mtimeMs).toBe(firstMtime);
      expect(existsSync(join(runtimeBinDir, "old-only"))).toBe(true);

      const v2 = buildTarGz([
        { path: "podman", bytes: new TextEncoder().encode("podman") },
        { path: "new-only", bytes: new TextEncoder().encode("new") },
      ]);
      await Effect.runPromise(
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: downloaderFor(v2, "0.0.2"),
          managedRuntimeSetup: () => Effect.void,
          runtimeBinDir,
        }),
      );

      expect(existsSync(join(runtimeBinDir, "old-only"))).toBe(false);
      expect(existsSync(join(runtimeBinDir, "new-only"))).toBe(true);
      expect((await readFile(markerPath, "utf8")).trim()).toBe("0.0.2");
    } finally {
      await rm(runtimeBinDir, { recursive: true, force: true });
    }
  });

  test("does not record runtimeBinDir in setup state when no bin dir is provided", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-extract-nobin-"));
    try {
      const bundleBytes = new TextEncoder().encode("fake lando runtime bundle");
      await Effect.runPromise(
        setupProviderLando({
          platform: "linux",
          podmanApi: {
            info: Effect.succeed({ version: { Version: "6.0.2" } }),
            ping: Effect.succeed(undefined),
          },
          podmanCommand: podmanCommand("podman version 6.0.2"),
          runtimeBundleDownloader: downloaderFor(bundleBytes),
          stateDir,
          socketPath: "/tmp/lando-nobin.sock",
        }),
      );

      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect("runtimeBinDir" in state).toBe(false);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
