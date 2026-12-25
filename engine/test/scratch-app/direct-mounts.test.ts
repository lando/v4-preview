import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { LandofileShape, PortablePath, ServiceName } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestFileSyncEngine, TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { scratchPathsFor } from "../../src/scratch-app/identity.ts";
import {
  addScratchCwdMount,
  isolateScratchMounts,
  rebindScratchAppMounts,
} from "../../src/scratch-app/mount-isolation.ts";
import * as EventServiceLayer from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";

test.each(["full", "cwd", "baked fork", "cwd bind"] as const)(
  "a scratch app on a slow provider mounts its files directly (%s)",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-scratch-direct-"));
    try {
      // Given a project planned as a scratch where a user app would accelerate.
      const shared = join(root, "shared");
      await mkdir(shared);
      const paths = makeLandoPaths({ platform: "linux", home: root, env: {} });
      await mkdir(scratchPathsFor(paths.scratchDir, "scratch-demo-a1b2c3").root, { recursive: true });
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "scratch-demo-a1b2c3",
        primary: "web",
        services: {
          web: {
            type: "compose",
            image: "alpine:3.22",
            home: false,
            appMount: { target: "/app", excludes: ["node_modules"] },
          },
        },
      });
      const plan = await Effect.runPromise(
        planWithCapabilities(
          literalTestLandofile(landofile, root),
          {
            ...TestRuntimeProvider.capabilities,
            bindMountPerformance: "slow",
            fileSyncTargets: "prepared-volume",
          },
          { kind: "scratch" },
        ).pipe(
          Effect.provide(
            AppPlannerLayer.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  PluginRegistryLayer.layer,
                  FileSyncResolver.layerWithEngine(
                    { ...TestFileSyncEngine, id: "mutagen" },
                    { platform: ["linux", "darwin", "win32"] },
                  ),
                  BunFileSystem.layer,
                  Layer.succeed(PathsService, paths),
                ),
              ),
            ),
          ),
        ),
      );
      // When each start mode settles its mounts.
      const started = await (async () => {
        switch (mode) {
          case "full":
          case "baked fork":
            return Effect.runPromise(
              isolateScratchMounts(plan, mode === "baked fork", root).pipe(
                Effect.provide(EventServiceLayer.layer),
              ),
            );
          case "cwd":
            return rebindScratchAppMounts(plan, root, root);
          case "cwd bind":
            return addScratchCwdMount(plan, PortablePath.make("/srv/site"), shared);
          default:
            return mode satisfies never;
        }
      })();
      const mounts = started?.services[ServiceName.make("web")]?.mounts ?? [];
      const at = (target: string) => mounts.find((mount) => mount.target === target);
      // Then nothing waits for a sync session, and /app holds that mode's files with its overlay.
      expect(started?.fileSync).toEqual([]);
      expect(mounts.filter((mount) => mount.type === "bind" && mount.realization === "accelerated")).toEqual(
        [],
      );
      if (mode === "baked fork") {
        expect(at("/app")).toBeUndefined();
        expect(at("/app/node_modules")).toBeUndefined();
      } else {
        expect(at("/app")).toMatchObject({ type: "bind", source: root });
        expect(at("/app/node_modules")).toMatchObject({ type: "volume", origin: "derived" });
      }
      if (mode === "cwd bind") expect(at("/srv/site")).toMatchObject({ type: "bind", source: shared });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
