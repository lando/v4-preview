import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import { makeLandoPaths } from "@lando/paths";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { makePrepareUninstallCleanup } from "../../src/install/uninstall-discovery.ts";
import { uninstall } from "../../src/operations/uninstall.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

for (const scenario of [
  "volume",
  "container",
  "network",
  "unknown-usage",
  "missing-Containers",
  "missing-Local Volumes",
  "duplicate-Containers",
  "duplicate-Local Volumes",
  "unreachable",
  "clean",
] as const) {
  test(`managed ${scenario} cleanup gates subsequent machine, storage and state destruction`, async () => {
    // Given an owned installation with the reported managed resource usage.
    const roots = makeUninstallRoots("lando-uninstall-proof-");
    mkdirSync(join(roots.userDataRoot, "runtime", "bin"), { recursive: true });
    writeFileSync(join(roots.userDataRoot, "runtime", "bin", "podman"), "fixture");
    mkdirSync(join(roots.userDataRoot, "runtime", "storage"), { recursive: true });
    writeFileSync(join(roots.userDataRoot, "runtime", "storage", "storage.lock"), "");
    const mutations: string[] = [];
    const remaining = new Set([roots.userDataRoot, roots.userCacheRoot]);
    const calls: string[][] = [];
    const exec = async (file: string, args: readonly string[]) => {
      if (!file.startsWith(roots.userDataRoot)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      calls.push([...args]);
      if (args.includes("--version")) return { stdout: "podman" };
      if (scenario === "unreachable") throw new Error("runtime not answering");
      if (args.includes("df"))
        return {
          stdout:
            scenario === "unknown-usage"
              ? "{}"
              : JSON.stringify(
                  [
                    { Type: "Containers", Total: scenario === "container" ? 1 : 0 },
                    { Type: "Local Volumes", Total: scenario === "volume" ? 1 : 0 },
                  ]
                    .filter((row) => scenario !== `missing-${row.Type}`)
                    .flatMap((row) => (scenario === `duplicate-${row.Type}` ? [row, row] : [row])),
                ),
        };
      if (args.includes("network") && !args.includes("--filter"))
        return { stdout: scenario === "network" ? "unverified-network-id" : "" };
      return { stdout: "" };
    };
    try {
      // When explicit purge runs through resource cleanup.
      const result = await Effect.runPromise(
        uninstall({
          ...sandboxUninstallOptions(roots),
          purge: true,
          yes: true,
          prepareResourceCleanup: makePrepareUninstallCleanup([], exec, "linux", {
            prepareRuntimeDir: () => Effect.succeed(join(roots.root, "xdg")),
          }),
          exists: (path) => remaining.has(path),
          readManagedProviderMachine: () => ({ ownership: "owned", name: "lando" }),
          teardownProviderMachines: async () => {
            mutations.push("machine");
            return { removed: true };
          },
          remove: async (path) => {
            mutations.push(path);
            remaining.delete(path);
          },
          terminateRuntimeBinProcesses: async () => {},
          teardownRuntimeService: async () => ({ terminated: true }),
        }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      // Then only verified zero counts allow owned machine and root cleanup.
      if (scenario === "clean" || scenario === "network") {
        expect(result.failed).toBe(false);
        expect(result.steps.find((step) => step.id === "running-apps")?.outcome).toBe("completed");
        expect(mutations).toContain("machine");
        expect(mutations).toContain(roots.userDataRoot);
        expect(mutations).toContain(roots.userCacheRoot);
      } else {
        expect(result.failed).toBe(true);
        expect(result.steps).toHaveLength(1);
        expect(result.steps[0]).toMatchObject({ id: "running-apps", outcome: "failed" });
        expect(mutations).toEqual([]);
      }
      expect(
        calls.some((args) => args.includes("volume") && args.includes("ls") && !args.includes("--filter")),
      ).toBe(false);
      expect(calls.some((args) => args.includes("prune"))).toBe(false);
      expect(calls.some((args) => args.includes("network") && args.includes("rm"))).toBe(false);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  });
}

test("cleanup of a data root with no runtime tree does not create a private runtime dir", async () => {
  const roots = makeUninstallRoots("lando-uninstall-no-runtime-");
  const privateDir = await Effect.runPromise(
    resolveManagedRuntimeDir(makeLandoPaths({ userDataRoot: roots.userDataRoot }).runtimeDir),
  );
  const calls: string[][] = [];
  const exec = async (file: string, args: readonly string[]) => {
    if (!file.startsWith(roots.userDataRoot)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    calls.push([...args]);
    return { stdout: args.includes("--version") ? "podman" : "" };
  };
  try {
    await (
      await makePrepareUninstallCleanup([], exec, "linux")(roots.userDataRoot, roots.userCacheRoot)
    ).cleanup();
    if (typeof privateDir === "string") expect(existsSync(privateDir)).toBe(false);
    expect(calls).toEqual([]);
  } finally {
    if (typeof privateDir === "string" && existsSync(privateDir)) rmdirSync(privateDir);
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test.each(["helpers-only", "empty-storage"] as const)(
  "end-to-end purge removes a partial Linux runtime (%s) without podman even when private runtime dir cannot be prepared",
  async (scenario) => {
    const roots = makeUninstallRoots(`lando-uninstall-partial-${scenario}-`);
    const runtimeDir = makeLandoPaths({ userDataRoot: roots.userDataRoot }).runtimeDir;
    mkdirSync(join(runtimeDir, "bin"), { recursive: true });
    mkdirSync(join(runtimeDir, "config"), { recursive: true });
    mkdirSync(join(runtimeDir, "run"), { recursive: true });
    writeFileSync(join(runtimeDir, "bin", "nft"), "helper");
    writeFileSync(join(runtimeDir, "config", "containers.conf"), "[engine]\n");
    writeFileSync(join(runtimeDir, "run", "service.log"), "setup failed\n");
    if (scenario === "empty-storage") mkdirSync(join(runtimeDir, "storage"), { recursive: true });
    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    try {
      const result = await Effect.runPromise(
        uninstall({
          ...sandboxUninstallOptions(roots),
          purge: true,
          yes: true,
          prepareResourceCleanup: makePrepareUninstallCleanup(
            [],
            async (_file, args) => {
              execCalls.push([...args]);
              throw new Error("partial runtime tree must not be spawned");
            },
            "linux",
            {
              prepareRuntimeDir: (dir) => {
                prepareCalls.push(dir);
                return Effect.fail(new Error("XDG_RUNTIME_DIR unavailable"));
              },
            },
          ),
          terminateRuntimeBinProcesses: async () => {},
          teardownRuntimeService: async () => ({ terminated: false }),
        }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(result.failed).toBe(false);
      expect(execCalls).toEqual([]);
      expect(prepareCalls).toEqual([]);
      expect(existsSync(runtimeDir)).toBe(false);
    } finally {
      rmSync(roots.root, { recursive: true, force: true });
    }
  },
);
