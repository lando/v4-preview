import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, AppId, type AppPlan, ProviderId } from "@lando/sdk/schema";
import { AppPlanner, FileSystem, GlobalAppService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer } from "effect";

import { loadGlobalPlan } from "../../src/operations/global-plan.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { globalPolicyFixture } from "./global-policy-fixture.ts";

describe("loadGlobalPlan host provider", () => {
  test("plans the global app on the selected host provider", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "lando-796-plan-data-"));
    try {
      const globalRoot = join(dataRoot, "global");
      await mkdir(globalRoot, { recursive: true });
      const distPath = join(globalRoot, ".lando.dist.yml");
      await writeFile(distPath, "name: global\nruntime: 4\nservices: {}\n");

      const selected: Array<string | undefined> = [];
      const planned: Array<string | undefined> = [];
      const layer = Layer.mergeAll(
        globalPolicyFixture,
        makeTestStateStore().layer,
        Layer.succeed(
          FileSystem,
          FileSystem.of({
            exists: () => Effect.succeed(true),
            readText: () => Effect.succeed("name: global\nruntime: 4\nservices: {}\n"),
            write: () => Effect.void,
            writeAtomic: () => Effect.void,
            mkdir: () => Effect.void,
            remove: () => Effect.void,
            readDir: () => Effect.succeed([]),
            readFile: () => Effect.succeed(new Uint8Array()),
            writeFile: () => Effect.void,
            read: () => {
              throw new Error("unused");
            },
            stat: () => Effect.succeed({ size: 1, mtimeMs: 0, isFile: true, isDirectory: false }),
            lstat: () => Effect.succeed({ size: 1, mtimeMs: 0, isFile: true, isDirectory: false }),
          } as never),
        ),
        Layer.succeed(
          GlobalAppService,
          GlobalAppService.of({
            id: "global",
            providerId: Effect.succeed(ProviderId.make("docker")),
            root: Effect.succeed(AbsolutePath.make(globalRoot)),
            ensureRoot: Effect.void,
            paths: Effect.succeed({
              root: AbsolutePath.make(globalRoot),
              distLandofile: AbsolutePath.make(distPath),
              userLandofile: AbsolutePath.make(join(globalRoot, ".lando.yml")),
            }),
            ensureUserLandofile: Effect.succeed({
              path: AbsolutePath.make(join(globalRoot, ".lando.yml")),
              created: false,
            }),
            ensureRunning: () => Effect.succeed([]),
            regenerateDist: () =>
              Effect.succeed({ path: AbsolutePath.make(distPath), status: "unchanged", serviceIds: [] }),
          }),
        ),
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            list: Effect.succeed([ProviderId.make("lando"), ProviderId.make("docker")]),
            select: (plan) => {
              selected.push(typeof plan === "string" ? plan : plan?.provider);
              return Effect.succeed({
                id: "lando",
                capabilities: { sharedCrossAppNetwork: true },
              } as never);
            },
          }),
        ),
        Layer.succeed(
          AppPlanner,
          AppPlanner.of({
            plan: (landofile) =>
              Effect.sync(() => {
                planned.push(
                  landofile.document.provider === undefined ? undefined : String(landofile.document.provider),
                );
                return {
                  id: AppId.make("global"),
                  name: "global",
                  slug: "global",
                  root: AbsolutePath.make(globalRoot),
                  provider: landofile.document.provider ?? ProviderId.make("docker"),
                  valueModel: 1 as const,
                  services: {},
                  routes: [],
                  stores: [],
                  fileSync: [],
                  metadata: {
                    resolvedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
                    source: "test",
                    runtime: 4,
                  },
                  extensions: {},
                } satisfies AppPlan;
              }),
          }),
        ),
      );

      const loaded = await Effect.runPromise(
        loadGlobalPlan().pipe(
          Effect.provide(layer),
          Effect.provideService(HostProviderOverride, ProviderId.make("docker")),
        ),
      );
      expect(loaded.materialized).toBe(true);
      if (loaded.materialized) {
        expect(String(loaded.plan.provider)).toBe("docker");
        expect(String(loaded.landofile.document.provider)).toBe("docker");
      }
      expect(selected).toEqual(["docker"]);
      expect(planned).toEqual(["docker"]);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
});
