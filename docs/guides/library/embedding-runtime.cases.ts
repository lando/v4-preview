import { expect } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { ServiceName, type TunnelTarget } from "@lando/core/schema";
import { PathsService, RuntimeProviderRegistry, TunnelService } from "@lando/core/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
  makeTestTunnelService,
  withService,
} from "@lando/core/testing";
import { Deferred, Effect, Exit, Fiber } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const target: TunnelTarget = { _tag: "service", service: ServiceName.make("web"), port: 80 };

const openShareApp = Effect.fnUntraced(function* (cwd: string, service: TunnelService["Service"]) {
  yield* Effect.promise(() =>
    Bun.write(
      join(cwd, ".lando.yml"),
      `name: scoped-share\nruntime: 4\nprovider: ${TestRuntimeProvider.id}\nservices:\n  web:\n    image: alpine\n`,
    ),
  );
  const runtime = yield* openLandoRuntime({
    bootstrap: "app",
    cwd,
    configSources: { user: false, env: false },
    config: {
      userConfRoot: join(cwd, "conf"),
      userDataRoot: join(cwd, "data"),
      userCacheRoot: join(cwd, "cache"),
    },
    plugins: {
      policy: "bundled-only",
      layers: [
        withService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(TestRuntimeProvider) }),
        ),
        // Listing through the app now observes the real local registry alone.
        withService(TunnelService, { ...service, list: () => Effect.succeed([]) }),
      ],
    },
  });
  const app = yield* runtime.app();
  const paths = yield* runtime.run(PathsService);
  const runArtifacts = () => Effect.promise(() => readdir(paths.tunnelRunDir));
  return { app, runArtifacts };
});

const checkForeground = Effect.fnUntraced(function* (cwd: string, end: "close" | "interrupt") {
  const tunnel = yield* makeTestTunnelService();
  const sessionIds = yield* Effect.scoped(
    Effect.gen(function* () {
      const { app, runArtifacts } = yield* openShareApp(cwd, tunnel.service);
      const share = Effect.gen(function* () {
        const session = yield* app.share({ target });
        expect((yield* app.shareList()).map(({ id }) => id)).toEqual([session.id]);
        expect((yield* runArtifacts()).sort()).toEqual([`${session.id}.json`, `${session.id}.pid`]);
        expect(yield* tunnel.observations.finalizers()).toEqual([]);
        return session.id;
      });
      let id: string;
      if (end === "close") {
        id = yield* Effect.scoped(share);
      } else {
        const ready = yield* Deferred.make<string>();
        const caller = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Deferred.succeed(ready, yield* share);
            return yield* Effect.never;
          }),
        ).pipe(Effect.forkChild);
        id = yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(caller));
        yield* Fiber.interrupt(caller);
        expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
      }
      expect({
        finalized: (yield* tunnel.observations.finalizers()).map(({ sessionId }) => sessionId),
        registered: (yield* app.shareList()).map(({ id }) => id),
        artifacts: yield* runArtifacts(),
      }).toEqual({ finalized: [id], registered: [], artifacts: [] });
      const second = yield* Effect.scoped(app.share({ target }));
      expect(yield* app.shareList()).toEqual([]);
      expect(yield* runArtifacts()).toEqual([]);
      return [id, second.id];
    }),
  );
  expect((yield* tunnel.observations.finalizers()).map(({ sessionId }) => sessionId)).toEqual(sessionIds);
});

export const cases: readonly GuideCase[] = [
  {
    id: "foreground-share-scope-close",
    reason: "Closing the caller scope releases a foreground share while the app and runtime stay usable.",
    tags: ["library", "share"],
    layer: "scenario",
    run: (context) => checkForeground(context.testDir, "close"),
  },
  {
    id: "foreground-share-scope-interrupt",
    reason: "Interrupting the caller releases its foreground share while the app and runtime stay usable.",
    tags: ["library", "share"],
    layer: "scenario",
    run: (context) => checkForeground(context.testDir, "interrupt"),
  },
  {
    id: "detached-share-explicit-stop",
    reason: "A detached share stays registered across caller scope closure until explicitly stopped.",
    tags: ["library", "share"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const tunnel = yield* makeTestTunnelService();
        const { app, runArtifacts } = yield* openShareApp(context.testDir, tunnel.service);
        const session = yield* Effect.scoped(app.share({ target, detach: true }));
        expect(yield* tunnel.service.status({ sessionId: session.id })).toBe("ready");
        expect((yield* app.shareList()).map(({ id }) => id)).toEqual([session.id]);
        expect((yield* runArtifacts()).sort()).toEqual([`${session.id}.json`, `${session.id}.pid`]);
        expect(yield* app.shareStop({ sessionId: session.id })).toEqual({
          sessionId: session.id,
          provider: tunnel.service.id,
        });
        expect(yield* tunnel.service.status({ sessionId: session.id })).toBe("stopped");
        expect(yield* app.shareList()).toEqual([]);
        expect(yield* runArtifacts()).toEqual([]);
      }),
  },
];
