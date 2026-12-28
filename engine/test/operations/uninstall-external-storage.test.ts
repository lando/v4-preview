import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { ProviderPurgeHook } from "@lando/sdk/plugins";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { UninstallRelocatedStorageError } from "../../src/install/relocated-storage-refusal.ts";
import { makePrepareUninstallCleanup } from "../../src/install/uninstall-discovery.ts";
import { type UninstallOptions, uninstall } from "../../src/operations/uninstall.ts";
import { defaultRemoveRuntimeDir } from "../../src/operations/uninstall-runtime-dir.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

const runUninstall = (options: UninstallOptions) =>
  Effect.runPromise(uninstall(options).pipe(Effect.provide(PrivateFileAccessService.layer)));

const runFailure = (options: UninstallOptions) =>
  runUninstall(options).then(
    () => new Error("expected uninstall to refuse"),
    (cause: unknown) => cause,
  );

type Layout = "relocated-runtime" | "relocated-storage" | "clean";

interface ManagedFixture {
  readonly roots: ReturnType<typeof makeUninstallRoots>;
  readonly runtimeDir: string;
  readonly storageDir: string;
  readonly relocatedTarget: string;
  readonly calls: string[][];
  readonly deletes: string[];
  readonly teardownCalls: string[];
  readonly removeCalls: string[];
  readonly exec: (
    file: string,
    args: readonly string[],
    options: { readonly timeout: number },
  ) => Promise<{ readonly stdout: string }>;
}

const withManagedRoots = async (
  layout: Layout,
  body: (fixture: ManagedFixture) => Promise<void>,
): Promise<void> => {
  const roots = makeUninstallRoots("lando-uninstall-relocated-");
  const paths = makeLandoPaths({ userDataRoot: roots.userDataRoot });
  const runtimeDir = paths.runtimeDir;
  const storageDir = join(runtimeDir, "storage");
  const relocatedTarget = join(roots.root, "relocated");
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  writeFileSync(join(runtimeDir, "bin", "podman"), "fixture");
  mkdirSync(relocatedTarget, { recursive: true });
  writeFileSync(join(relocatedTarget, "storage.lock"), "relocated");
  if (layout === "clean") {
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(join(storageDir, "storage.lock"), "");
  } else if (layout === "relocated-runtime") {
    rmSync(runtimeDir, { recursive: true, force: true });
    symlinkSync(relocatedTarget, runtimeDir);
  } else {
    symlinkSync(relocatedTarget, storageDir);
  }
  const calls: string[][] = [];
  const deletes: string[] = [];
  const teardownCalls: string[] = [];
  const removeCalls: string[] = [];
  const exec = async (_file: string, args: readonly string[]) => {
    calls.push([...args]);
    if (args.includes("--version")) return { stdout: "podman" };
    return { stdout: "" };
  };
  try {
    await body({
      roots,
      runtimeDir,
      storageDir,
      relocatedTarget,
      calls,
      deletes,
      teardownCalls,
      removeCalls,
      exec,
    });
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
};

const optionsFor = (fixture: ManagedFixture, extra: UninstallOptions = {}): UninstallOptions =>
  sandboxUninstallOptions(fixture.roots, {
    prepareResourceCleanup: makePrepareUninstallCleanup([], fixture.exec, "linux", {
      prepareRuntimeDir: () => Effect.succeed(join(fixture.roots.root, "xdg")),
    }),
    teardownRuntimeService: async () => {
      fixture.deletes.push("DELETE storage container");
      fixture.teardownCalls.push("teardown");
      return { stopped: [], notStopped: [] };
    },
    teardownProviderMachines: async () => {
      fixture.teardownCalls.push("machine");
      return { removed: true };
    },
    remove: async (path) => {
      fixture.removeCalls.push(path);
      if (path === join(fixture.roots.userDataRoot, "runtime")) {
        const privateDir = join(fixture.roots.root, "private");
        mkdirSync(privateDir, { recursive: true, mode: 0o700 });
        await defaultRemoveRuntimeDir(path, {
          userDataRoot: fixture.roots.userDataRoot,
          resolvePrivateRuntimeDir: async () => undefined,
          preparePrivateRuntimeDir: async () => privateDir,
          terminate: async () => undefined,
          unshareRm: async () => undefined,
          terminatePause: async () => undefined,
          removePrivateRuntimeDir: async () => undefined,
        });
      } else {
        rmSync(path, { recursive: true, force: true });
      }
    },
    terminateRuntimeBinProcesses: async () => undefined,
    ...extra,
  });

test.each(["relocated-runtime", "relocated-storage"] as const)(
  "executing purge refuses %s before any spawn, teardown, or removal",
  (kind) =>
    withManagedRoots(kind, async (f) => {
      const failure = await runFailure(optionsFor(f, { purge: true, yes: true }));
      expect(failure).toBeInstanceOf(UninstallRelocatedStorageError);
      if (!(failure instanceof UninstallRelocatedStorageError)) throw failure;
      expect(failure._tag).toBe("UninstallRelocatedStorageError");
      expect(failure.entry).toBe(kind === "relocated-runtime" ? "runtime" : "storage");
      expect(failure.link).toBe(kind === "relocated-runtime" ? f.runtimeDir : f.storageDir);
      expect(failure.target).toBe(f.relocatedTarget);
      expect(failure.dataRoot).toBe(f.roots.userDataRoot);
      expect(failure.remediation).toContain("lando uninstall --purge --dry-run");
      expect(failure.remediation).toContain("lando uninstall --purge --yes");
      expect(f.calls).toEqual([]);
      expect(f.deletes).toEqual([]);
      expect(f.teardownCalls).toEqual([]);
      expect(f.removeCalls).toEqual([]);
      expect(lstatSync(kind === "relocated-runtime" ? f.runtimeDir : f.storageDir)).toBeDefined();
      expect(existsSync(join(f.relocatedTarget, "storage.lock"))).toBe(true);
    }),
);

test.each(["relocated-runtime", "relocated-storage"] as const)(
  "a purge plan for %s is manual on running-apps with remediation and no side effects",
  (kind) =>
    withManagedRoots(kind, async (f) => {
      for (const flags of [
        { dryRun: true, yes: false },
        { dryRun: false, yes: false },
      ] as const) {
        const result = await runUninstall(optionsFor(f, { purge: true, ...flags }));
        expect(result.failed).toBe(false);
        expect(result.refused).toBe(!flags.dryRun);
        expect(result.engines).toBeUndefined();
        const step = result.steps.find((candidate) => candidate.id === "running-apps");
        expect(step).toMatchObject({ status: "manual" });
        expect(step?.detail).toContain("symbolic link");
        expect(step?.detail).toContain(f.relocatedTarget);
        expect(step?.detail).toContain(kind === "relocated-runtime" ? f.runtimeDir : f.storageDir);
        expect(step?.detail).toContain("move the storage back to a real directory");
        expect(step?.detail).toContain("delete the link target yourself");
      }
      expect(f.calls).toEqual([]);
      expect(f.deletes).toEqual([]);
      expect(f.teardownCalls).toEqual([]);
      expect(f.removeCalls).toEqual([]);
      expect(lstatSync(kind === "relocated-runtime" ? f.runtimeDir : f.storageDir)).toBeDefined();
      expect(existsSync(join(f.relocatedTarget, "storage.lock"))).toBe(true);
    }),
);

test("keep-data completes without touching a relocated link or its target", () =>
  withManagedRoots("relocated-storage", async (f) => {
    const result = await runUninstall(optionsFor(f, { keepData: true, yes: true }));
    expect(result.failed).toBe(false);
    expect(f.teardownCalls).toEqual([]);
    expect(lstatSync(f.storageDir)).toBeDefined();
    expect(existsSync(join(f.relocatedTarget, "storage.lock"))).toBe(true);
  }));

test.each(["dangling-runtime", "dangling-storage"] as const)(
  "purge proceeds with zero spawns and removes the dangling %s link",
  (kind) =>
    withManagedRoots("clean", async (f) => {
      const dangling = join(f.roots.root, "missing-target");
      const link = kind === "dangling-runtime" ? f.runtimeDir : f.storageDir;
      if (kind === "dangling-runtime") rmSync(f.runtimeDir, { recursive: true, force: true });
      else rmSync(f.storageDir, { recursive: true, force: true });
      symlinkSync(dangling, link);
      const result = await runUninstall(optionsFor(f, { purge: true, yes: true }));
      expect(result.failed).toBe(false);
      expect(f.calls).toEqual([]);
      expect(existsSync(link)).toBe(false);
      expect(existsSync(f.runtimeDir)).toBe(false);
    }),
);

test("a regular file at runtime/storage keeps the managed-storage rejection", () =>
  withManagedRoots("clean", async (f) => {
    rmSync(f.storageDir, { recursive: true, force: true });
    writeFileSync(f.storageDir, "not a directory");
    const result = await runUninstall(optionsFor(f, { purge: true, yes: true }));
    expect(result.failed).toBe(true);
    const step = result.steps.find((candidate) => candidate.id === "running-apps");
    expect(step).toMatchObject({ outcome: "failed" });
    expect(step?.error).toContain("Cannot inspect managed runtime storage; preserve storage and state.");
    expect(f.calls).toEqual([]);
    expect(f.deletes).toEqual([]);
    expect(f.teardownCalls).toEqual([]);
    expect(existsSync(join(f.roots.userDataRoot, "runtime", "storage"))).toBe(true);
  }));

test("a verified created machine tells its lando hook to skip live resources and purge removes the machine", async () => {
  const roots = makeUninstallRoots("lando-uninstall-created-hook-skip-");
  const stateDir = join(roots.userDataRoot, "providers", "provider-lando");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "setup-state.json"),
    JSON.stringify({ machine: { name: "lando", createdByLando: true, createdAt: "recorded" } }),
  );
  let hookCalls = 0;
  let skippedLiveResources = false;
  let machineRemoved = false;
  const purge: ProviderPurgeHook = (hookInput) => {
    hookCalls += 1;
    skippedLiveResources = hookInput.skipLiveResources === true;
    if (!skippedLiveResources)
      return Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "purge",
          message: "ping answered but list failed",
          remediation: "Retry",
        }),
      );
    return Effect.succeed({
      kind: "skipped" as const,
      endpoint: "fixture-vm",
      reason: "the verified Lando-created machine is removed whole",
    });
  };
  const exec = async (_file: string, args: readonly string[]) => {
    if (args[0] === "machine") return { stdout: JSON.stringify([{ Created: "recorded", State: "running" }]) };
    if (args.includes("--version")) return { stdout: "podman" };
    return { stdout: "" };
  };
  const prepareResourceCleanup = makePrepareUninstallCleanup(
    [{ providerId: "lando", purge }],
    exec,
    "win32",
    { hostEnv: { ...process.env, CONTAINER_HOST: "unix:///hostile.sock" } },
  );
  try {
    const result = await runUninstall(
      sandboxUninstallOptions(roots, {
        purge: true,
        yes: true,
        prepareResourceCleanup,
        readManagedProviderMachine: () => ({ ownership: "owned", name: "lando", createdAt: "recorded" }),
        teardownProviderMachines: async (root) => {
          machineRemoved = root === roots.userDataRoot;
          return { removed: true, name: "lando" };
        },
        exists: () => false,
        remove: async () => {},
        terminateRuntimeBinProcesses: async () => {},
        teardownRuntimeService: async () => ({ stopped: [], notStopped: [] }),
      }),
    );
    expect(result.failed).toBe(false);
    expect(hookCalls).toBe(1);
    expect(skippedLiveResources).toBe(true);
    expect(machineRemoved).toBe(true);
    expect(result.steps.find((step) => step.id === "managed-provider-machines")).toMatchObject({
      outcome: "completed",
    });
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("a purge dry run with the managed service down spawns no runtime and prepares no private dir", () =>
  withManagedRoots("clean", async (f) => {
    let prepared = 0;
    const result = await runUninstall(
      sandboxUninstallOptions(f.roots, {
        purge: true,
        dryRun: true,
        prepareResourceCleanup: makePrepareUninstallCleanup([], f.exec, "linux", {
          prepareRuntimeDir: () => {
            prepared += 1;
            return Effect.succeed(join(f.roots.root, "xdg"));
          },
        }),
      }),
    );
    expect(result.dryRun).toBe(true);
    expect(result.failed).toBe(false);
    const privateEngine = result.engines?.find((engine) => engine.scope === "private-storage");
    expect(privateEngine).toMatchObject({
      provider: "lando",
      placement: "linux-runtime",
      scope: "private-storage",
      inspection: { status: "uninspected" },
    });
    const reason = privateEngine?.inspection.status === "uninspected" ? privateEngine.inspection.reason : "";
    expect(reason).toContain("managed runtime is not running");
    const detail = result.steps.find((step) => step.id === "running-apps")?.detail ?? "";
    expect(detail).not.toContain("could not be counted");
    expect(detail).not.toContain("managed runtime is not running");
    expect(f.calls).toEqual([]);
    expect(prepared).toBe(0);
  }));

test("a storage swap after discovery refuses before reset spawns or provider teardown", () =>
  withManagedRoots("clean", async (f) => {
    const base = makePrepareUninstallCleanup([], f.exec, "linux", {
      prepareRuntimeDir: () => Effect.succeed(join(f.roots.root, "xdg")),
    });
    const prepareResourceCleanup: NonNullable<UninstallOptions["prepareResourceCleanup"]> = async (
      ...args
    ) => {
      const prepared = await base(...args);
      rmSync(f.storageDir, { recursive: true, force: true });
      symlinkSync(f.relocatedTarget, f.storageDir);
      return prepared;
    };
    const failure = await runFailure(optionsFor(f, { purge: true, yes: true, prepareResourceCleanup }));
    expect(failure).toBeInstanceOf(UninstallRelocatedStorageError);
    expect(f.calls.some((args) => args.includes("rm"))).toBe(false);
    expect(f.deletes).toEqual([]);
    expect(f.teardownCalls).toEqual([]);
    expect(f.removeCalls).toEqual([]);
    expect(existsSync(join(f.relocatedTarget, "storage.lock"))).toBe(true);
  }));

test("a storage swap after the running-apps cleanup fails closed before provider teardown", () =>
  withManagedRoots("clean", async (f) => {
    const prepareResourceCleanup: NonNullable<UninstallOptions["prepareResourceCleanup"]> = async () => ({
      apps: [],
      detail: "running apps cleaned",
      forgotten: () => [],
      cleanup: async () => {
        rmSync(f.storageDir, { recursive: true, force: true });
        symlinkSync(f.relocatedTarget, f.storageDir);
        return "cleaned";
      },
    });
    const result = await runUninstall(optionsFor(f, { purge: true, yes: true, prepareResourceCleanup }));
    expect(result.failed).toBe(true);
    const step = result.steps.find((candidate) => candidate.id === "runtime-service");
    expect(step).toMatchObject({ outcome: "failed" });
    expect(step?.error).toContain("symbolic link");
    expect(f.deletes).toEqual([]);
    expect(f.teardownCalls).toEqual([]);
    expect(existsSync(join(f.relocatedTarget, "storage.lock"))).toBe(true);
  }));
