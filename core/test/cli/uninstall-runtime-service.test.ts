import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uninstall as uninstallEffect } from "@lando/engine/operations/uninstall";
import { HostMaintenanceRegistry } from "@lando/engine/runtime/host-maintenance";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";

const uninstall = (options: Parameters<typeof uninstallEffect>[0]) =>
  uninstallEffect(options).pipe(Effect.provide(PrivateFileAccessService.layer));

const makeRoots = () => {
  const root = mkdtempSync(join(tmpdir(), "lando-uninstall-runtime-service-test-"));
  const userDataRoot = join(root, "data");
  const userCacheRoot = join(root, "cache");
  return { root, userDataRoot, userCacheRoot };
};

// Every host-reaching uninstall path has to land inside the temp root.
const sandboxUninstallIo = (root: string) => ({
  shellProfilePath: join(root, ".profile"),
  listDiscoveredApps: async () => [],
});

describe("runtime-service uninstall execution", () => {
  test("runs teardown from the host maintenance registry", async () => {
    // Given: an owned runtime directory and a host maintainer fake.
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    const teardownInputs: Parameters<NonNullable<HostMaintenanceContribution["teardown"]>>[0][] = [];
    const maintainer: HostMaintenanceContribution = {
      id: "fake-runtime",
      teardown: (input) => {
        teardownInputs.push(input);
        return Effect.succeed({ state: "stopped", pid: 9876 });
      },
    };
    try {
      mkdirSync(join(userDataRoot, "runtime"), { recursive: true });

      // When: uninstall executes with the registry supplied.
      const result = await Effect.runPromise(
        uninstall({
          yes: true,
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

      // Then: canonical paths reach the maintainer and teardown completes.
      expect(teardownInputs).toHaveLength(1);
      expect(teardownInputs[0]?.paths.providerPidPath).toBe(
        join(userDataRoot, "runtime", "run", "podman.pid"),
      );
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "completed",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips host maintenance when the registry is absent", async () => {
    // Given: an owned runtime directory without a host maintenance registry.
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      mkdirSync(join(userDataRoot, "runtime"), { recursive: true });

      // When: uninstall executes its default runtime teardown seam.
      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
        }),
      );

      // Then: absence is a safe skipped teardown and uninstall continues.
      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "completed",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("removes runtime artifacts when no owned runtime service is running", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      mkdirSync(runtimeDir, { recursive: true });
      const removed: string[] = [];

      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
          teardownRuntimeService: async () => ({ stopped: [], notStopped: [] }),
          remove: async (path: string) => {
            removed.push(path);
            rmSync(path, { recursive: true, force: true });
          },
        }),
      );

      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "completed",
      });
      expect(removed).toContain(runtimeDir);
      expect(existsSync(runtimeDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("must terminate a detected runtime service before removing runtime artifacts", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      mkdirSync(runtimeDir, { recursive: true });
      const removed: string[] = [];

      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
          teardownRuntimeService: async () => ({
            stopped: [],
            notStopped: [{ plugin: "@lando/provider-lando", executable: "/opt/podman", pid: 1234 }],
          }),
          remove: async (path: string) => {
            removed.push(path);
            rmSync(path, { recursive: true, force: true });
          },
        }),
      );

      expect(result.failed).toBe(true);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "failed",
        error:
          "/opt/podman (process 1234) is still running. End it, then run `lando uninstall --purge` again.",
      });
      expect(removed).not.toContain(runtimeDir);
      expect(existsSync(runtimeDir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails closed when the runtime directory still exists after removal", async () => {
    const { root, userDataRoot, userCacheRoot } = makeRoots();
    try {
      const runtimeDir = join(userDataRoot, "runtime");
      mkdirSync(runtimeDir, { recursive: true });

      const result = await Effect.runPromise(
        uninstall({
          yes: true,
          purge: true,
          userDataRoot,
          userCacheRoot,
          ...sandboxUninstallIo(root),
          teardownRuntimeService: async () => ({ stopped: [], notStopped: [] }),
          remove: async () => {
            // Leave the runtime directory in place.
          },
        }),
      );

      expect(existsSync(runtimeDir)).toBe(true);
      expect(result.failed).toBe(true);
      expect(result.steps.find((step) => step.id === "runtime-service")).toMatchObject({
        outcome: "failed",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
