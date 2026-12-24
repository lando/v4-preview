import { expect } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { openLandoRuntime, resolveApp } from "@lando/core";
import { type GlobalConfig, ServiceName, type TunnelTarget } from "@lando/core/schema";
import {
  Dataset,
  InteractionService,
  PathsService,
  RemoteSource,
  RuntimeProviderRegistry,
  TunnelService,
} from "@lando/core/services";
import {
  TestRuntimeProvider,
  makeTestDataset,
  makeTestInteractionService,
  makeTestRemoteSource,
  makeTestRuntimeProviderRegistry,
  makeTestTunnelService,
  withService,
} from "@lando/core/testing";
import { testCaPem } from "@lando/sdk/test";
import { Deferred, Effect, Exit, Fiber, type Layer, Stream } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const target: TunnelTarget = { _tag: "service", service: ServiceName.make("web"), port: 80 };

const openTestApp = Effect.fnUntraced(function* (
  cwd: string,
  options: {
    readonly provider?: typeof TestRuntimeProvider;
    readonly layers?: ReadonlyArray<
      Layer.Layer<TunnelService> | Layer.Layer<RemoteSource> | Layer.Layer<Dataset>
    >;
    readonly webYaml?: string;
    readonly network?: NonNullable<GlobalConfig["network"]>;
  },
) {
  const provider = options.provider ?? TestRuntimeProvider;
  yield* Effect.promise(() =>
    Bun.write(
      join(cwd, ".lando.yml"),
      `name: scoped-share\nruntime: 4\nprovider: ${TestRuntimeProvider.id}\nservices:\n  web:\n    image: alpine\n${options.webYaml ?? ""}`,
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
      ...(options.network === undefined ? {} : { network: options.network }),
    },
    plugins: {
      policy: "bundled-only",
      layers: [
        withService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
        ),
        ...(options.layers ?? []),
      ],
    },
  });
  return { runtime, app: yield* runtime.app() };
});

const openShareApp = Effect.fnUntraced(function* (cwd: string, service: TunnelService["Service"]) {
  const { runtime, app } = yield* openTestApp(cwd, {
    // Listing through the app now observes the real local registry alone.
    layers: [withService(TunnelService, { ...service, list: () => Effect.succeed([]) })],
  });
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
    id: "trust-ignores-disabled-env",
    reason:
      "With environment sources off, proxy and CA variables in the host process reach no plan, while the host's own trust config does.",
    tags: ["library", "network"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const ambient = {
          HTTPS_PROXY: "http://ambient.example.test:3128",
          no_proxy: "ambient.example.test",
          LANDO_NETWORK_CA_CERTS: "not a list, so reading it would fail the plan",
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = Object.keys(ambient).map((name) => [name, process.env[name]] as const);
            Object.assign(process.env, ambient);
            return before;
          }),
          (before) =>
            Effect.sync(() => {
              for (const [name, value] of before) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
              }
            }),
        );
        const ca = join(context.testDir, "corp.pem");
        yield* Effect.promise(() => Bun.write(ca, testCaPem(1)));
        const { app } = yield* openTestApp(context.testDir, {
          webYaml: "    type: node:22\nrouter:\n  enabled: false\n",
          network: {
            ca: { certs: [ca], trustHost: true, injectIntoServices: true },
            proxy: { noProxy: [], injectIntoServices: true },
          },
        });
        const web = (yield* app.plan).services[ServiceName.make("web")];
        expect(web?.mounts).toContainEqual(expect.objectContaining({ type: "bind", source: ca }));
        expect(web?.environment.SSL_CERT_FILE).toBe("/etc/lando/certs/ca-bundle.pem");
        expect(web?.environment).not.toHaveProperty("HTTPS_PROXY");
        expect(JSON.stringify(web?.environment)).not.toContain("ambient.example.test");
      }),
  },
  {
    id: "pending-remote-confirmation",
    reason: "A pending sync confirmation must not block remote listing or stopping the same app.",
    tags: ["library"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const prompting = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<boolean>();
        const remote = yield* makeTestRemoteSource();
        const { dataset } = yield* makeTestDataset();
        const { runtime } = yield* openTestApp(context.testDir, {
          webYaml: "remotes:\n  test:\n    source: test\n",
          layers: [withService(RemoteSource, remote.source), withService(Dataset, dataset)],
        });
        const app = yield* runtime.run(
          resolveApp().pipe(
            Effect.provideService(InteractionService, {
              ...makeTestInteractionService().service,
              isInteractive: Effect.succeed(true),
              confirm: () =>
                Deferred.succeed(prompting, undefined).pipe(Effect.andThen(Deferred.await(answer))),
            }),
          ),
        );
        const push = yield* app
          .push({ env: remote.supportedEnv, only: [dataset.kind] })
          .pipe(Effect.forkChild);
        yield* Effect.raceFirst(
          Deferred.await(prompting),
          Fiber.join(push).pipe(Effect.andThen(Effect.die("Push skipped confirmation"))),
        );
        const [entries, stopped] = yield* Effect.all([app.remote.list(), app.stop()], {
          concurrency: "unbounded",
        }).pipe(Effect.timeout("3 seconds"));
        expect(entries.map(({ name }) => name)).toEqual(["test"]);
        expect(stopped.outcome).toBe("unchanged");
        yield* Deferred.succeed(answer, true);
        expect((yield* Fiber.join(push)).remote).toBe("test");
      }),
  },
  {
    id: "approve-destructive-work",
    reason:
      "A destructive task and a push are refused unless the call passes yes, and the library never asks.",
    tags: ["library"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const remote = yield* makeTestRemoteSource();
        const { dataset } = yield* makeTestDataset();
        const { app } = yield* openTestApp(context.testDir, {
          webYaml:
            "remotes:\n  test:\n    source: test\ntooling:\n  wipe:\n    service: web\n    destructive: true\n    cmd: echo wiped\n",
          layers: [withService(RemoteSource, remote.source), withService(Dataset, dataset)],
        });
        const refusal = {
          failure: { _tag: "CommandConfirmationError", reason: "non-interactive", flag: "yes" },
        };
        expect(yield* Effect.result(app.tooling("wipe"))).toMatchObject({
          failure: { ...refusal.failure, commandId: "app:wipe" },
        });
        expect((yield* app.tooling("wipe", { yes: true })).exitCode).toBe(0);
        const push = { env: remote.supportedEnv, only: [dataset.kind] };
        expect(yield* Effect.result(app.push(push))).toMatchObject(refusal);
        expect(yield* remote.observations.datasetDelegations()).toEqual([]);
        expect((yield* app.push({ ...push, yes: true })).remote).toBe("test");
      }),
  },
  {
    id: "remote-handle-edits",
    reason:
      "A handle sees its own edits without adopting later external changes or reviving a removed remote.",
    tags: ["library"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const remote = yield* makeTestRemoteSource();
        const { dataset } = yield* makeTestDataset();
        const { app } = yield* openTestApp(context.testDir, {
          webYaml: "remotes:\n  test:\n    source: test\n",
          layers: [withService(RemoteSource, remote.source), withService(Dataset, dataset)],
        });
        const list = app.remote.list();
        const push = app.push({ remote: "test", env: remote.supportedEnv, yes: true });
        yield* app.remote.add({ name: "stage", config: { source: "test" } });
        expect((yield* list).map(({ name }) => name).sort()).toEqual(["stage", "test"]);
        expect((yield* app.remote.test({ remote: "stage" })).ok).toBe(true);
        expect(yield* Effect.result(app.remote.remove({ name: "absent" }))).toMatchObject({
          failure: { _tag: "RemoteError" },
        });
        yield* app.remote.remove({ name: "test" });
        expect(yield* Effect.result(push)).toMatchObject({ failure: { _tag: "RemoteError" } });
        yield* app.remote.remove({ name: "stage" });
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: changed\nremotes:\n  test:\n    source: test\n",
          ),
        );
        expect(yield* list).toEqual([]);
        expect(yield* Effect.result(push)).toMatchObject({ failure: { _tag: "RemoteError" } });
        expect(yield* remote.observations.datasetDelegations()).toEqual([]);
      }),
  },
  {
    id: "remote-refresh-failure",
    reason: "A handle cannot transfer from a stale plan if the edited file now describes another app.",
    tags: ["library"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const remote = yield* makeTestRemoteSource();
        const { dataset } = yield* makeTestDataset();
        const { app } = yield* openTestApp(context.testDir, {
          webYaml: "remotes:\n  stage:\n    source: test\n",
          layers: [withService(RemoteSource, remote.source), withService(Dataset, dataset)],
        });
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: changed\nremotes:\n  stage:\n    source: test\n",
          ),
        );
        const refused = { failure: { _tag: "LandofileValidationError" } };
        expect(yield* Effect.result(app.remote.remove({ name: "stage" }))).toMatchObject(refused);
        expect(yield* Effect.result(app.remote.list())).toMatchObject(refused);
        expect(
          yield* Effect.result(app.push({ remote: "stage", env: remote.supportedEnv, yes: true })),
        ).toMatchObject(refused);
        expect(yield* remote.observations.datasetDelegations()).toEqual([]);
      }),
  },
  {
    id: "retained-remote-snapshot",
    reason: "A retained push uses the same remote, binding and service plan after the Landofile changes.",
    tags: ["library"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const remote = yield* makeTestRemoteSource();
        const { dataset } = yield* makeTestDataset();
        const captures: { service: string | undefined; services: string[] }[] = [];
        const { app } = yield* openTestApp(context.testDir, {
          webYaml: `variants:
  - config:
      remotes:
        dev:
          source: test
      sync:
        database:
          service: web
`,
          layers: [
            withService(RemoteSource, remote.source),
            withService(Dataset, {
              ...dataset,
              capture: (ctx) => {
                captures.push({
                  service: ctx.service,
                  services: Object.keys(ctx.plan.services),
                });
                return dataset.capture(ctx);
              },
            }),
          ],
        });
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: changed\nremotes:\n  prod:\n    source: other\n",
          ),
        );
        expect((yield* app.remote.list()).map((entry) => entry.name)).toEqual(["dev"]);
        const unnamed = yield* Effect.result(app.push({ yes: true, only: ["database"] }));
        expect(captures).toEqual([]);
        expect(yield* remote.observations.datasetDelegations()).toEqual([]);
        expect(unnamed).toMatchObject({
          failure: {
            _tag: "RemoteError",
            remote: "dev",
            message: expect.stringMatching(/dev.*prod/),
            remediation: expect.stringContaining("lando push dev@dev"),
          },
        });
        const result = yield* app.push({ yes: true, env: remote.supportedEnv, only: ["database"] });
        expect(result.remote).toBe("dev");
        expect(captures).toEqual([{ service: "web", services: ["web"] }]);
      }),
  },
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
  {
    id: "follow-logs-live",
    reason: "A library follow delivers a line while the provider stream is open, warns once, and closes it.",
    tags: ["library", "logs"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        let released = 0;
        const { app } = yield* openTestApp(context.testDir, {
          provider: {
            ...TestRuntimeProvider,
            capabilities: { ...TestRuntimeProvider.capabilities, serviceLogSources: false },
            logs: ({ service }) =>
              Stream.concat(
                Stream.make({ service, stream: "stdout" as const, line: "ready" }),
                Stream.never,
              ).pipe(Stream.ensuring(Effect.sync(() => released++))),
          },
          webYaml: "    logs:\n      - path: /var/log/web.log\n        id: web-file\n",
        });
        const warnings = yield* app.events.subscribe("message.warn").pipe(
          Stream.filter((event) => event.code === "LANDO_LOG_SOURCES_SKIPPED"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const lines = yield* app.logs({ follow: true }).pipe(
          Stream.tap(() => Effect.sync(() => expect(released).toBe(0))),
          Stream.take(1),
          Stream.runCollect,
        );
        expect(lines.map(({ line }) => line)).toEqual(["ready"]);
        expect(released).toBe(1);
        expect((yield* Fiber.join(warnings)).map(({ context }) => context)).toEqual([
          { provider: TestRuntimeProvider.id, sources: "web:web-file" },
        ]);
      }),
  },
];
