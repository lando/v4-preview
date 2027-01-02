import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { makeRuntimeProvider, persistAppliedPlan } from "../src/index.ts";
import { buildPodmanServiceArgs } from "../src/podman-service-args.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { podmanMarkerResponse } from "./provider-fixture.ts";
import { installLinuxRuntimeFixture } from "./support/installed-runtime-fixture.ts";

const app = AppId.make("offline-rescue");
const service = ServiceName.make("web");
const plan: AppPlan = makeAppPlanFixture({
  id: app,
  name: "Offline rescue",
  slug: "offline-rescue",
  root: AbsolutePath.make("/tmp/offline-rescue"),
  provider: ProviderId.make("lando"),
  services: {
    [service]: makeServicePlanFixture({
      name: service,
      type: "node",
      provider: ProviderId.make("lando"),
      artifact: { kind: "ref", ref: "alpine:3" },
      init: true,
    }),
  },
});

test.each(["pre-helper", "unmarked", "damaged"] as const)(
  "reachable %s runtime serves observation, stop and removal without repair",
  async (damage) => {
    const root = await mkdtemp(join(tmpdir(), "lando-offline-rescue-"));
    const bin = join(root, "bin");
    await installLinuxRuntimeFixture(bin, damage === "pre-helper" ? "0.1.7" : "0.1.8");
    if (damage === "unmarked") await rm(join(bin, ".runtime-installed-version"));
    if (damage === "damaged") await writeFile(join(bin, "catatonit"), "corrupt");
    const initialFiles = (await readdir(bin)).toSorted();
    const requests: string[] = [];
    let running = true;
    const socket = join(root, "api.sock");
    const server = Bun.serve({
      unix: socket,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "GET" && path.endsWith("/volumes/lando-storage-identity-v1")) {
          const { body, status } = podmanMarkerResponse();
          return new Response(body, { status });
        }
        requests.push(`${request.method} ${path}`);
        if (path.endsWith("/info")) return Response.json({ version: { Version: "6.0.2" } });
        if (path.endsWith("/logs")) return new Response("rescue log\n");
        if (path.endsWith("/containers/json"))
          return Response.json([
            {
              Id: "exact-owned-id",
              State: running ? "running" : "exited",
              Labels: { "dev.lando.app": app, "dev.lando.app-root": plan.root, "dev.lando.service": service },
            },
          ]);
        if (path.endsWith("/json"))
          return Response.json({
            Id: "exact-owned-id",
            Name: "lando-offline-rescue--web",
            Config: {
              Labels: { "dev.lando.app": app, "dev.lando.app-root": plan.root, "dev.lando.service": service },
            },
            State: { Status: running ? "running" : "exited", Running: running, ExitCode: 0 },
          });
        if (path.endsWith("/stop")) {
          running = false;
          return new Response(null, { status: 204 });
        }
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        if (path.includes("/networks/")) return new Response("{}", { status: 404 });
        return new Response("[]");
      },
    });
    try {
      const state = makePluginStateStore(
        makeTestStateStore().service,
        AbsolutePath.make(join(root, "state")),
        ownerOnlyFileAccess,
      );
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          platform: "linux",
          arch: "x64",
          runtimeBinDir: bin,
          runtimeConfigDir: join(root, "config"),
          runtimeRunDir: join(root, "run"),
          runtimeStorageDir: join(root, "storage"),
          providerSocketPath: socket,
          providerPidPath: join(root, "run", "podman.pid"),
          appliedPlanState: state,
          appliedPlanStateDir: join(root, "state"),
          sanitizeAppliedPlan: stripHostProxyRunLando,
          artifactDownload: () => Effect.die("rescue must not download"),
          podmanService: {
            launch: () => Effect.die("rescue must not launch"),
            isAlive: () => Effect.succeed(true),
            terminate: () => Effect.die("rescue must not terminate daemon"),
          },
        }),
      );
      const engineIdentity = await Effect.runPromise(
        provider.readEngineIdentity ?? Effect.succeed(undefined),
      );
      if (engineIdentity === undefined) throw new Error("Missing marker from reachable runtime");
      await Effect.runPromise(persistAppliedPlan(state, appliedPlanRecord({ ...plan, engineIdentity })));
      requests.length = 0;
      // When real provider operations use the reachable API.
      expect(await Effect.runPromise(provider.inspect({ app, service, plan }))).toMatchObject({
        status: "running",
      });
      expect(
        await Effect.runPromise(Stream.runCollect(provider.logs({ app, service, plan }, { follow: false }))),
      ).toBeDefined();
      expect(await Effect.runPromise(provider.list({ app, includeUnplanned: true }))).toHaveLength(1);
      expect(
        await Effect.runPromise(provider.bringDown({ app, plan }, { containers: "stop" })),
      ).toMatchObject({
        kind: "stopped",
        containers: [{ service, containerId: "exact-owned-id", action: "stopped" }],
      });
      expect(
        await Effect.runPromise(provider.bringDown({ app, plan }, { containers: "remove", volumes: false })),
      ).toMatchObject({
        kind: "removed",
        containers: [{ service, containerId: "exact-owned-id", action: "removed" }],
        volumesRemoved: { data: 0, cache: 0 },
        shutdownObservations: [
          { appId: app, service, containerId: "exact-owned-id", status: "exited", exitCode: 0 },
        ],
      });
      // Then only requested API work happened; no new files or preparation probes.
      expect(requests.some((request) => request.includes("_ping") || request.endsWith("/info"))).toBe(false);
      expect(requests.some((request) => request.startsWith("DELETE "))).toBe(true);
      expect((await readdir(bin)).toSorted()).toEqual(initialFiles);
      expect((await readdir(root)).toSorted()).toEqual(["api.sock", "bin"]);
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each(["inspect", "list", "getStatus"] as const)(
  "cold managed %s returns a tagged failure without launching or downloading",
  async (operation) => {
    // Given an unavailable endpoint with enough managed paths to permit preparation.
    const root = await mkdtemp(join(tmpdir(), "lando-cold-rescue-"));
    try {
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          platform: "linux",
          runtimeBinDir: join(root, "bin"),
          runtimeConfigDir: join(root, "config"),
          runtimeRunDir: join(root, "run"),
          runtimeStorageDir: join(root, "storage"),
          providerSocketPath: join(root, "missing.sock"),
          providerPidPath: join(root, "podman.pid"),
          sanitizeAppliedPlan: stripHostProxyRunLando,
          artifactDownload: () => Effect.die("cold read must not download"),
          podmanService: {
            launch: () => Effect.die("cold read must not launch"),
            isAlive: () => Effect.succeed(false),
            terminate: () => Effect.void,
          },
        }),
      );
      // When inspecting through the provider surface.
      const request = (() => {
        switch (operation) {
          case "inspect":
            return provider.inspect({ app, service, plan }).pipe(Effect.asVoid);
          case "list":
            return provider.list({}).pipe(Effect.asVoid);
          case "getStatus":
            return provider.getStatus.pipe(Effect.asVoid);
        }
      })();
      const failure = await Effect.runPromise(request.pipe(Effect.flip));
      // Then the transport failure stays tagged and no installation was attempted.
      expect(failure._tag).toBe("ProviderUnavailableError");
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each([false, undefined])("starting init:%s does not prepare a sibling's native init", async (init) => {
  const root = await mkdtemp(join(tmpdir(), "lando-start-without-init-"));
  const runtimeBinDir = join(root, "bin");
  const runRoot = join(root, "run");
  const pidPath = join(runRoot, "podman.pid");
  const spec = buildPodmanServiceArgs({
    privateRuntimeDir: await Effect.runPromise(resolveManagedRuntimeDir(root)),
    podmanBin: join(runtimeBinDir, "podman"),
    storageDir: join(root, "storage"),
    configDir: join(root, "config"),
    runRoot,
    socketPath: join(runRoot, "podman.sock"),
  });
  await installLinuxRuntimeFixture(runtimeBinDir, "0.1.7");
  await mkdir(runRoot);
  await writeFile(pidPath, "4321");
  await writeFile(`${pidPath}.launch.json`, JSON.stringify({ pid: 4321, env: spec.env }));
  const current = plan.services[service];
  if (current === undefined) throw new Error("fixture service missing");
  const { init: _init, ...withoutInit } = current;
  const sibling = ServiceName.make("native-init-sibling");
  const selectedPlan: AppPlan = makeAppPlanFixture({
    ...plan,
    services: {
      [service]: makeServicePlanFixture({ ...withoutInit, ...(init === undefined ? {} : { init }) }),
      [sibling]: makeServicePlanFixture({ ...current, name: sibling, init: true }),
    },
    primaryService: plan.primaryService,
  });
  try {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        runtimeBinDir,
        runtimeConfigDir: join(root, "config"),
        runtimeStorageDir: join(root, "storage"),
        runtimeRunDir: runRoot,
        providerPidPath: pidPath,
        providerSocketPath: join(runRoot, "podman.sock"),
        sanitizeAppliedPlan: stripHostProxyRunLando,
        artifactDownload: () => Effect.die("init:false and unspecified must not download native init"),
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.void,
          request: (request) =>
            Effect.succeed(
              request.method === "GET" && request.path === "/volumes/lando-storage-identity-v1"
                ? podmanMarkerResponse()
                : request.method === "GET"
                  ? {
                      status: 200,
                      body: JSON.stringify({
                        Id: "selected-id",
                        Config: {
                          Labels: {
                            "dev.lando.app": app,
                            "dev.lando.app-root": plan.root,
                            "dev.lando.service": service,
                          },
                        },
                      }),
                    }
                  : { status: 204, body: "" },
            ),
        },
        podmanService: {
          launch: () => Effect.die("must reuse owned daemon"),
          isAlive: () => Effect.succeed(true),
          isServiceProcess: () => Effect.succeed(true),
          terminate: () => Effect.die("must not restart current daemon"),
        },
      }),
    );
    await Effect.runPromise(provider.restart({ app, service, plan: selectedPlan }));
    expect((await readdir(runtimeBinDir)).includes("catatonit")).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
