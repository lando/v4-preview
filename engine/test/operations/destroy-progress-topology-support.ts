import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";

import type { ProviderUnavailableError } from "@lando/sdk/errors";
import { type LandoEvent, LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type FileSyncSessionSpec,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  DataMover,
  EventService,
  type FileSyncEngine,
  LandofileService,
  PathsService,
  RouterService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { TestRouterService, TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { destroyTreeId } from "../../src/operations/destroy-progress.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { layerTransactionGuard } from "../services/landofile-layer.ts";
import { emptySnapshotsLayer } from "./data-mover-support.ts";

export { destroyTreeId };

const providerId = ProviderId.make("lando");

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "destroy-progress-topology.test",
  runtime: 4 as const,
};

export const web: ServicePlan = {
  name: ServiceName.make("web"),
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "server.js"],
  environment: {},
  mounts: [],
  endpoints: [
    { kind: "published", port: 3000, protocol: "http", name: "http", publication: { hostPort: 3000 } },
  ],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const testAppRoot = mkdtempSync(join(tmpdir(), "lando-test-destroy-"));
process.once("exit", () => rmSync(testAppRoot, { recursive: true, force: true }));

export const plan: AppPlan = {
  id: AppId.make("test-destroy"),
  name: "test-destroy",
  slug: "test-destroy",
  root: AbsolutePath.make(testAppRoot),
  provider: providerId,
  services: { [web.name]: web },
  routes: [],
  stores: [{ name: "database", scope: "service", kind: "data" }],
  fileSync: [],
  metadata,
  extensions: {},
};

export const byTag = <T extends LandoEvent["_tag"]>(events: ReadonlyArray<LandoEvent>, tag: T) =>
  events.filter((event): event is Extract<LandoEvent, { readonly _tag: T }> => event._tag === tag);

export const makeHarness = (
  options: {
    readonly destroyEffect?: Effect.Effect<void, ProviderUnavailableError>;
    readonly dataMover?: typeof DataMover.Service;
    readonly quiesceEffect?: Effect.Effect<void, ProviderUnavailableError>;
    readonly proxyAvailable?: boolean;
    readonly router?: typeof RouterService.Service;
    readonly fileSync?: typeof FileSyncEngine.Service;
    readonly stateStore?: StateStoreShape;
    readonly volumeProvider?: Pick<RuntimeProviderShape, "listVolumes" | "locateVolume">;
    readonly appliedFileSyncState?: "missing" | "ordinary" | "accelerated" | "unknown";
    readonly appliedFileSyncSessions?: ReadonlyArray<FileSyncSessionSpec>;
    readonly appliedFileSyncEngineId?: string;
    readonly list?: RuntimeProviderShape["list"];
  } = {},
) => {
  const events: LandoEvent[] = [];
  const userDataRoot = mkdtempSync(join(tmpdir(), "lando-destroy-harness-"));
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: "lando",
    bringDown: () =>
      (options.destroyEffect ?? Effect.void).pipe(
        Effect.as({ kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } }),
      ),
    list:
      options.list ??
      (() =>
        Effect.succeed(
          Object.values(plan.services).map((service) => ({
            app: plan.id,
            appRoot: plan.root,
            service: service.name,
            providerId,
            status: "running" as const,
            containerId: `cid-${String(service.name)}`,
            publications: { status: "unknown" as const },
          })),
        )),
    listVolumes: options.volumeProvider?.listVolumes ?? (() => Effect.succeed([])),
    locateVolume: options.volumeProvider?.locateVolume ?? TestRuntimeProvider.locateVolume,
    ...(options.appliedFileSyncState === undefined
      ? {}
      : {
          inspectAppliedFileSync: () =>
            Effect.succeed(
              options.appliedFileSyncState === "accelerated"
                ? {
                    status: "accelerated" as const,
                    engineId: options.appliedFileSyncEngineId ?? "mutagen",
                    sessions: options.appliedFileSyncSessions ?? [],
                  }
                : { status: options.appliedFileSyncState ?? "unknown" },
            ),
        }),
    ...(options.quiesceEffect === undefined
      ? {}
      : { quiesceForFileSync: () => (options.quiesceEffect ?? Effect.void).pipe(Effect.as({})) }),
    execStream: () => Stream.empty,
    logs: () => Stream.empty,
  };
  const layer = Layer.mergeAll(
    layerTransactionGuard,
    options.dataMover === undefined ? emptySnapshotsLayer : Layer.succeed(DataMover, options.dataMover),
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    // The app root holds no Landofile, so teardown skips Landofile events before it would plan.
    Layer.succeed(LandofileService, LandofileService.of({ discover: Effect.die("not used") })),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.die("not used") })),
    Layer.succeed(StateStore, options.stateStore ?? makeTestStateStore().service),
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        env: {},
        platform: "linux",
        userDataRoot,
        userCacheRoot: join(testAppRoot, "cache"),
        userConfRoot: join(testAppRoot, "conf"),
        systemPluginRoot: join(testAppRoot, "sys"),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) =>
          Schema.is(LandoEventSchema)(event)
            ? Effect.sync(() => {
                events.push(event);
              })
            : Effect.die(new TypeError(`Unexpected event in destroy progress topology test: ${event._tag}`)),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
    ...(options.proxyAvailable === false
      ? []
      : [Layer.succeed(RouterService, options.router ?? TestRouterService)]),
    ...(options.fileSync === undefined ? [] : [fileSyncEngineLayer(options.fileSync)]),
  );
  return { layer, events, userDataRoot };
};

export const runDestroyTarget = (
  harness: ReturnType<typeof makeHarness>,
  options: Parameters<typeof destroyAppForTarget>[0] = {},
) =>
  Effect.runPromise(
    destroyAppForTarget(options, {
      plan,
      root: plan.root,
      app: { kind: "user", id: plan.id, root: plan.root },
    }).pipe(Effect.provide(harness.layer)),
  );

import { fileSyncEngineLayer } from "../file-sync-engine.ts";
