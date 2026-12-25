import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { AppliedOrphanGroup, ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  AppPlanner,
  EventService,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Stream } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { stopApp } from "../../src/operations/stop.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { sshAgentSessionPaths } from "../../src/subsystems/ssh-agent/session.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { emptySnapshotsLayer } from "./data-mover-support.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("orphan-relay");

const withTempRoot = async <A>(use: (root: string) => Promise<A>): Promise<A> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-orphan-relay-")));
  await Bun.write(join(root, ".lando.yml"), "name: orphan-relay\n");
  try {
    return await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const orphanGroup = (root: string): AppliedOrphanGroup => ({
  providerId,
  appId,
  services: [
    {
      app: appId,
      appRoot: AbsolutePath.make(root),
      service: ServiceName.make("web"),
      providerId,
      status: "running",
      publications: { status: "unknown" },
      containerId: "container-web",
    },
  ],
  volumes: [],
});

const layerFor = (root: string) => {
  const paths = makeLandoPaths({
    userDataRoot: join(root, "data"),
    userCacheRoot: join(root, "cache"),
    userConfRoot: join(root, "conf"),
    systemPluginRoot: join(root, "sys"),
    platform: "linux",
    env: {},
  });
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    bringDownObserved: (observed: ServiceRuntimeInfo) =>
      Effect.succeed({ service: observed.service, action: "removed" as const }),
    removeVolume: () => Effect.succeed({ outcome: "removed" as const }),
  };
  return {
    paths,
    layer: Layer.mergeAll(
      emptySnapshotsLayer,
      BunFileSystem.layer,
      PrivateFileAccessService.layer,
      Layer.succeed(StateStore, makeTestStateStore().service),
      Layer.succeed(PathsService, paths),
      Layer.succeed(
        LandofileService,
        LandofileService.of({
          discover: Effect.die("desired config must not load during orphan teardown"),
        }),
      ),
      Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.die("desired planning must not run") })),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([providerId]),
          select: () => Effect.succeed(provider),
          resolveTeardownEvidence: () =>
            Effect.succeed({ kind: "orphans" as const, groups: [orphanGroup(root)] }),
        }),
      ),
      Layer.succeed(
        EventService,
        EventService.of({
          publish: () => Effect.void,
          subscribe: () => Stream.die("not used"),
          subscribeQueue: Effect.die("not used"),
          waitFor: () => Effect.die("not used"),
          subscribeWithHistory: () => Effect.never,
          waitForAny: () => Effect.die("not used"),
          query: () => Effect.succeed([]),
        }),
      ),
    ),
  };
};

const markerPaths = (root: string) => {
  const { paths } = layerFor(root);
  const app = { id: appId, root: AbsolutePath.make(root) };
  const roots = { ...paths.roots, platform: paths.platform };
  return {
    ssh: join(sshAgentSessionPaths(app, roots, "ssh").stateDir, "marker"),
    gpg: join(sshAgentSessionPaths(app, roots, "gpg").stateDir, "marker"),
    hostProxy: join(paths.hostProxyRunDir(app.id, app.root), "credentials"),
  };
};

const writeMarkers = async (root: string): Promise<void> => {
  const markers = markerPaths(root);
  await mkdir(join(markers.ssh, ".."), { recursive: true });
  await mkdir(join(markers.gpg, ".."), { recursive: true });
  await writeFile(markers.ssh, "ssh-relay");
  await writeFile(markers.gpg, "gpg-relay");
  await mkdir(join(markers.hostProxy, ".."), { recursive: true, mode: 0o700 });
  await writeFile(markers.hostProxy, "stale", { mode: 0o600 });
};

test("orphan stop removes agent relay and host-proxy worker state", async () => {
  await withTempRoot(async (root) => {
    // Given
    const harness = layerFor(root);
    await writeMarkers(root);
    const markers = markerPaths(root);

    // When
    await Effect.runPromise(withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)));

    // Then
    expect(await Bun.file(markers.ssh).exists()).toBe(false);
    expect(await Bun.file(markers.gpg).exists()).toBe(false);
    await expect(stat(join(markers.hostProxy, ".."))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("orphan destroy removes agent relay and host-proxy worker state", async () => {
  await withTempRoot(async (root) => {
    // Given
    const harness = layerFor(root);
    await writeMarkers(root);
    const markers = markerPaths(root);

    // When
    await Effect.runPromise(withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)));

    // Then
    expect(await Bun.file(markers.ssh).exists()).toBe(false);
    expect(await Bun.file(markers.gpg).exists()).toBe(false);
    await expect(stat(join(markers.hostProxy, ".."))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("a scoped orphan destroy keeps the host proxy that serves the app on another provider", async () => {
  await withTempRoot(async (root) => {
    // Given
    const harness = layerFor(root);
    await writeMarkers(root);
    const markers = markerPaths(root);
    const record = join(markers.hostProxy, "..", "worker.json");
    await writeFile(
      record,
      JSON.stringify({
        appId,
        appRoot: root,
        providerId: "docker",
        protocolVersion: 4,
        transport: "unix-socket",
        socketPath: "unused-test-socket",
        pid: 2_147_483_647,
        controlToken: "test-control",
        shimPath: "unused-test-shim",
        startedAt: "2026-01-01T00:00:00Z",
        sessionId: "test-session",
        token: "test-token",
        configDigest: "test-digest",
      }),
      { mode: 0o600 },
    );

    // When
    const result = await Effect.runPromise(
      withResolvedCwd(root, destroyApp({ providerId, yes: true })).pipe(Effect.provide(harness.layer)),
    );

    // Then
    expect(result.servicesDestroyed).toEqual(["web"]);
    expect(await Bun.file(markers.ssh).exists()).toBe(false);
    expect(await Bun.file(markers.gpg).exists()).toBe(false);
    expect(await Bun.file(record).exists()).toBe(true);
  });
});
