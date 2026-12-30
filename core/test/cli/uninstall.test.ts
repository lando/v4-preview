import { afterEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { makePrepareUninstallCleanup } from "@lando/engine/install/uninstall-discovery";
import {
  type DiscoveredApp,
  buildUninstallPlan,
  contributedStepId,
  uninstall as uninstallEffect,
} from "@lando/engine/operations/uninstall";
import { HostMaintenanceRegistry } from "@lando/engine/runtime/host-maintenance";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import {
  metaUninstallSpec as declarativeUninstallSpec,
  uninstallOptionsFromInput,
} from "../../src/cli/command-specs/meta-basic.ts";
import { formatUninstallResult } from "../../src/cli/commands/uninstall.ts";

const uninstall = (options: Parameters<typeof uninstallEffect>[0]) =>
  uninstallEffect(options).pipe(Effect.provide(PrivateFileAccessService.layer));

const seedInstall = (userDataRoot: string, binary: string, profiles: readonly string[] = []) => {
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, "lando4 executable", { mode: 0o755 });
  const legacy = join(dirname(binary), "legacy-lando");
  writeFileSync(legacy, "hostile lando3 executable", { mode: 0o755 });
  const state = join(dirname(binary), ".lando");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "state"), "lando3 state", { mode: 0o600 });
  const record = join(userDataRoot, "install", "record.json");
  mkdirSync(dirname(record), { recursive: true });
  const bytes = readFileSync(binary);
  writeFileSync(
    record,
    JSON.stringify({
      version: 1,
      data: {
        executable: {
          path: binary,
          builds: [
            {
              sha256: createHash("sha256").update(bytes).digest("hex"),
              size: bytes.length,
              version: "4.2.0",
            },
          ],
        },
        shellProfiles: profiles.map((path) => ({ path, blockSha256: "a".repeat(64) })),
      },
    }),
  );
  return {
    record,
    assertLegacy: () => {
      expect(readFileSync(legacy, "utf8")).toBe("hostile lando3 executable");
      expect(statSync(legacy).mode & 0o777).toBe(0o755);
      expect(statSync(state).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(state, "state"), "utf8")).toBe("lando3 state");
      expect(statSync(join(state, "state")).mode & 0o777).toBe(0o600);
    },
  };
};

const metaUninstallSpec = {
  ...declarativeUninstallSpec,
  run: (input: unknown) =>
    declarativeUninstallSpec.run(input).pipe(Effect.provide(PrivateFileAccessService.layer)),
};

const makeRoots = () => {
  const root = mkdtempSync(join(tmpdir(), "lando-uninstall-test-"));
  const userDataRoot = join(root, "data");
  const userCacheRoot = join(root, "cache");
  return {
    root,
    userDataRoot,
    userCacheRoot,
    shellProfilePath: join(root, ".profile"),
  };
};

const sandboxCliExtras = (root: string) => ({
  _userConfRoot: join(root, "conf"),
  _shellProfilePath: join(root, ".profile"),
});

const sandboxUninstallIo = (root: string) => ({
  userConfRoot: join(root, "conf"),
  shellProfilePath: join(root, ".profile"),
  listDiscoveredApps: async () => [],
});

const noManagedRuntime = async () => {
  throw Object.assign(new Error("not installed"), { code: "ENOENT" });
};
const offlinePreparation = makePrepareUninstallCleanup(
  [
    {
      providerId: "podman",
      purge: () =>
        Effect.succeed({ kind: "skipped", endpoint: "/unreachable.sock", reason: "Connection refused" }),
    },
  ],
  noManagedRuntime,
  "linux",
);

const uninstallOffline = (input: unknown) => uninstall(uninstallOptionsFromInput(input, offlinePreparation));

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");

const runCli = async (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd: repoRoot,
    env: { ...process.env, ...env },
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

describe("meta:uninstall", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  test("declarative dispatch returns a real plan when dry-run uses isolated fake I/O", async () => {
    // Given: every discovery/read seam is injected; no host runtime or mutation is allowed.
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const forbidden = mock((): never => {
      throw new Error("dry-run attempted host I/O or mutation");
    });
    const listDiscoveredApps = mock(async () => []);
    const lifecycle: string[] = [];
    const privateAccess = Layer.effect(
      PrivateFileAccessService,
      Effect.acquireRelease(
        Effect.sync(() => {
          lifecycle.push("acquired");
          return { enforce: forbidden, verify: forbidden };
        }),
        () => Effect.sync(() => void lifecycle.push("released")),
      ),
    );
    try {
      // When: call the unwrapped declarative spec, as non-native executors do.
      const result = await Effect.runPromise(
        declarativeUninstallSpec
          .run({
            flags: { "dry-run": true, purge: true },
            _userDataRoot: userDataRoot,
            _userCacheRoot: userCacheRoot,
            ...sandboxCliExtras(root),
            _exists: () => false,
            _listDiscoveredApps: listDiscoveredApps,
            _readManagedProviderMachine: () => ({ ownership: "absent" }),
            _readText: forbidden,
            _writeText: forbidden,
            _remove: forbidden,
            _elevate: forbidden,
            _cleanupDiscoveredApps: forbidden,
            _teardownProviderMachines: forbidden,
            _terminateRuntimeBinProcesses: forbidden,
          })
          .pipe(Effect.provide(privateAccess)),
      );

      // Then: an actual plan is returned without executing its steps or leaking the service scope.
      expect(result).toMatchObject({ dryRun: true, mode: "purge", refused: false, failed: false });
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
        target: userDataRoot,
        status: "skipped",
      });
      expect(result.steps.every((step) => step.outcome === undefined)).toBe(true);
      expect(listDiscoveredApps).toHaveBeenCalledWith(userDataRoot, userCacheRoot);
      expect(forbidden).not.toHaveBeenCalled();
      expect(lifecycle).toEqual(["acquired", "released"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("is registered as a none bootstrap command with a top-level alias", () => {
    expect(metaUninstallSpec.id).toBe("meta:uninstall");
    expect(metaUninstallSpec.bootstrap).toBe("none");
    expect(metaUninstallSpec.topLevelAlias).toBe(true);
  });

  test("compiled argv input maps dry-run and confirmation flags", () => {
    expect(uninstallOptionsFromInput({ flags: { "dry-run": true } })).toMatchObject({
      dryRun: true,
      yes: false,
    });
    expect(uninstallOptionsFromInput({ flags: { yes: true } })).toMatchObject({
      dryRun: false,
      yes: true,
    });
    expect(uninstallOptionsFromInput({ flags: { yes: true, "keep-data": true } })).toMatchObject({
      keepData: true,
      purge: false,
    });
    expect(uninstallOptionsFromInput({ flags: { yes: true, purge: true } })).toMatchObject({
      keepData: false,
      purge: true,
    });
    expect(uninstallOptionsFromInput({ flags: { purge: true } })).not.toHaveProperty("undo");
    expect(
      uninstallOptionsFromInput({ flags: { purge: true, undo: ["provider-lando:enable-linger", "all"] } })
        .undo,
    ).toEqual(["provider-lando:enable-linger", "all"]);
    const readText = (path: string) => `text:${path}`;
    const writeText = async () => {};
    const terminateRuntimeBinProcesses = async () => {};
    expect(
      uninstallOptionsFromInput({
        flags: { yes: true },
        _shellProfilePath: "/tmp/sandbox/.profile",
        _readText: readText,
        _writeText: writeText,
        _terminateRuntimeBinProcesses: terminateRuntimeBinProcesses,
      }),
    ).toMatchObject({
      shellProfilePath: "/tmp/sandbox/.profile",
      readText,
      writeText,
      terminateRuntimeBinProcesses,
    });
  });

  test("dry-run renders every uninstall step and previews the default keep-data mode", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const fixture = seedInstall(userDataRoot, join(root, "lando"));
      rmSync(userDataRoot, { recursive: true, force: true });
      const providerRuntime = join(userDataRoot, "providers", "provider-lando");
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { "dry-run": true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _exists: (path: string) =>
            path === providerRuntime || path === userDataRoot || path === userCacheRoot,
        }),
      );

      const output = formatUninstallResult(result);
      expect(output).toContain("uninstall plan (dry-run)");
      expect(output).toContain("mode: keep-data");
      expect(output).toContain("managed provider runtime");
      expect(output).toContain("managed provider machines");
      expect(output).toContain("Mutagen binary");
      expect(output).toContain("Mutagen agents");
      expect(output).toContain("global app state");
      expect(output).toContain("caches");
      expect(output).toContain("installed binary");
      // Host-global changes such as the cgroups drop-in are their plugins' steps, not built-ins.
      expect(result.steps.some((step) => step.id === "cgroups-delegate")).toBe(false);
      expect(output).toContain("shell entries");
      expect(output).toContain("user data root");
      expect(output).toContain("user cache root");
      expect(result.steps.find((step) => step.id === "installed-binary")?.status).toBe("skipped");
      expect(output).toContain("Preserved by --keep-data");

      expect(result.steps.find((step) => step.id === "managed-provider-runtime")).toMatchObject({
        status: "skipped",
      });
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
        status: "skipped",
      });
      expect(result.steps.find((step) => step.id === "user-cache-root")).toMatchObject({
        status: "skipped",
      });
      expect(result.steps.find((step) => step.id === "global-app-state")).toMatchObject({
        status: "skipped",
      });
      expect(output).toContain("rerun with --purge");
      expect(await Bun.file(userDataRoot).exists()).toBe(false);
      expect(await Bun.file(userCacheRoot).exists()).toBe(false);
      fixture.assertLegacy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dry-run --purge previews data and cache roots as owned", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { "dry-run": true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _exists: (path: string) => path === userDataRoot || path === userCacheRoot,
        }),
      );

      const output = formatUninstallResult(result);
      expect(output).toContain("mode: purge");
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
        status: "owned",
      });
      expect(result.steps.find((step) => step.id === "user-cache-root")).toMatchObject({
        status: "owned",
      });
      expect(await Bun.file(userDataRoot).exists()).toBe(false);
      expect(await Bun.file(userCacheRoot).exists()).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plan includes a runtime-service step targeting the runtime directory", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      const plan = await buildUninstallPlan({
        userDataRoot,
        userCacheRoot,
        ...sandboxUninstallIo(root),
        exists: (path: string) => path === runtimeDir,
      });

      expect(plan.find((step) => step.id === "runtime-service")).toMatchObject({
        label: "managed runtime service",
        target: runtimeDir,
        destructive: true,
        status: "owned",
        detail:
          "Terminate the Lando-managed runtime service and remove its socket, PID, and runtime directory.",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plan reports host-proxy sessions under userDataRoot run directory without removing the run root", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const hostProxyRunDir = join(userDataRoot, "run");
      const plan = await buildUninstallPlan({
        userDataRoot,
        userCacheRoot,
        ...sandboxUninstallIo(root),
        exists: (path: string) => path === hostProxyRunDir,
      });

      expect(plan.find((step) => step.id === "host-proxy-sessions")).toMatchObject({
        target: hostProxyRunDir,
        status: "owned",
        destructive: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("teardown owns host-proxy cleanup without removing unrelated run state", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const hostProxyRunDir = join(userDataRoot, "run");
      const teardownRoots: string[] = [];
      const removed: string[] = [];

      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
          exists: (path: string) => path === hostProxyRunDir,
          teardownHostProxySessions: async (rootPath: string) => {
            teardownRoots.push(rootPath);
          },
          remove: async (path: string) => {
            removed.push(path);
          },
        }),
      );

      expect(result.steps.find((step) => step.id === "host-proxy-sessions")).toMatchObject({
        outcome: "completed",
      });
      expect(teardownRoots).toEqual([userDataRoot]);
      expect(removed).not.toContain(hostProxyRunDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runtime-service is preserved by keep-data and removed by purge", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      const options = {
        userDataRoot,
        userCacheRoot,
        ...sandboxUninstallIo(root),
        exists: (path: string) => path === runtimeDir,
      };

      expect(
        (await buildUninstallPlan(options, "keep-data")).find((step) => step.id === "runtime-service"),
      ).toMatchObject({
        target: runtimeDir,
        status: "skipped",
      });
      expect(
        (await buildUninstallPlan(options, "purge")).find((step) => step.id === "runtime-service"),
      ).toMatchObject({
        target: runtimeDir,
        status: "owned",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("teardown runs before remove for runtime-service", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      const order: string[] = [];
      const teardownRoots: string[] = [];
      let runtimeDirExists = true;

      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
          exists: (path: string) => path === runtimeDir && runtimeDirExists,
          teardownRuntimeService: async (rootPath: string) => {
            teardownRoots.push(rootPath);
            order.push("teardown");
            return { stopped: [{ plugin: "@lando/provider-lando", pid: 1234 }], notStopped: [] };
          },
          remove: async (path: string) => {
            order.push(`remove:${path}`);
            if (path === runtimeDir) runtimeDirExists = false;
          },
        }),
      );

      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "completed",
      });
      expect(teardownRoots).toEqual([userDataRoot]);
      expect(order.slice(0, 2)).toEqual(["teardown", `remove:${runtimeDir}`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runtime-service teardown uses the resolved default data root", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
    const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
    try {
      process.env.LANDO_USER_DATA_ROOT = userDataRoot;
      process.env.LANDO_USER_CACHE_ROOT = userCacheRoot;
      const runtimeDir = join(userDataRoot, "runtime");
      const teardownRoots: string[] = [];
      let runtimeDirExists = true;

      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,

          ...sandboxUninstallIo(root),
          exists: (path: string) => path === runtimeDir && runtimeDirExists,
          teardownRuntimeService: async (rootPath: string) => {
            teardownRoots.push(rootPath);
            return { stopped: [{ plugin: "@lando/provider-lando", pid: 1234 }], notStopped: [] };
          },
          remove: async (path: string) => {
            if (path === runtimeDir) runtimeDirExists = false;
          },
        }),
      );

      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "completed",
      });
      expect(teardownRoots).toEqual([userDataRoot]);
    } finally {
      if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
      else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
      else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runtime-service is idempotent when runtime dir is absent", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      const order: string[] = [];

      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          keepData: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
          exists: () => false,
          teardownRuntimeService: async () => {
            order.push("teardown");
            return { stopped: [], notStopped: [] };
          },
          remove: async (path: string) => {
            order.push(`remove:${path}`);
          },
        }),
      );

      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        target: runtimeDir,
        status: "skipped",
        outcome: "skipped",
      });
      expect(order).not.toContain("teardown");
      expect(order).not.toContain(`remove:${runtimeDir}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("managed-provider-runtime remains distinct from runtime-service", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      const providerRuntime = join(userDataRoot, "providers", "provider-lando");
      const legacyRuntime = join(userDataRoot, "providers", "lando");
      const plan = await buildUninstallPlan({
        userDataRoot,
        userCacheRoot,
        ...sandboxUninstallIo(root),
        exists: (path: string) => path === runtimeDir || path === providerRuntime,
      });

      expect(plan.find((step) => step.id === "runtime-service")).toMatchObject({ target: runtimeDir });
      expect(plan.find((step) => step.id === "managed-provider-runtime")).toMatchObject({
        target: providerRuntime,
        status: "owned",
        detail: "Remove Lando-managed runtime bundles when present.",
      });
      expect(plan.find((step) => step.id === "managed-provider-runtime")?.target).not.toBe(legacyRuntime);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("destructive execution without --yes refuses and tells the user how to proceed", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: {},
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _exists: () => false,
        }),
      );

      const output = formatUninstallResult(result);
      expect(result.refused).toBe(true);
      expect(output).toContain("uninstall refused");
      // The next step names the plan's own mode, so it executes what was reviewed.
      expect(output).toContain("Rerun `lando uninstall --keep-data --yes` after reviewing this plan.");
      expect(output).toContain("uninstall plan");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips foreign binaries under the managed bin directory without an install record", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const binary = join(userDataRoot, "bin", "lando");
    const fixture = seedInstall(userDataRoot, binary);
    rmSync(fixture.record);
    try {
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { "dry-run": true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
        }),
      );

      expect(result.steps.find((step) => step.id === "installed-binary")).toMatchObject({
        status: "skipped",
      });
      expect(result.steps.find((step) => step.id === "install-record")?.status).toBe("skipped");
      expect(result.failed).toBe(false);
      expect(readFileSync(binary, "utf8")).toBe("lando4 executable");
      fixture.assertLegacy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not infer ownership from a Windows-style executable path", async () => {
    const result = await Effect.runPromise(
      metaUninstallSpec.run({
        flags: { "dry-run": true },
        _userDataRoot: String.raw`C:\Users\me\AppData\Local\lando`,
        _userCacheRoot: String.raw`C:\Users\me\AppData\Local\lando-cache`,
        _shellProfilePath: String.raw`C:\Users\me\AppData\Local\lando\.profile`,
        _exists: () => true,
      }),
    );

    expect(result.steps.find((step) => step.id === "installed-binary")).toMatchObject({
      status: "skipped",
    });
    expect(result.steps.find((step) => step.id === "install-record")?.status).toBe("skipped");
    expect(result.failed).toBe(false);
  });

  test("confirmed --keep-data removes the CLI but preserves runtime and sync tools with app data", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtime = join(userDataRoot, "providers", "provider-lando");
      const mutagen = join(userDataRoot, "bin", process.platform === "win32" ? "mutagen.exe" : "mutagen");
      const agents = join(userDataRoot, "bin", "mutagen-agents");
      const globalState = join(userDataRoot, "global");
      const binary = join(userDataRoot, "bin", "lando");
      for (const path of [runtime, agents, globalState, userCacheRoot]) mkdirSync(path, { recursive: true });
      writeFileSync(mutagen, "mutagen", "utf-8");
      const fixture = seedInstall(userDataRoot, binary);

      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, "keep-data": true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
        }),
      );

      expect(result.refused).toBe(false);
      expect(existsSync(runtime)).toBe(true);
      expect(existsSync(mutagen)).toBe(true);
      expect(existsSync(agents)).toBe(true);
      expect(existsSync(binary)).toBe(false);
      fixture.assertLegacy();
      expect(existsSync(userDataRoot)).toBe(true);
      expect(existsSync(globalState)).toBe(true);
      expect(existsSync(userCacheRoot)).toBe(true);
      expect(result.steps.find((step) => step.id === "global-app-state")).toMatchObject({
        status: "skipped",
      });
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({ status: "skipped" });
      expect(result.steps.find((step) => step.id === "user-cache-root")).toMatchObject({ status: "skipped" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("confirmed --purge removes owned data and cache roots", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const binary = join(root, "external", "lando");
      mkdirSync(join(userDataRoot, "global"), { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const fixture = seedInstall(userDataRoot, binary);

      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => [], // No running apps
        }),
      );

      expect(result.refused).toBe(false);
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      fixture.assertLegacy();
      expect(formatUninstallResult(result)).toContain("removed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("record-owned binary outside managed bin is removed during confirmed purge", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const binary = join(root, "usr-local-bin", "lando");
      const { _userConfRoot: config } = sandboxCliExtras(root);
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(config);
      writeFileSync(join(config, "config.yml"), "{}\n");
      const fixture = seedInstall(userDataRoot, binary);

      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => [], // No running apps
        }),
      );

      expect(existsSync(binary)).toBe(false);
      expect(result.steps.find((step) => step.id === "installed-binary")).toMatchObject({
        target: binary,
        status: "owned",
        outcome: "completed",
      });
      expect(formatUninstallResult(result)).toContain(binary);
      expect(existsSync(fixture.record)).toBe(false);
      expect(result.steps.slice(-2)).toMatchObject([
        { id: "install-record", outcome: "completed" },
        { id: "user-conf-root", outcome: "completed" },
      ]);
      expect(existsSync(config)).toBe(false);
      fixture.assertLegacy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("partial failures write a resumable uninstall report", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtime = join(userDataRoot, "providers", "provider-lando");
      const binary = join(root, "bin", "lando");
      const mutagen = join(userDataRoot, "bin", process.platform === "win32" ? "mutagen.exe" : "mutagen");
      mkdirSync(runtime, { recursive: true });
      mkdirSync(join(userDataRoot, "bin"), { recursive: true });
      writeFileSync(mutagen, "mutagen", "utf-8");
      seedInstall(userDataRoot, binary);

      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, "keep-data": true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          _execPath: binary,

          ...sandboxCliExtras(root),
          _remove: async (path: string) => {
            if (path === binary) throw new Error("locked CLI binary");
            rmSync(path, { recursive: true, force: true });
          },
        }),
      );

      expect(result.failed).toBe(true);
      const reportPath = result.reportPath;
      expect(reportPath).toBe(join(userDataRoot, "uninstall", "report.json"));
      if (reportPath === undefined) throw new Error("expected uninstall report path");
      const report = JSON.parse(readFileSync(reportPath, "utf-8"));
      expect(report.status).toBe("failed");
      expect(report.steps).toContainEqual(
        expect.objectContaining({ id: "managed-provider-runtime", outcome: "skipped" }),
      );
      expect(report.steps).toContainEqual(
        expect.objectContaining({ id: "mutagen-binary", outcome: "skipped" }),
      );
      expect(report.steps).toContainEqual(
        expect.objectContaining({ id: "installed-binary", outcome: "failed" }),
      );
      expect(formatUninstallResult(result)).toContain("uninstall incomplete");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge failure after data-root removal writes a resumable report to the fallback path", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const reportFallbackDir = join(root, "fallback");
    try {
      mkdirSync(join(userDataRoot, "global"), { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });

      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _reportFallbackDir: reportFallbackDir,
          _listDiscoveredApps: async () => [], // No running apps
          _remove: async (path: string) => {
            if (path === userCacheRoot) throw new Error("locked cache root");
            rmSync(path, { recursive: true, force: true });
          },
        }),
      );

      expect(result.failed).toBe(true);
      // The data root was purged; writing the report must never recreate it.
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(join(userDataRoot, "uninstall"))).toBe(false);

      // The resumable report survives at the fallback location and its path is reported.
      const fallbackReportPath = join(reportFallbackDir, "lando-uninstall-report.json");
      expect(result.reportPath).toBe(fallbackReportPath);
      expect(existsSync(fallbackReportPath)).toBe(true);
      const report = JSON.parse(readFileSync(fallbackReportPath, "utf-8"));
      expect(report.status).toBe("failed");
      expect(report.steps).toContainEqual(
        expect.objectContaining({ id: "user-data-root", outcome: "completed" }),
      );
      expect(report.steps).toContainEqual(
        expect.objectContaining({ id: "user-cache-root", outcome: "failed" }),
      );
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
        outcome: "completed",
      });
      expect(result.steps.find((step) => step.id === "user-cache-root")).toMatchObject({
        outcome: "failed",
      });
      const rendered = formatUninstallResult(result);
      expect(rendered).toContain(`Partial failure report: ${fallbackReportPath}`);
      expect(rendered).not.toContain("Partial failure report: unavailable");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("default fallback report uses a private temp directory", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    let fallbackDir: string | undefined;
    try {
      mkdirSync(join(userDataRoot, "global"), { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });

      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => [], // No running apps
          _remove: async (path: string) => {
            if (path === userCacheRoot) throw new Error("locked cache root");
            rmSync(path, { recursive: true, force: true });
          },
        }),
      );

      expect(result.failed).toBe(true);
      const reportPath = result.reportPath;
      if (reportPath === undefined) throw new Error("expected fallback report path");
      fallbackDir = dirname(reportPath);
      expect(fallbackDir.startsWith(join(tmpdir(), "lando-uninstall-"))).toBe(true);
      expect(reportPath).toBe(join(fallbackDir, "lando-uninstall-report.json"));
      expect(existsSync(reportPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(fallbackDir).mode & 0o077).toBe(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      if (fallbackDir !== undefined) rmSync(fallbackDir, { recursive: true, force: true });
    }
  });

  test("re-run after a partial purge failure reconciles remaining steps from disk", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const reportFallbackDir = join(root, "fallback");
    try {
      mkdirSync(join(userDataRoot, "global"), { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });

      const first = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _reportFallbackDir: reportFallbackDir,
          _listDiscoveredApps: async () => [], // No running apps
          _remove: async (path: string) => {
            if (path === userCacheRoot) throw new Error("locked cache root");
            rmSync(path, { recursive: true, force: true });
          },
        }),
      );
      expect(first.failed).toBe(true);
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(true);

      // Re-running the same command re-plans from live disk state: the already-removed
      // data root is reconciled away and the still-present cache root is retried.
      const second = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _reportFallbackDir: reportFallbackDir,
          _listDiscoveredApps: async () => [], // No running apps
          _remove: async (path: string) => {
            rmSync(path, { recursive: true, force: true });
          },
        }),
      );
      expect(second.failed).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      expect(second.reportPath).toBeUndefined();
      expect(second.steps.find((step) => step.id === "user-data-root")?.outcome).not.toBe("failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("source CLI dry-run and refusal exercise the real command surface", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const env = {
        LANDO_USER_DATA_ROOT: userDataRoot,
        LANDO_USER_CACHE_ROOT: userCacheRoot,
        LANDO_USER_CONF_ROOT: join(root, "conf"),
      };
      const dryRun = await runCli(["uninstall", "--dry-run"], env);
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.stdout).toContain("uninstall plan (dry-run)");
      expect(dryRun.stdout).toContain("No changes were made.");

      const refused = await runCli(["meta:uninstall"], env);
      expect(refused.exitCode).toBe(1);
      expect(refused.stdout).toContain("uninstall refused");
      expect(refused.stdout).toContain(
        "Rerun `lando uninstall --keep-data --yes` after reviewing this plan.",
      );

      // Execute through the same sandboxed extras as the other confirm tests.
      // Live CLI uses the real /etc/systemd/.../delegate.conf default and must
      // not unlink (or EACCES-fail on) a host drop-in.
      const keepData = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, "keep-data": true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
        }),
      );
      expect(keepData.failed).toBe(false);
      expect(keepData.mode).toBe("keep-data");
      const keepDataOutput = formatUninstallResult(keepData);
      expect(keepDataOutput).toContain("uninstall complete");
      expect(keepDataOutput).toContain("mode: keep-data");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("purge cleans up running apps and their resources", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });

      const cleanedApps: ReadonlyArray<{ appId: string; providerId: string }>[] = [];

      // Simulate discovered RUNNING apps
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => [
            {
              appId: "test-app",
              appName: "test-app",
              providerId: "docker",
              appRoot: "/fake/path",
              services: ["web", "database"],
            },
          ],
          _cleanupDiscoveredApps: async (apps: ReadonlyArray<DiscoveredApp>) => {
            cleanedApps.push(
              apps.map((app: DiscoveredApp) => ({ appId: app.appId, providerId: app.providerId })),
            );
          },
        }),
      );

      // Uninstall must succeed after cleanup
      expect(result.failed).toBe(false);

      // Running-apps step must be marked as completed
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.outcome).toBe("completed");
      expect(runningAppsStep?.status).toBe("owned");

      // Verify cleanup was called with the correct apps
      expect(cleanedApps.length).toBe(1);
      expect(cleanedApps[0]).toEqual([{ appId: "test-app", providerId: "docker" }]);

      // Data/cache/config directories should be deleted after successful cleanup
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      expect(existsSync(userConfRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge succeeds when apps are cached but not running", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });

      // Create fake cache files to simulate stopped apps (files exist but containers not running)
      const dockerAppsDir = join(userDataRoot, "providers", "provider-docker", "apps");
      mkdirSync(dockerAppsDir, { recursive: true });
      writeFileSync(
        join(dockerAppsDir, "stopped-app.json"),
        JSON.stringify({
          plan: {
            id: "stopped-app",
            name: "stopped-app",
            root: "/fake/path",
            services: { web: {} },
          },
        }),
      );

      // Discovery returns empty (no running containers, only cached files)
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => [], // No running apps
        }),
      );

      // Uninstall must succeed
      expect(result.failed).toBe(false);

      // Running-apps step should be completed with "owned" status (cleanup path)
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.status).toBe("owned");
      expect(runningAppsStep?.outcome).toBe("completed");

      // Data/cache/config directories should be deleted
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      expect(existsSync(userConfRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge fails closed when discovery throws an error", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });

      // Discovery throws an error (e.g., timeout or runtime unavailable)
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => {
            throw new Error("docker ps query timed out after 1000ms");
          },
        }),
      );

      // Uninstall must fail
      expect(result.failed).toBe(true);

      // Running-apps step must be marked as failed with user-owned status
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.status).toBe("user-owned");
      expect(runningAppsStep?.outcome).toBe("failed");
      expect(runningAppsStep?.error).toContain("Cannot verify");
      expect(runningAppsStep?.error).toContain("discovery failed");

      // Critical: data/cache/config directories must NOT be deleted
      expect(existsSync(userDataRoot)).toBe(true);
      expect(existsSync(userCacheRoot)).toBe(true);
      expect(existsSync(userConfRoot)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge fails closed when cleanup throws an error", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });

      // Cleanup throws an error
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => [
            {
              appId: "test-app",
              appName: "test-app",
              providerId: "docker",
              appRoot: "/fake/path",
              services: ["web"],
            },
          ],
          _cleanupDiscoveredApps: async () => {
            throw new Error("Failed to stop containers");
          },
        }),
      );

      // Uninstall must fail
      expect(result.failed).toBe(true);

      // Running-apps step must be marked as failed
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.outcome).toBe("failed");
      expect(runningAppsStep?.error).toContain("Failed to stop containers");

      // Critical: data/cache/config directories must NOT be deleted
      expect(existsSync(userDataRoot)).toBe(true);
      expect(existsSync(userCacheRoot)).toBe(true);
      expect(existsSync(userConfRoot)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge fails closed when container runtime is unavailable", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });

      // Simulate runtime being unavailable by throwing when discovery is attempted
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => {
            throw new Error(
              "Failed to query container runtimes: podman: command not found; docker: command not found",
            );
          },
        }),
      );

      // Uninstall must fail
      expect(result.failed).toBe(true);

      // Running-apps step must be marked as failed with user-owned status
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.status).toBe("user-owned");
      expect(runningAppsStep?.outcome).toBe("failed");
      expect(runningAppsStep?.error).toContain("Cannot verify");
      expect(runningAppsStep?.error).toContain("discovery failed");

      // Critical: data/cache/config directories must NOT be deleted
      expect(existsSync(userDataRoot)).toBe(true);
      expect(existsSync(userCacheRoot)).toBe(true);
      expect(existsSync(userConfRoot)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge proceeds when no runtime is available and no apps are recorded", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });

      const result = await Effect.runPromise(
        uninstallOffline({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
        }),
      );

      expect(result.failed).toBe(false);
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.status).toBe("owned");
      expect(runningAppsStep?.outcome).toBe("completed");
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      expect(existsSync(userConfRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge proceeds when only the reserved global app is recorded and no runtime is available", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });
      const plansDir = join(userDataRoot, "plugin-state", "@lando", "provider-lando", "applied-plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(
        join(plansDir, "global.json"),
        JSON.stringify({
          version: 1,
          data: {
            id: "global",
            name: "global",
            root: join(userDataRoot, "global"),
            provider: "lando",
            services: { "ssh-agent": {} },
          },
        }),
      );

      const result = await Effect.runPromise(
        uninstallOffline({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
        }),
      );

      expect(result.failed).toBe(false);
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.status).toBe("owned");
      expect(runningAppsStep?.outcome).toBe("completed");
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      expect(existsSync(userConfRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge reports an unreachable host even when apps are recorded", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });
      const appsDir = join(userDataRoot, "providers", "provider-podman", "apps");
      mkdirSync(appsDir, { recursive: true });
      writeFileSync(
        join(appsDir, "recorded-app.json"),
        JSON.stringify({
          plan: {
            id: "recorded-app",
            name: "recorded-app",
            root: "/fake/path",
            services: { web: {} },
          },
        }),
      );

      const result = await Effect.runPromise(
        uninstallOffline({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
        }),
      );

      expect(result.failed).toBe(false);
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.status).toBe("owned");
      expect(runningAppsStep?.outcome).toBe("completed");
      expect(runningAppsStep?.detail).not.toContain("no engine answered at /unreachable.sock");
      expect(result.engines).toEqual([
        {
          provider: "podman",
          endpoint: "/unreachable.sock",
          scope: "data-root",
          inspection: { status: "skipped", reason: "Connection refused" },
        },
      ]);
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      expect(existsSync(userConfRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge cleans up orphaned containers even without cache files", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(userDataRoot, { recursive: true });
      mkdirSync(userCacheRoot, { recursive: true });
      const userConfRoot = join(root, "conf");
      mkdirSync(userConfRoot, { recursive: true });

      const cleanedApps: ReadonlyArray<{ appId: string; providerId: string }>[] = [];

      // Simulate running container discovered by docker ps but no cache file exists
      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _listDiscoveredApps: async () => [
            {
              appId: "orphaned-app",
              appName: "orphaned-app",
              providerId: "docker",
              appRoot: "(unknown)", // No cache file
              services: [],
            },
          ],
          _cleanupDiscoveredApps: async (apps: ReadonlyArray<DiscoveredApp>) => {
            cleanedApps.push(
              apps.map((app: DiscoveredApp) => ({ appId: app.appId, providerId: app.providerId })),
            );
          },
        }),
      );

      // Uninstall must succeed after cleanup even without cache
      expect(result.failed).toBe(false);

      // Running-apps step must be marked as completed
      const runningAppsStep = result.steps.find((step) => step.id === "running-apps");
      expect(runningAppsStep?.outcome).toBe("completed");

      // Verify cleanup was called
      expect(cleanedApps.length).toBe(1);
      expect(cleanedApps[0]).toEqual([{ appId: "orphaned-app", providerId: "docker" }]);

      // Data/cache/config directories should be deleted after successful cleanup
      expect(existsSync(userDataRoot)).toBe(false);
      expect(existsSync(userCacheRoot)).toBe(false);
      expect(existsSync(userConfRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("purge honors LANDO_SHELL_PROFILE when stripping the shellenv block", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const customProfilePath = join(root, "custom-shell-profile");
    const previousProfile = process.env.LANDO_SHELL_PROFILE;
    try {
      writeFileSync(
        customProfilePath,
        [
          "export USER_LINE=keep-me",
          "# >>> LANDO shellenv >>>",
          "export LANDO3_LINE=leave-me",
          "# <<< LANDO shellenv <<<",
          "# >>> LANDO4 shellenv >>>",
          `export LANDO_USER_DATA_ROOT='${userDataRoot}'`,
          "export PATH='/tmp/lando/bin'\":${PATH}\"",
          "# <<< LANDO4 shellenv <<<",
          "export AFTER=still-here",
          "",
        ].join("\n"),
      );
      process.env.LANDO_SHELL_PROFILE = customProfilePath;
      const recordedProfiles = [join(root, ".bashrc"), join(root, ".zshrc")];
      const foreignProfile = join(root, "foreign.profile");
      const original = readFileSync(customProfilePath, "utf8");
      for (const path of [...recordedProfiles, foreignProfile]) writeFileSync(path, original);
      const fixture = seedInstall(userDataRoot, join(root, "external", "lando"), recordedProfiles);
      const expectedProfile =
        "export USER_LINE=keep-me\n# >>> LANDO shellenv >>>\nexport LANDO3_LINE=leave-me\n# <<< LANDO shellenv <<<\nexport AFTER=still-here\n";
      const dry = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { "dry-run": true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          ...sandboxCliExtras(root),
          _shellProfilePath: customProfilePath,
          _listDiscoveredApps: async () => [],
        }),
      );
      expect(dry.dryRun).toBe(true);
      for (const path of [customProfilePath, ...recordedProfiles, foreignProfile])
        expect(readFileSync(path, "utf8")).toBe(original);
      expect(existsSync(fixture.record)).toBe(true);
      fixture.assertLegacy();

      const result = await Effect.runPromise(
        metaUninstallSpec.run({
          flags: { yes: true, purge: true },
          _userDataRoot: userDataRoot,
          _userCacheRoot: userCacheRoot,
          _userConfRoot: join(root, "conf"),
          _listDiscoveredApps: async () => [],
          _exists: (path: string) => (path === root || path.startsWith(`${root}/`)) && existsSync(path),
        }),
      );

      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
        target: [customProfilePath, ...recordedProfiles].join(", "),
        status: "owned",
        outcome: "completed",
      });
      const rewritten = readFileSync(customProfilePath, "utf8");
      expect(rewritten).toContain("export USER_LINE=keep-me");
      expect(rewritten).toContain("export AFTER=still-here");
      expect(rewritten).not.toContain("# >>> LANDO4 shellenv >>>");
      expect(rewritten).not.toContain("# <<< LANDO4 shellenv <<<");
      expect(rewritten).not.toContain("LANDO_USER_DATA_ROOT");
      // A Lando 3 era block is a foreign PATH entry and must survive untouched.
      expect(rewritten).toContain("# >>> LANDO shellenv >>>");
      expect(rewritten).toContain("export LANDO3_LINE=leave-me");
      expect(rewritten).toContain("# <<< LANDO shellenv <<<");
      for (const path of [customProfilePath, ...recordedProfiles])
        expect(readFileSync(path, "utf8")).toBe(expectedProfile);
      expect(readFileSync(foreignProfile, "utf8")).toBe(original);
      expect(existsSync(fixture.record)).toBe(false);
      fixture.assertLegacy();
    } finally {
      if (previousProfile === undefined) Reflect.deleteProperty(process.env, "LANDO_SHELL_PROFILE");
      else process.env.LANDO_SHELL_PROFILE = previousProfile;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dry-run lists contributed host-maintenance uninstall steps from the registry", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const maintainer = {
        id: "fake-helper",
        uninstall: {
          plan: () =>
            Effect.succeed([
              {
                id: "unit-files",
                label: "unit files",
                target: join(root, "helper.unit"),
                destructive: true,
                status: "owned" as const,
                detail: "owned helper",
                preserveOnKeepData: true,
              },
            ]),
          execute: () => Effect.succeed({ outcome: "completed" as const }),
        },
      };
      const result = await Effect.runPromise(
        uninstall({
          dryRun: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
        }).pipe(
          Effect.provide(
            Layer.succeed(
              HostMaintenanceRegistry,
              HostMaintenanceRegistry.of({ maintainers: [{ ...maintainer, pluginId: "@lando/test" }] }),
            ),
          ),
        ),
      );
      const step = result.steps.find((entry) => entry.id === contributedStepId("fake-helper", "unit-files"));
      expect(step?.status).toBe("owned");
      expect(formatUninstallResult(result)).toContain(join(root, "helper.unit"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("foreign contributed step stays manual and is not deleted", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const target = join(root, "foreign.unit");
    writeFileSync(target, "foreign\n", "utf-8");
    try {
      let executeCalls = 0;
      const maintainer = {
        id: "fake-helper",
        uninstall: {
          plan: () =>
            Effect.succeed([
              {
                id: "unit-files",
                label: "unit files",
                target,
                destructive: true,
                status: "user-owned" as const,
                detail: "belongs to another install",
              },
            ]),
          execute: () => {
            executeCalls += 1;
            return Effect.succeed({ outcome: "completed" as const });
          },
        },
      };
      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
          elevate: async () => {
            throw new Error("must not elevate for foreign helper");
          },
        }).pipe(
          Effect.provide(
            Layer.succeed(
              HostMaintenanceRegistry,
              HostMaintenanceRegistry.of({ maintainers: [{ ...maintainer, pluginId: "@lando/test" }] }),
            ),
          ),
        ),
      );
      const step = result.steps.find((entry) => entry.id === contributedStepId("fake-helper", "unit-files"));
      expect(step?.status).toBe("user-owned");
      expect(step?.outcome).toBe("manual");
      expect(executeCalls).toBe(0);
      expect(existsSync(target)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not delete a contribution that reports user-owned", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const target = join(root, "mismatch.unit");
    writeFileSync(target, "unmarked\n", "utf-8");
    try {
      const maintainer = {
        id: "fake-helper",
        uninstall: {
          plan: () =>
            Effect.succeed([
              {
                id: "unit-files",
                label: "unit files",
                target,
                destructive: true,
                status: "user-owned" as const,
                detail: "unmarked helper",
              },
            ]),
          execute: () => Effect.succeed({ outcome: "completed" as const }),
        },
      };
      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
        }).pipe(
          Effect.provide(
            Layer.succeed(
              HostMaintenanceRegistry,
              HostMaintenanceRegistry.of({ maintainers: [{ ...maintainer, pluginId: "@lando/test" }] }),
            ),
          ),
        ),
      );
      const step = result.steps.find((entry) => entry.id === contributedStepId("fake-helper", "unit-files"));
      expect(step?.status).toBe("user-owned");
      expect(existsSync(target)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Linux purge removes a helper-only partial runtime directory without spawning Podman", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const runtimeDir = join(userDataRoot, "runtime");
    mkdirSync(join(runtimeDir, "bin"), { recursive: true });
    mkdirSync(join(runtimeDir, "config"), { recursive: true });
    mkdirSync(join(runtimeDir, "run"), { recursive: true });
    writeFileSync(join(runtimeDir, "bin", "nft"), "#!/bin/sh\n");
    writeFileSync(join(runtimeDir, "config", "containers.conf"), "[containers]\n");
    writeFileSync(join(runtimeDir, "run", "service.log"), "partial setup log\n");

    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    const preparation = makePrepareUninstallCleanup(
      [],
      async (_file, args) => {
        execCalls.push([...args]);
        throw new Error("must not spawn podman");
      },
      "linux",
      {
        prepareRuntimeDir: (dir) => {
          prepareCalls.push(dir);
          return Effect.fail(new Error("must not prepare private runtime dir"));
        },
      },
    );
    try {
      const result = await Effect.runPromise(
        uninstall(
          uninstallOptionsFromInput(
            {
              flags: { yes: true, purge: true },
              _userDataRoot: userDataRoot,
              _userCacheRoot: userCacheRoot,
              ...sandboxCliExtras(root),
              _reportFallbackDir: join(root, "fallback"),
              _terminateRuntimeBinProcesses: async () => {},
            },
            preparation,
          ),
        ),
      );

      expect(result.failed).toBe(false);
      expect(existsSync(runtimeDir)).toBe(false);
      expect(execCalls).toEqual([]);
      expect(prepareCalls).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Linux purge fails closed when runtime/storage is non-empty and Podman is missing", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const storageLock = join(userDataRoot, "runtime", "storage", "storage.lock");
    mkdirSync(dirname(storageLock), { recursive: true });
    writeFileSync(storageLock, "lock\n");

    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    const preparation = makePrepareUninstallCleanup(
      [],
      async (_file, args) => {
        execCalls.push([...args]);
        throw new Error("must not spawn podman");
      },
      "linux",
      {
        prepareRuntimeDir: (dir) => {
          prepareCalls.push(dir);
          return Effect.fail(new Error("must not prepare private runtime dir"));
        },
      },
    );
    try {
      const result = await Effect.runPromise(
        uninstall(
          uninstallOptionsFromInput(
            {
              flags: { yes: true, purge: true },
              _userDataRoot: userDataRoot,
              _userCacheRoot: userCacheRoot,
              ...sandboxCliExtras(root),
              _reportFallbackDir: join(root, "fallback"),
              _terminateRuntimeBinProcesses: async () => {},
            },
            preparation,
          ),
        ),
      );

      expect(result.failed).toBe(true);
      expect(formatUninstallResult(result)).toContain("Podman binary is missing");
      expect(existsSync(storageLock)).toBe(true);
      expect(execCalls).toEqual([]);
      expect(prepareCalls).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
