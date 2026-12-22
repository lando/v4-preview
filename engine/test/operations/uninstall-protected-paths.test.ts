import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { privateRuntimeDirName } from "@lando/container-runtime/podman/managed-invocation";
import type { ManagedRuntimeDirFsSeam } from "@lando/container-runtime/podman/managed-runtime-base";
import { acquireColdConfig, makeLandoPaths } from "@lando/paths";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { makePrepareUninstallCleanup } from "../../src/install/uninstall-discovery.ts";
import { uninstall } from "../../src/operations/uninstall.ts";
import { removeExcept } from "../../src/operations/uninstall-protected-paths.ts";
import { HostMaintenanceRegistry } from "../../src/runtime/host-maintenance.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

type Roots = ReturnType<typeof makeUninstallRoots>;
const rootsForTest = () => {
  const roots = makeUninstallRoots("lando-uninstall-protected-");
  return { ...roots, [Symbol.dispose]: () => rmSync(roots.root, { recursive: true, force: true }) };
};

const runUninstall = (
  options: Parameters<typeof uninstall>[0],
  paths: () => readonly string[],
  coldConfig?: Parameters<typeof uninstall>[1],
) => {
  const maintainer: HostMaintenanceContribution = {
    id: "test-maintainer",
    uninstall: {
      plan: () => Effect.succeed([]),
      protectedPaths: () => Effect.sync(() => ({ _tag: "paths", paths: paths() })),
      execute: () => Effect.succeed({ outcome: "completed" }),
    },
  };
  return Effect.runPromise(
    uninstall(options, coldConfig).pipe(
      Effect.provide(PrivateFileAccessService.layer),
      Effect.provideService(HostMaintenanceRegistry, {
        maintainers: [{ ...maintainer, pluginId: "@lando/test" }],
      }),
    ),
  );
};

const install = (roots: Roots) => {
  const paths = makeLandoPaths(roots);
  const binary = join(paths.binDir, process.platform === "win32" ? "lando4.exe" : "lando4");
  const record = paths.installRecordFile;
  for (const path of [binary, record]) mkdirSync(dirname(path), { recursive: true });
  const bytes = Buffer.from("Lando executable");
  writeFileSync(binary, bytes, { mode: 0o755 });
  writeFileSync(
    record,
    JSON.stringify({
      version: 1,
      data: {
        executable: {
          path: binary,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
          channel: "stable",
          platform: "linux-x64",
          releaseVersion: "4.2.0",
        },
        shellProfiles: [],
      },
    }),
  );
  return { binary, record };
};

test("removeExcept keeps a protected directory and does not follow a symlink to it", async () => {
  using roots = rootsForTest();
  const hole = join(roots.root, "protected");
  const link = join(roots.root, "link");
  mkdirSync(hole);
  writeFileSync(join(hole, "rootCA-key.pem"), "secret");
  writeFileSync(join(roots.root, "gone.txt"), "delete me");
  symlinkSync(hole, link);

  const kept = await removeExcept(roots.root, [{ path: hole, canonical: hole }]);

  expect(kept).toEqual([hole]);
  expect(existsSync(join(hole, "rootCA-key.pem"))).toBe(true);
  expect(existsSync(link)).toBe(true);
  expect(existsSync(join(roots.root, "gone.txt"))).toBe(false);
});

test("removeExcept keeps a symlink whose target is a protected path outside the directory", async () => {
  using roots = rootsForTest();
  const outside = join(roots.root, "protected");
  const cache = join(roots.root, "cache");
  const link = join(cache, "caroot");
  mkdirSync(outside);
  writeFileSync(join(outside, "rootCA-key.pem"), "secret");
  mkdirSync(cache);
  writeFileSync(join(cache, "gone.txt"), "delete me");
  symlinkSync(outside, link);

  const kept = await removeExcept(cache, [{ path: outside, canonical: outside }]);

  expect(kept).toEqual([outside]);
  expect(existsSync(link)).toBe(true);
  expect(existsSync(join(outside, "rootCA-key.pem"))).toBe(true);
  expect(existsSync(join(cache, "gone.txt"))).toBe(false);
});

test.each([
  ["user-data-root", "userDataRoot"],
  ["user-conf-root", "userConfRoot"],
  ["user-cache-root", "userCacheRoot"],
] as const)("purge keeps a protected path inside %s and still removes the install", async (id, rootKey) => {
  using roots = rootsForTest();
  const { binary, record } = install(roots);
  const protectedDir = join(roots[rootKey], "protected");
  const sibling = join(roots[rootKey], "gone.txt");
  mkdirSync(protectedDir, { recursive: true });
  writeFileSync(sibling, "delete me");
  mkdirSync(roots.userConfRoot, { recursive: true });
  mkdirSync(roots.userCacheRoot, { recursive: true });

  const result = await runUninstall(sandboxUninstallOptions(roots, { purge: true, yes: true }), () => [
    protectedDir,
  ]);

  expect(result.failed).toBe(false);
  expect(result.steps.find((step) => step.id === id)).toMatchObject({
    outcome: "completed",
    detail: expect.stringContaining(protectedDir),
  });
  expect(existsSync(protectedDir)).toBe(true);
  expect(existsSync(sibling)).toBe(false);
  expect(existsSync(binary)).toBe(false);
  expect(existsSync(record)).toBe(false);
  if (rootKey !== "userConfRoot") expect(existsSync(roots.userConfRoot)).toBe(false);
  if (rootKey !== "userCacheRoot") expect(existsSync(roots.userCacheRoot)).toBe(false);
});

test("purge dry-run identifies overlap through a symlink to an ancestor of the removal target", async () => {
  using roots = rootsForTest();
  const protectedDir = join(roots.root, "parent");
  const alias = join(roots.root, "parent-alias");
  const config = join(protectedDir, "config");
  mkdirSync(config, { recursive: true });
  symlinkSync(protectedDir, alias, "junction");

  const result = await runUninstall(
    sandboxUninstallOptions(roots, { purge: true, dryRun: true, userConfRoot: config }),
    () => [alias],
  );

  expect(result.steps.find((step) => step.id === "user-conf-root")).toMatchObject({
    status: "owned",
    target: config,
    detail: expect.stringContaining(alias),
  });
  expect(existsSync(config)).toBe(true);
});

test("a protected path whose realpath fails other than ENOENT blocks every purge removal", async () => {
  using roots = rootsForTest();
  const { binary, record } = install(roots);
  const unusablePath = join(roots.root, "file", "directory");
  writeFileSync(dirname(unusablePath), "not a directory");
  for (const root of [roots.userConfRoot, roots.userCacheRoot]) mkdirSync(root);

  const result = await runUninstall(sandboxUninstallOptions(roots, { purge: true, yes: true }), () => [
    unusablePath,
  ]);

  for (const id of ["user-data-root", "user-conf-root", "user-cache-root"]) {
    expect(result.steps.find((step) => step.id === id)?.outcome).toBe("failed");
  }
  for (const path of [binary, record, roots.userConfRoot, roots.userCacheRoot]) {
    expect(existsSync(path)).toBe(true);
  }
});

test.skipIf(process.platform === "win32")(
  "purge protects a hole inside the selected fallback runtime dir when the recorded dir is gone",
  async () => {
    using roots = rootsForTest();
    const runtimeDir = makeLandoPaths(roots).runtimeDir;
    mkdirSync(join(runtimeDir, "run"), { recursive: true });
    const canonicalRuntimeDir = realpathSync(runtimeDir);
    const missingRecorded = join("/missing/recorded-dir", privateRuntimeDirName(canonicalRuntimeDir));
    writeFileSync(
      join(runtimeDir, "run", "podman.pid.launch.json"),
      JSON.stringify({ pid: 4321, env: { XDG_RUNTIME_DIR: missingRecorded } }),
    );
    const xdgBase = join(roots.root, "xdg-base");
    mkdirSync(xdgBase, { mode: 0o700 });
    const fallbackDir = join(xdgBase, privateRuntimeDirName(canonicalRuntimeDir));
    mkdirSync(fallbackDir, { mode: 0o700 });
    const protectedFile = join(fallbackDir, "protected.txt");
    const removedFile = join(fallbackDir, "removed.txt");
    writeFileSync(protectedFile, "keep");
    writeFileSync(removedFile, "remove");
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? uid;
    const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const fs: ManagedRuntimeDirFsSeam = {
      realpath: (path) => Effect.succeed(path === runtimeDir ? canonicalRuntimeDir : path),
      stat: (path) =>
        path === xdgBase
          ? Effect.succeed({ isDirectory: true, isSymbolicLink: false, uid, gid, mode: 0o40700 })
          : Effect.fail(missing()),
      lstat: () => Effect.fail(missing()),
      mkdir: () => Effect.void,
      chmod: () => Effect.void,
    };
    const { remove: _remove, ...options } = sandboxUninstallOptions(roots, { purge: true, yes: true });

    const result = await runUninstall(
      {
        ...options,
        env: { ...process.env, XDG_RUNTIME_DIR: xdgBase },
        runtimeDirSeams: { fs, getuid: () => uid },
      },
      () => [protectedFile],
    );

    expect(result.failed).toBe(false);
    expect(existsSync(protectedFile)).toBe(true);
    expect(existsSync(removedFile)).toBe(false);
    expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
      outcome: "completed",
    });
  },
);

test("purge does not delete a runtime directory whose real path cannot be resolved", async () => {
  using roots = rootsForTest();
  const { binary, record } = install(roots);
  const runtime = makeLandoPaths(roots).runtimeDir;
  const protectedDir = join(roots.userConfRoot, "protected");
  mkdirSync(dirname(runtime), { recursive: true });
  mkdirSync(protectedDir, { recursive: true });
  symlinkSync("runtime-loop", join(dirname(runtime), "runtime-loop"));
  symlinkSync("runtime-loop", runtime);
  let removedRuntime = false;
  let cleaned = false;

  const result = await runUninstall(
    sandboxUninstallOptions(roots, {
      purge: true,
      yes: true,
      remove: async (path) => {
        if (path === runtime) removedRuntime = true;
        await rm(path, { recursive: true, force: true });
      },
      cleanupDiscoveredApps: async () => {
        cleaned = true;
      },
      teardownRuntimeService: async () => ({ terminated: true }),
      terminateRuntimeBinProcesses: async () => {},
    }),
    () => [protectedDir],
  );

  expect(result.failed).toBe(true);
  expect(result.steps.find((step) => step.id === "running-apps")?.outcome).toBe("failed");
  expect(cleaned).toBe(false);
  expect(removedRuntime).toBe(false);
  expect(lstatSync(runtime).isSymbolicLink()).toBe(true);
  expect(existsSync(binary)).toBe(true);
  expect(existsSync(record)).toBe(true);
});

test("purge does not delete a runtime directory that becomes unresolvable before removal", async () => {
  using roots = rootsForTest();
  const { binary, record } = install(roots);
  const runtime = makeLandoPaths(roots).runtimeDir;
  const protectedDir = join(roots.userConfRoot, "protected");
  mkdirSync(runtime, { recursive: true });
  mkdirSync(protectedDir, { recursive: true });
  let removedRuntime = false;

  const result = await runUninstall(
    sandboxUninstallOptions(roots, {
      purge: true,
      yes: true,
      remove: async (path) => {
        if (path === runtime) removedRuntime = true;
        await rm(path, { recursive: true, force: true });
      },
      teardownRuntimeService: async () => {
        rmSync(runtime, { recursive: true, force: true });
        symlinkSync("runtime-loop", join(dirname(runtime), "runtime-loop"));
        symlinkSync("runtime-loop", runtime);
        return { terminated: true };
      },
      terminateRuntimeBinProcesses: async () => {},
    }),
    () => [protectedDir],
  );

  expect(result.steps.find((step) => step.id === "runtime-service")?.outcome).toBe("failed");
  expect(removedRuntime).toBe(false);
  expect(lstatSync(runtime).isSymbolicLink()).toBe(true);
  expect(existsSync(binary)).toBe(true);
  expect(existsSync(record)).toBe(true);
});

test("purge rechecks the runtime directory immediately before removal", async () => {
  using roots = rootsForTest();
  const { binary, record } = install(roots);
  const runtime = makeLandoPaths(roots).runtimeDir;
  const protectedDir = join(runtime, "protected");
  mkdirSync(runtime, { recursive: true });

  const result = await runUninstall(
    sandboxUninstallOptions(roots, {
      purge: true,
      yes: true,
      teardownRuntimeService: async () => {
        mkdirSync(protectedDir);
        return { terminated: true };
      },
      terminateRuntimeBinProcesses: async () => {},
    }),
    () => (existsSync(protectedDir) ? [protectedDir] : []),
  );

  expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
    outcome: "completed",
    detail: expect.stringContaining(protectedDir),
  });
  expect(existsSync(protectedDir)).toBe(true);
  expect(existsSync(binary)).toBe(false);
  expect(existsSync(record)).toBe(false);
});

test("purge keeps a protected path inside host-proxy state and deletes the rest", async () => {
  using roots = rootsForTest();
  const { hostProxyRunRoot } = makeLandoPaths(roots);
  const workerDir = join(hostProxyRunRoot, "worker");
  const protectedDir = join(workerDir, "protected");
  const sibling = join(workerDir, "gone.txt");
  mkdirSync(protectedDir, { recursive: true });
  writeFileSync(sibling, "delete me");

  const result = await runUninstall(sandboxUninstallOptions(roots, { purge: true, yes: true }), () => [
    protectedDir,
  ]);

  expect(result.steps.find((step) => step.id === "host-proxy-sessions")).toMatchObject({
    outcome: "completed",
    detail: expect.stringContaining(protectedDir),
  });
  expect(existsSync(protectedDir)).toBe(true);
  expect(existsSync(sibling)).toBe(false);
});

test("purge dry-run says the volume sweep is skipped when storage holds a protected path", async () => {
  using roots = rootsForTest();
  const { runtimeDir } = makeLandoPaths(roots);
  const protectedDir = join(runtimeDir, "storage", "volumes", "app", "_data", "protected");
  mkdirSync(protectedDir, { recursive: true });

  const result = await runUninstall(sandboxUninstallOptions(roots, { purge: true, dryRun: true }), () => [
    protectedDir,
  ]);

  expect(result.dryRun).toBe(true);
  expect(result.steps.find((step) => step.id === "running-apps")?.detail).toContain(
    "Skipped provider resource cleanup",
  );
  expect(result.steps.find((step) => step.id === "running-apps")?.detail).toContain(
    "Managed storage is kept",
  );
  expect(existsSync(protectedDir)).toBe(true);
});

test("purge protects managed storage before native cleanup can remove a volume", async () => {
  using roots = rootsForTest();
  const { runtimeDir } = makeLandoPaths(roots);
  const storage = join(runtimeDir, "storage");
  const protectedDir = join(storage, "volumes", "app", "_data", "protected");
  const sibling = join(storage, "volumes", "other", "_data", "keep-me.txt");
  mkdirSync(protectedDir, { recursive: true });
  mkdirSync(dirname(sibling), { recursive: true });
  writeFileSync(sibling, "volume");

  let cleaned = false;
  const result = await runUninstall(
    sandboxUninstallOptions(roots, {
      purge: true,
      yes: true,
      cleanupDiscoveredApps: async () => {
        cleaned = true;
        await rm(storage, { recursive: true, force: true });
      },
    }),
    () => [protectedDir],
  );

  expect(cleaned).toBe(false);
  expect(result.steps.find((step) => step.id === "running-apps")).toMatchObject({
    outcome: "completed",
    detail: expect.stringContaining("Skipped provider resource cleanup"),
  });
  expect(existsSync(protectedDir)).toBe(true);
  expect(existsSync(sibling)).toBe(true);
});

test("purge never spawns the private reset when protected paths sit inside managed storage", async () => {
  using roots = rootsForTest();
  const { runtimeDir } = makeLandoPaths(roots);
  const protectedDir = join(runtimeDir, "storage", "volumes", "app", "_data", "protected");
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  mkdirSync(protectedDir, { recursive: true });
  writeFileSync(join(runtimeDir, "bin", "podman"), "fixture");
  const calls: string[][] = [];
  const exec = async (_file: string, args: readonly string[]) => {
    calls.push([...args]);
    if (args.includes("--version")) return { stdout: "podman" };
    return { stdout: "" };
  };
  const result = await runUninstall(
    sandboxUninstallOptions(roots, {
      purge: true,
      yes: true,
      prepareResourceCleanup: makePrepareUninstallCleanup([], exec, "linux", {
        prepareRuntimeDir: () => Effect.succeed(join(roots.root, "xdg")),
      }),
      teardownRuntimeService: async () => ({ terminated: true }),
      terminateRuntimeBinProcesses: async () => {},
    }),
    () => [protectedDir],
  );
  expect(result.steps.find((step) => step.id === "running-apps")).toMatchObject({
    outcome: "completed",
    detail: expect.stringContaining("Skipped provider resource cleanup"),
  });
  expect(calls.some((args) => args.includes("pod") && args.includes("rm"))).toBe(false);
  expect(calls.some((args) => args.includes("rm") && !args.includes("pod"))).toBe(false);
  expect(existsSync(protectedDir)).toBe(true);
});

test("purge rechecks each host-proxy worker directory after starting session cleanup", async () => {
  using roots = rootsForTest();
  const { hostProxyRunRoot } = makeLandoPaths(roots);
  const workerDir = join(hostProxyRunRoot, "stale-worker");
  const protectedDir = join(workerDir, "protected");
  mkdirSync(workerDir, { recursive: true });

  const result = await runUninstall(
    sandboxUninstallOptions(roots, {
      purge: true,
      yes: true,
      teardownHostProxySessions: async (_userDataRoot, removeDir) => {
        mkdirSync(protectedDir);
        writeFileSync(join(workerDir, "gone.txt"), "delete me");
        if (removeDir === undefined) throw new Error("purge must delete through the hole-aware remover");
        await removeDir(workerDir);
      },
    }),
    () => (existsSync(protectedDir) ? [protectedDir] : []),
  );

  expect(result.steps.find((step) => step.id === "host-proxy-sessions")).toMatchObject({
    outcome: "completed",
    detail: expect.stringContaining(protectedDir),
  });
  expect(existsSync(protectedDir)).toBe(true);
  expect(existsSync(join(workerDir, "gone.txt"))).toBe(false);
});

test("purge keeps a protected path that appears while the install record is retired", async () => {
  using roots = rootsForTest();
  const { record } = install(roots);
  const protectedDir = join(roots.userDataRoot, "protected");

  const result = await runUninstall(
    sandboxUninstallOptions(roots, {
      purge: true,
      yes: true,
      remove: async (path) => {
        await rm(path, { recursive: true, force: true });
        if (path === record) mkdirSync(protectedDir);
      },
    }),
    () => (existsSync(protectedDir) ? [protectedDir] : []),
  );

  expect(result.failed).toBe(false);
  expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
    outcome: "completed",
    detail: expect.stringContaining(protectedDir),
  });
  expect(existsSync(protectedDir)).toBe(true);
});

test("purge keeps the install when the data root contains an unresolvable symlink", async () => {
  using roots = rootsForTest();
  const { binary, record } = install(roots);
  const protectedDir = join(roots.userConfRoot, "protected");
  const loop = join(roots.userDataRoot, "loop");
  mkdirSync(protectedDir, { recursive: true });
  symlinkSync("loop", loop);

  await runUninstall(sandboxUninstallOptions(roots, { purge: true, yes: true }), () => [protectedDir]);

  expect(existsSync(binary)).toBe(true);
  expect(existsSync(record)).toBe(true);
  expect(lstatSync(loop).isSymbolicLink()).toBe(true);
});

test("keep-data retires the install without consulting protected paths", async () => {
  using roots = rootsForTest();
  const { binary, record } = install(roots);
  const protectedDir = join(roots.userDataRoot, "protected");
  mkdirSync(protectedDir);

  const result = await runUninstall(sandboxUninstallOptions(roots, { keepData: true, yes: true }), () =>
    expect.unreachable("keep-data does not consult protected paths"),
  );

  expect(result.failed).toBe(false);
  expect(existsSync(protectedDir)).toBe(true);
  expect(existsSync(binary)).toBe(false);
  expect(existsSync(record)).toBe(false);
});

test("explicit uninstall roots win over the invocation's config snapshot", async () => {
  using roots = rootsForTest();
  using snapshotRoots = rootsForTest();
  const { coldConfig } = acquireColdConfig({
    env: {
      LANDO_USER_DATA_ROOT: snapshotRoots.userDataRoot,
      LANDO_USER_CACHE_ROOT: snapshotRoots.userCacheRoot,
      LANDO_USER_CONF_ROOT: snapshotRoots.userConfRoot,
    },
  });

  const result = await runUninstall(
    sandboxUninstallOptions(roots, { purge: true, dryRun: true }),
    () => [],
    coldConfig,
  );

  expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({
    target: roots.userDataRoot,
  });
  expect(result.steps.find((step) => step.id === "user-cache-root")).toMatchObject({
    target: roots.userCacheRoot,
  });
});
