import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtemp, realpath as realpathNative, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, type LandofileShape, PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  TestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
  planWithCapabilities,
} from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { validateResolvedAppTarget } from "../../src/operations/applied-state-target.ts";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const slowBindCapabilities = {
  ...TestRuntimeProvider.capabilities,
  bindMountPerformance: "slow" as const,
  fileSyncTargets: "prepared-volume" as const,
};

test("uses the canonical Windows root when planning a teardown target", async () => {
  // Given: discovery retained a Windows short path, while realpath returns its long form.
  const discoveredRoot = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\embedded-app";
  const canonicalRoot = AbsolutePath.make("C:\\Users\\runneradmin\\AppData\\Local\\Temp\\embedded-app");
  const originalRealpath = fs.realpath;
  const realpath = spyOn(fs, "realpath").mockImplementation((async (
    input: Parameters<typeof fs.realpath>[0],
  ) => {
    const value = String(input);
    if (
      value.includes("RUNNER~1") ||
      value === discoveredRoot ||
      value === canonicalRoot ||
      value.endsWith(canonicalRoot)
    )
      return canonicalRoot;
    return originalRealpath(input);
  }) as typeof fs.realpath);
  const landofile = literalTestLandofile(
    { name: "embedded-app", provider: ProviderId.make("test") },
    discoveredRoot,
  );
  const authored = structuredClone(landofile);
  try {
    // When: the real planner produces the root-bound plan consumed by teardown.
    const plan = await Effect.runPromise(
      planWithCapabilities(landofile, TestRuntimeProvider.capabilities).pipe(
        Effect.provide(
          AppPlannerLayer.layer.pipe(
            Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, pathsServiceLayer())),
          ),
        ),
      ),
    );

    // Then: both ownership fields use the canonical root and pass the unchanged safety checks.
    expect(plan.root).toBe(canonicalRoot);
    expect(plan.identity?.appRoot).toBe(canonicalRoot);
    expect(landofile).toEqual(authored);
    expect(landofile.context.appRoot).toBe(AbsolutePath.make(discoveredRoot));
    const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };
    await Effect.runPromise(
      validateResolvedAppTarget(target).pipe(
        Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
      ),
    );
  } finally {
    realpath.mockRestore();
  }
});

test("plans file-sync sessions and bind mounts on the canonical Windows root", async () => {
  const canonicalRoot = AbsolutePath.make(
    await realpathNative(await mkdtemp(join(tmpdir(), "lando-canonical-root-"))),
  );
  const discoveredRoot = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\embedded-app";
  const originalRealpath = fs.realpath;
  const realpath = spyOn(fs, "realpath").mockImplementation((async (
    input: Parameters<typeof fs.realpath>[0],
  ) => {
    const value = String(input);
    if (
      value.includes("RUNNER~1") ||
      value === discoveredRoot ||
      value === canonicalRoot ||
      value.endsWith(canonicalRoot)
    )
      return canonicalRoot;
    return originalRealpath(input);
  }) as typeof fs.realpath);
  const landofile = literalTestLandofile(
    {
      name: "embedded-app",
      provider: ProviderId.make("test"),
      services: {
        [ServiceName.make("web")]: { image: "nginx:1.27", home: false },
      },
    } satisfies LandofileShape,
    discoveredRoot,
  );
  try {
    const plan = await Effect.runPromise(
      planWithCapabilities(landofile, slowBindCapabilities).pipe(
        Effect.provide(
          AppPlannerLayer.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                PluginRegistryLayer.layer,
                FileSyncResolver.layerWithEngine(
                  { ...TestFileSyncEngine, id: "mutagen" },
                  { platform: ["linux", "darwin", "win32"] },
                ),
                pathsServiceLayer(),
              ),
            ),
          ),
        ),
        Effect.provideService(HostProviderOverride, ProviderId.make(TestRuntimeProvider.id)),
      ),
    );

    expect(plan.root).toBe(canonicalRoot);
    expect(plan.identity?.appRoot).toBe(canonicalRoot);
    expect(plan.fileSync.length).toBeGreaterThan(0);
    for (const entry of plan.fileSync) {
      expect(entry.session.app.root).toBe(plan.root);
      expect(entry.session.source).toBe(plan.root);
    }
    const web = plan.services[ServiceName.make("web")];
    expect(serviceAppMount(web ?? { mounts: [] })?.source).toBe(plan.root);
    expect(serviceAppMount(web ?? { mounts: [] })?.target).toBe(PortablePath.make("/app"));
    expect(web?.mounts.filter((mount) => mount.type === "bind" && mount.source === plan.root)).toHaveLength(
      1,
    );
  } finally {
    realpath.mockRestore();
    await rm(canonicalRoot, { recursive: true, force: true });
  }
});

import { serviceAppMount } from "@lando/sdk/schema";
