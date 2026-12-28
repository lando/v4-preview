import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import type { AppPlan } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import * as composition from "../../src/composition.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { startApp } from "../../src/operations/start.ts";
import { projectHostProxyOverlay, withStartedHostProxy } from "../../src/operations/start-host-proxy.ts";
import {
  HOST_PROXY_SOCKET_NAME,
  hostProxyContainerDirectory,
  hostProxyContainerGeneration,
} from "../../src/subsystems/host-proxy/run-directory.ts";
import type { HostProxyRunLandoSession } from "../../src/subsystems/host-proxy/transport.ts";
import * as worker from "../../src/subsystems/host-proxy/worker.ts";
import { stubContainerHelper } from "../../src/testing/container-helper.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";
import { writeHostProxyWorker } from "./start-worker-retirement-support.ts";

const selected = {
  ...plan,
  services: {
    [web.name]: {
      ...web,
      extensions: { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } },
    },
  },
};
const app = { kind: "user" as const, id: selected.id, root: selected.root };

for (const lifetime of ["detached", "managed", "failure", "interrupted"] as const) {
  test(`host-proxy preserves its overlay and ${lifetime} lifetime`, async () => {
    // Given
    const harness = makeHarness();
    const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
    const scope = await Effect.runPromise(Scope.make());
    const entered = Deferred.makeUnsafe<void>();
    let closed = 0;
    const session: HostProxyRunLandoSession = {
      appId: selected.id,
      sessionId: "proxy-session",
      token: "token",
      controlToken: "control-token",
      socketPath: "/relay/container/sock",
      shimPath: "/relay/shim",
      transport: "unix-socket",
      closed: Promise.resolve(),
      close: async () => {
        closed++;
      },
    };
    const prepare = spyOn(composition, "resolveContainerHelper").mockReturnValue(
      Effect.succeed(stubContainerHelper("/shim")),
    );
    const spawn = spyOn(worker, "startDetachedHostProxyWorker").mockImplementation((options) =>
      (options.publish?.(session) ?? Effect.void).pipe(Effect.as(session)),
    );
    let socket: string | undefined;
    try {
      // When
      const operation = withStartedHostProxy(selected, app, provider.capabilities, {
        ...(lifetime === "detached" ? {} : { managed: { scope } }),
        use: (overlaid) =>
          Effect.gen(function* () {
            const socketValue = overlaid.services[web.name]?.environment.LANDO_HOST_PROXY_SOCKET;
            if (socketValue !== undefined && typeof socketValue !== "string")
              throw new TypeError("Expected concrete host-proxy socket");
            socket = socketValue;
            switch (lifetime) {
              case "failure":
                return yield* Effect.fail("apply failed");
              case "interrupted":
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              case "detached":
              case "managed":
                return overlaid;
              default:
                return lifetime satisfies never;
            }
          }),
      }).pipe(Effect.provide(harness.layer));
      const fiber = Effect.runFork(operation);
      if (lifetime === "interrupted") {
        await Effect.runPromise(Deferred.await(entered));
        await Effect.runPromise(Fiber.interrupt(fiber));
      }
      const exit = await Effect.runPromise(Fiber.await(fiber));
      const closedBeforeScope = closed;
      await Effect.runPromise(Scope.close(scope, Exit.void));
      // Then
      expect(socket).toBe("/run/lando/host-proxy/sock");
      expect(closedBeforeScope).toBe(0);
      expect(closed).toBe(lifetime === "detached" ? 0 : 1);
      switch (lifetime) {
        case "failure":
          expect(exit).toEqual(Exit.fail("apply failed"));
          break;
        case "interrupted":
          expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
          break;
        case "detached":
        case "managed":
          expect(Exit.isSuccess(exit)).toBe(true);
          break;
        default:
          lifetime satisfies never;
      }
    } finally {
      prepare.mockRestore();
      spawn.mockRestore();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  });
}

for (const reused of [false, true]) {
  for (const eventTag of ["task.complete", "task.tree.complete"] as const) {
    test(`retains the recorded host-proxy worker when ${eventTag} defects, reused=${reused}`, async () => {
      // Given
      const defect = new TypeError("progress completion defect");
      const harness = makeHarness({
        onPublish: (event) => (event._tag === eventTag ? Effect.die(defect) : Effect.void),
      });
      const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
      const scope = await Effect.runPromise(Scope.make());
      let closed = 0;
      let applied = false;
      const prepare = spyOn(composition, "resolveContainerHelper").mockReturnValue(
        Effect.succeed(stubContainerHelper("/shim")),
      );
      const spawn = spyOn(worker, "startDetachedHostProxyWorker").mockImplementation((options) => {
        const session: HostProxyRunLandoSession & { readonly reused?: boolean } = {
          appId: selected.id,
          sessionId: "proxy-session",
          token: "token",
          controlToken: "control-token",
          socketPath: "/relay/container/sock",
          shimPath: "/relay/shim",
          transport: "unix-socket",
          reused,
          closed: Promise.resolve(),
          close: async () => {
            closed++;
          },
        };
        return (options.publish?.(session) ?? Effect.void).pipe(Effect.as(session));
      });
      try {
        // When
        const exit = await Effect.runPromiseExit(
          withStartedHostProxy(selected, app, provider.capabilities, {
            managed: { scope },
            use: () =>
              Effect.sync(() => {
                applied = true;
              }),
          }).pipe(Effect.provide(harness.layer)),
        );
        // Then
        expect(exit).toEqual(Exit.die(defect));
        expect(applied).toBe(false);
        expect(closed).toBe(0);
        await Effect.runPromise(Scope.close(scope, Exit.void));
        expect(closed).toBe(1);
      } finally {
        prepare.mockRestore();
        spawn.mockRestore();
        await Effect.runPromise(Scope.close(scope, Exit.void));
        await rm(harness.userDataRoot, { recursive: true, force: true });
      }
    });
  }
}

test("a whole-app start retires a host-proxy worker the desired plan no longer needs", async () => {
  // Given an app whose plan has no host-proxy service and its recorded worker.
  const harness = makeHarness();
  const recordPath = await writeHostProxyWorker(harness, app);
  try {
    expect(await Bun.file(recordPath).exists()).toBe(true);
    // When the whole app starts.
    await Effect.runPromise(startApp({}, { plan, root: plan.root, app }).pipe(Effect.provide(harness.layer)));
    // Then the recorded worker and its run-directory state are gone.
    expect(await Bun.file(recordPath).exists()).toBe(false);
  } finally {
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
});

test("a whole-app start keeps the host-proxy worker a needed service still uses", async () => {
  // Given a plan with a host-proxy service and its recorded worker.
  const harness = makeHarness();
  const recordPath = await writeHostProxyWorker(harness, app);
  const session: HostProxyRunLandoSession = {
    appId: selected.id,
    sessionId: "proxy-session",
    token: "token",
    controlToken: "control-token",
    socketPath: "/relay/container/sock",
    shimPath: "/relay/shim",
    transport: "unix-socket",
    closed: Promise.resolve(),
    close: async () => undefined,
  };
  const prepare = spyOn(composition, "resolveContainerHelper").mockReturnValue(
    Effect.succeed(stubContainerHelper("/shim")),
  );
  const spawn = spyOn(worker, "startDetachedHostProxyWorker").mockImplementation((options) =>
    (options.publish?.(session) ?? Effect.void).pipe(Effect.as(session)),
  );
  try {
    // When the whole app starts.
    await Effect.runPromise(
      startApp({}, { plan: selected, root: selected.root, app }).pipe(Effect.provide(harness.layer)),
    );
    // Then the worker is acquired and its recorded state is retained.
    expect(spawn.mock.calls).toHaveLength(1);
    expect(await Bun.file(recordPath).exists()).toBe(true);
  } finally {
    prepare.mockRestore();
    spawn.mockRestore();
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
});

test("a selected rebuild leaves the host-proxy worker alone", async () => {
  // Given an app whose selected plan has no host-proxy service and its recorded worker.
  const harness = makeHarness();
  const recordPath = await writeHostProxyWorker(harness, app);
  try {
    // When only the ordinary service is rebuilt.
    await Effect.runPromise(
      rebuildApp({ services: [web.name] }, { plan, root: plan.root, app }).pipe(
        Effect.provide(harness.layer),
      ),
    );
    // Then the unselected services' worker is still recorded for a later whole-app start.
    expect(await Bun.file(recordPath).exists()).toBe(true);
  } finally {
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
});

test("projecting the host-proxy contract of a recorded worker writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-preview-"));
  const helpers = join(root, "helpers");
  for (const arch of ["x64", "arm64"]) {
    await mkdir(join(helpers, `linux-${arch}`), { recursive: true });
    await writeFile(join(helpers, `linux-${arch}`, "lando-container-helper"), "helper", { mode: 0o755 });
  }
  const previous = process.env.LANDO_CONTAINER_HELPER_DIR;
  process.env.LANDO_CONTAINER_HELPER_DIR = helpers;
  try {
    const harness = makeHarness();
    const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
    const recorded = await Effect.runPromise(PathsService.pipe(Effect.provide(harness.layer)));
    const paths = makeLandoPaths({
      ...recorded.roots,
      userCacheRoot: join(root, "cache"),
      userDataRoot: join(root, "data"),
    });
    const layer = Layer.merge(harness.layer, Layer.succeed(PathsService, paths));
    const runDir = paths.hostProxyRunDir(app.id, app.root);
    await writeHostProxyWorker({ ...harness, layer }, app, {
      shimPath: join(runDir, "lando"),
      socketPath: join(hostProxyContainerDirectory(runDir), HOST_PROXY_SOCKET_NAME),
    });
    await hostProxyContainerGeneration(runDir);
    const files = async () => (await readdir(root, { recursive: true })).sort();
    const before = await files();
    const projected = await Effect.runPromise(
      projectHostProxyOverlay<AppPlan>(selected, app, provider.capabilities).pipe(Effect.provide(layer)),
    );
    expect(projected?.services[web.name]?.environment.LANDO_HOST_PROXY_SOCKET).toBeDefined();
    expect(await files()).toEqual(before);
  } finally {
    if (previous === undefined) delete process.env.LANDO_CONTAINER_HELPER_DIR;
    else process.env.LANDO_CONTAINER_HELPER_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("a preview finds the host-proxy contract that the next local session gives", async () => {
  const harness = makeHarness();
  const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
  const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(harness.layer)));
  const runDir = paths.hostProxyRunDir(app.id, app.root);
  const local = {
    shimPath: join(runDir, "lando"),
    socketPath: join(hostProxyContainerDirectory(runDir), HOST_PROXY_SOCKET_NAME),
  };
  const prepare = spyOn(composition, "resolveContainerHelper").mockReturnValue(
    Effect.succeed(stubContainerHelper("/shim")),
  );
  const locate = spyOn(composition, "locateContainerHelper").mockReturnValue(
    Effect.succeed(stubContainerHelper("/shim")),
  );
  const spawn = spyOn(worker, "startDetachedHostProxyWorker").mockImplementation((options) =>
    Effect.promise(async () => ({
      appId: selected.id,
      sessionId: "next-session",
      token: "token",
      controlToken: "control-token",
      transport: "unix-socket" as const,
      ...local,
      containerGeneration: await hostProxyContainerGeneration(runDir),
      closed: Promise.resolve(),
      close: () => Promise.resolve(),
    })).pipe(Effect.tap((session) => options.publish?.(session) ?? Effect.void)),
  );
  const project = () =>
    Effect.runPromise(
      projectHostProxyOverlay<AppPlan>(selected, app, provider.capabilities).pipe(
        Effect.provide(harness.layer),
      ),
    );
  try {
    expect(await project()).toBeUndefined();
    const record = await writeHostProxyWorker(harness, app, local);
    expect(await project()).toBeUndefined();
    const started = await Effect.runPromise(
      withStartedHostProxy(selected, app, provider.capabilities, {
        use: (overlaid) => Effect.succeed<AppPlan>(overlaid),
      }).pipe(Effect.provide(harness.layer)),
    );
    expect(await project()).toEqual(started);
    // A socket bridged from a provider machine is new in every session.
    await rm(record);
    await writeHostProxyWorker(harness, app, { ...local, socketPath: "/bridge/one.sock" });
    expect(await project()).toBeUndefined();
  } finally {
    prepare.mockRestore();
    locate.mockRestore();
    spawn.mockRestore();
  }
});
