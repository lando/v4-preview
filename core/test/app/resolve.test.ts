import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheService, makeLandoRuntime, openLandoRuntime, resolveApp } from "@lando/core";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  type LandofileShape,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/core/schema";
import {
  PrivilegeService,
  RouterService,
  RuntimeProvider,
  RuntimeProviderRegistry,
} from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  TestRouterService,
  makeTestPrivilegeService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";

import { withCwd, withEnvVar } from "../_support/temp-cwd.ts";

const testProviderLayers = (select?: RuntimeProviderRegistrySelect, capabilities?: ProviderCapabilities) => {
  const plans = new Map<AbsolutePath, AppliedAppPlan>();
  const provider = RuntimeProvider.of({
    ...TestRuntimeProvider,
    ...(capabilities === undefined ? {} : { capabilities }),
    appliedPlans: Effect.sync(() => [...plans.values()]),
    apply: (plan, options) =>
      TestRuntimeProvider.apply(plan, options).pipe(
        Effect.tap(() =>
          Effect.sync(() => void plans.set(plan.root, appliedPlanRecord(options?.recordedPlan ?? plan))),
        ),
      ),
    inspect: (target) =>
      Effect.sync(() => {
        const plan = [...plans.values()].find((plan) => plan.id === target.app);
        return {
          app: target.app,
          service: target.service,
          providerId: ProviderId.make(TestRuntimeProvider.id),
          ...(plan === undefined ? {} : { appRoot: plan.root }),
          containerId: `${target.app}-${target.service}`,
          status: "running" as const,
          health: "healthy" as const,
          publications: { status: "unknown" as const },
        };
      }),
    list: () =>
      Effect.sync(() =>
        [...plans.values()].flatMap((plan) =>
          Object.values(plan.services).map((service) => ({
            app: plan.id,
            appRoot: plan.root,
            providerId: plan.provider,
            service: service.name,
            containerId: `${plan.id}-${service.name}`,
            status: "running" as const,
            health: "healthy" as const,
            publications: { status: "unknown" as const },
          })),
        ),
      ),
  });
  return [
    Layer.succeed(RuntimeProvider, provider),
    // Stub elevation so scratch identity, cwd, and tooling tests cannot change host services.
    Layer.succeed(
      PrivilegeService,
      PrivilegeService.of(
        makeTestPrivilegeService({
          elevate: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        }),
      ),
    ),
    Layer.succeed(RouterService, RouterService.of({ ...TestRouterService, id: "traefik" })),

    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        appliedState: (root) =>
          Effect.sync(() => {
            const plan = plans.get(root);
            return plan === undefined ? { kind: "absent" as const } : { kind: "applied" as const, plan };
          }),
        appliedPlansFor: (root) =>
          Effect.sync(() => {
            const plan = plans.get(root);
            return plan === undefined ? [] : [plan];
          }),
        list: Effect.succeed([ProviderId.make(TestRuntimeProvider.id)]),
        select: select ?? (() => Effect.succeed(provider)),
      }),
    ),
  ];
};

const landofileYaml = (name = "embedded-app", tooling = false): string =>
  `name: ${name}\nruntime: 4\nprovider: ${TestRuntimeProvider.id}\nprimary: web\nservices:\n  web:\n    image: node:lts\n    home: false\n${
    tooling ? "tooling:\n  build:\n    service: web\n    cmd: make build\n" : ""
  }`;

type RuntimeProviderRegistrySelect = RuntimeProviderRegistry["Service"]["select"];

const appLayer = (select?: RuntimeProviderRegistrySelect, capabilities?: ProviderCapabilities) =>
  makeLandoRuntime({
    bootstrap: "app",
    plugins: { policy: "bundled-only", layers: testProviderLayers(select, capabilities) },
  });

const withTempApp = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-resolve-app-")));
  await Bun.write(join(dir, ".lando.yml"), landofileYaml());
  try {
    return await withTempUserCache(() => withCwd(dir, () => run(dir)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const withTempUserCache = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-runtime-cache-")));
  try {
    return await withEnvVar("LANDO_PROVIDER", TestRuntimeProvider.id, () =>
      withEnvVar("LANDO_USER_CACHE_ROOT", dir, () =>
        withEnvVar("LANDO_USER_DATA_ROOT", join(dir, "data"), () =>
          withEnvVar("LANDO_USER_CONF_ROOT", join(dir, "conf"), () => run(dir)),
        ),
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const withTwoTempApps = async <T>(run: (left: string, right: string) => Promise<T>): Promise<T> => {
  const left = await realpath(await mkdtemp(join(tmpdir(), "lando-resolve-app-left-")));
  const right = await realpath(await mkdtemp(join(tmpdir(), "lando-resolve-app-right-")));
  await Bun.write(join(left, ".lando.yml"), landofileYaml("embedded-app"));
  await Bun.write(join(right, ".lando.yml"), landofileYaml("other-app"));
  try {
    return await withTempUserCache(() => withCwd(left, () => run(left, right), [left, right]));
  } finally {
    await rm(left, { recursive: true, force: true });
    await rm(right, { recursive: true, force: true });
  }
};

describe("resolveApp", () => {
  test("resolves from cwd and returns a branded handle with id, ref, root, and plan", async () => {
    await withTempApp(async (dir) => {
      const result = await Effect.runPromise(
        resolveApp().pipe(
          Effect.flatMap((app) =>
            app.plan.pipe(Effect.map((plan) => ({ id: app.id, ref: app.ref, root: app.root, plan }))),
          ),
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(result.id).toBe("embedded-app");
      expect(result.ref.kind).toBe("user");
      expect(result.ref.id).toBe("embedded-app");
      expect(result.root).toBe(AbsolutePath.make(dir));
      expect(result.plan.id).toBe(AppId.make("embedded-app"));
    });
  });

  test("exposes every published handle method", async () => {
    await withTempApp(async () => {
      const shape = await Effect.runPromise(
        resolveApp().pipe(
          Effect.map((app) => ({
            start: typeof app.start,
            stop: typeof app.stop,
            restart: typeof app.restart,
            rebuild: typeof app.rebuild,
            destroy: typeof app.destroy,
            info: typeof app.info,
            exec: typeof app.exec,
            tooling: typeof app.tooling,
            logs: typeof app.logs,
            configLint: typeof app.config.lint,
            eventsSubscribe: typeof app.events.subscribe,
          })),
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      for (const value of Object.values(shape)) expect(value).toBe("function");
    });
  });

  test("a method delegates to the underlying operation through the captured runtime", async () => {
    await withTempApp(async () => {
      const result = await Effect.runPromise(
        resolveApp().pipe(
          Effect.flatMap((app) => app.info()),
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(result.app).toBe("embedded-app");
      expect(result.services.map((service) => service.service)).toContain(ServiceName.make("web"));
    });
  });

  test("handle methods stay bound to the captured root after the host cwd changes", async () => {
    await withTwoTempApps(async (left, right) => {
      const result = await Effect.runPromise(
        resolveApp()
          .pipe(
            Effect.flatMap((app) =>
              Effect.sync(() => process.chdir(right)).pipe(Effect.flatMap(() => app.info())),
            ),
            Effect.scoped,
            Effect.provide(appLayer()),
          )
          .pipe(Effect.ensuring(Effect.sync(() => process.chdir(left)))),
      );

      expect(result.app).toBe("embedded-app");
    });
  });

  test("a decoded Landofile selector resolves includes from its selected root", async () => {
    await withTempApp(async (dir) => {
      const service = ServiceName.make("web");
      await Bun.write(
        join(dir, "fragment.yml"),
        `primary: ${service}\nservices:\n  ${service}:\n    image: node:lts\n    home: false\n`,
      );
      const landofile: LandofileShape = {
        name: "embedded-app",
        runtime: 4,
        provider: ProviderId.make(TestRuntimeProvider.id),
        includes: ["fragment.yml"],
      };

      const plan = await Effect.runPromise(
        resolveApp({ landofile, root: AbsolutePath.make(dir) }).pipe(
          Effect.flatMap((app) => app.plan),
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(plan.id).toBe(AppId.make("embedded-app"));
      expect(plan.services[service]?.name).toBe(service);
    });
  });

  test("a decoded Landofile selector enforces the lando version constraint", async () => {
    await withTempApp(async (dir) => {
      const error = await Effect.runPromise(
        Effect.flip(
          resolveApp({
            landofile: {
              name: "embedded-app",
              runtime: 4,
              provider: ProviderId.make(TestRuntimeProvider.id),
              lando: ">=99",
            },
            root: dir as never,
          }).pipe(Effect.scoped, Effect.provide(appLayer())),
        ),
      );

      expect(error._tag).toBe("AppResolveError");
      expect(error.message).toContain("LandofileVersionConstraintError");
      const causeTag =
        typeof error.cause === "object" && error.cause !== null && "_tag" in error.cause
          ? error.cause._tag
          : undefined;
      expect(causeTag).toBe("LandofileVersionConstraintError");
    });
  });

  test("a landofile path selector loads the explicit selected file", async () => {
    await withTempApp(async (dir) => {
      await Bun.write(join(dir, "custom.lando.yml"), landofileYaml("custom-app"));

      const app = await Effect.runPromise(
        resolveApp({ landofile: join(dir, "custom.lando.yml") as never }).pipe(
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(app.id).toBe("custom-app");
      expect(app.root).toBe(AbsolutePath.make(dir));
    });
  });

  // Acquiring a scratch app forks the resolved app and builds a runtime
  // against a cold per-test cache root. Measured at 7-15s here, so the 5s
  // default is a budget this test cannot meet, not a hang.
  test("openLandoRuntime exposes a working scratch API", async () => {
    await withTempUserCache(async () => {
      await withTempApp(async () => {
        const handle = await Effect.runPromise(
          Effect.scoped(
            openLandoRuntime({
              plugins: {
                policy: "bundled-only",
                layers: testProviderLayers(),
              },
            }).pipe(
              Effect.flatMap((runtime) =>
                runtime.scratch({ source: { kind: "fork" }, detached: true, isolate: "cwd" }),
              ),
            ),
          ),
        );

        expect(handle.id).toStartWith("scratch-embedded-app-");
        expect(handle.app.kind).toBe("scratch");
      });
    });
  }, 60_000);

  test("runtime.app() with no selector resolves from the captured construction cwd", async () => {
    await withTempUserCache(async () => {
      await withTwoTempApps(async (left, right) => {
        const id = await Effect.runPromise(
          Effect.scoped(
            openLandoRuntime({ plugins: { policy: "bundled-only", layers: testProviderLayers() } }).pipe(
              Effect.flatMap((runtime) =>
                Effect.sync(() => process.chdir(right)).pipe(
                  Effect.flatMap(() => runtime.app()),
                  Effect.flatMap((app) => app.info()),
                  Effect.map((info) => info.app),
                ),
              ),
            ),
          ).pipe(Effect.ensuring(Effect.sync(() => process.chdir(left)))),
        );

        expect(id).toBe("embedded-app");
      });
    });
  });

  test("resolveApp() with no selector resolves from the runtime layer cwd", async () => {
    await withTwoTempApps(async (left, right) => {
      const layer = makeLandoRuntime({
        bootstrap: "app",
        cwd: left,
        plugins: { policy: "bundled-only", layers: testProviderLayers() },
      });
      const id = await Effect.runPromise(
        Effect.sync(() => process.chdir(right)).pipe(
          Effect.andThen(resolveApp()),
          Effect.flatMap((app) => app.info()),
          Effect.map((info) => info.app),
          Effect.scoped,
          Effect.provide(layer),
        ),
      );

      expect(id).toBe("embedded-app");
    });
  });

  // Acquiring a scratch app forks the resolved app and builds a runtime
  // against a cold per-test cache root. Measured at 7-15s here, so the 5s
  // default is a budget this test cannot meet, not a hang.
  test("a runtime constructed with scratch resolves app() to the acquired scratch app", async () => {
    await withTempUserCache(async () => {
      await withTempApp(async () => {
        const id = await Effect.runPromise(
          Effect.scoped(
            openLandoRuntime({
              scratch: { source: { kind: "fork" }, detached: true, isolate: "cwd" },
              plugins: { policy: "bundled-only", layers: testProviderLayers() },
            }).pipe(
              Effect.flatMap((runtime) => runtime.app()),
              Effect.map((app) => app.id),
            ),
          ),
        );

        expect(id).toStartWith("scratch-embedded-app-");
      });
    });
  }, 60_000);

  // Acquiring a scratch app forks the resolved app and builds a runtime
  // against a cold per-test cache root. Measured at 7-15s here, so the 5s
  // default is a budget this test cannot meet, not a hang.
  test("a runtime constructed with cwd and scratch acquires the scratch app from the captured cwd", async () => {
    await withTempUserCache(async () => {
      await withTwoTempApps(async (left, right) => {
        let acquired = 0;
        let released = 0;
        const hostResource = Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.sync(() => void ++acquired),
            () => Effect.sync(() => void ++released),
          ),
        );
        const id = await Effect.runPromise(
          Effect.scoped(
            openLandoRuntime({
              bootstrap: "scratch",
              cwd: right,
              scratch: { source: { kind: "fork" }, detached: true, isolate: "cwd" },
              plugins: { policy: "bundled-only", layers: [...testProviderLayers(), hostResource] },
            }).pipe(
              Effect.flatMap((runtime) => runtime.app()),
              Effect.map((app) => app.id),
            ),
          ).pipe(Effect.ensuring(Effect.sync(() => process.chdir(left)))),
        );

        expect(id).toStartWith("scratch-other-app-");
        expect({ acquired, released }).toEqual({ acquired: 1, released: 1 });
      });
    });
  }, 60_000);

  // Acquiring a scratch app forks the resolved app and builds a runtime
  // against a cold per-test cache root. Measured at 7-15s here, so the 5s
  // default is a budget this test cannot meet, not a hang.
  test("scratch default app tooling uses the captured target after host cwd changes", async () => {
    await withTempUserCache(async () => {
      const left = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-tooling-left-")));
      const right = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-tooling-right-")));
      await Bun.write(join(left, ".lando.yml"), landofileYaml("embedded-app", true));
      await Bun.write(join(right, ".lando.yml"), landofileYaml("other-app"));
      try {
        const result = await withCwd(
          left,
          () =>
            Effect.runPromise(
              Effect.scoped(
                openLandoRuntime({
                  scratch: { source: { kind: "fork" }, detached: true, isolate: "cwd" },
                  plugins: { policy: "bundled-only", layers: testProviderLayers() },
                }).pipe(
                  Effect.flatMap((runtime) =>
                    runtime
                      .app()
                      .pipe(
                        Effect.flatMap((app) =>
                          Effect.sync(() => process.chdir(right)).pipe(Effect.andThen(app.tooling("build"))),
                        ),
                      ),
                  ),
                ),
              ).pipe(Effect.ensuring(Effect.sync(() => process.chdir(left)))),
            ),
          [left, right],
        );

        expect(result.tool).toBe("build");
        expect(result.service).toBe("web");
        expect(result.exitCode).toBe(0);
      } finally {
        await rm(left, { recursive: true, force: true });
        await rm(right, { recursive: true, force: true });
      }
    });
  }, 60_000);

  test("reusing one retained runtime shares bootstrap services across operations", async () => {
    await withTempUserCache(async () => {
      await withTempApp(async () => {
        const result = await Effect.runPromise(
          Effect.scoped(
            openLandoRuntime({ plugins: { policy: "bundled-only", layers: testProviderLayers() } }).pipe(
              Effect.flatMap((runtime) =>
                Effect.gen(function* () {
                  yield* runtime.run(CacheService.pipe(Effect.flatMap((cache) => cache.write("k", "v"))));
                  return yield* runtime.run(
                    CacheService.pipe(Effect.flatMap((cache) => cache.read("k", Schema.String))),
                  );
                }),
              ),
            ),
          ),
        );

        expect(result).toBe("v");
      });
    });
  });

  test("config lint defaults to the resolved app root and honors explicit cwd", async () => {
    await withTwoTempApps(async (left, right) => {
      const result = await Effect.runPromise(
        resolveApp({ root: right as never }).pipe(
          Effect.flatMap((app) =>
            Effect.all({
              defaultLint: app.config.lint(),
              explicitLint: app.config.lint({ cwd: left }),
            }),
          ),
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(result.defaultLint.app).toBe("other-app");
      expect(result.defaultLint.file).toBe(join(right, ".lando.yml"));
      expect(result.explicitLint.app).toBe("embedded-app");
      expect(result.explicitLint.file).toBe(join(left, ".lando.yml"));
    });
  });

  test("a decoded Landofile selector without a root fails with AppResolveError(missing-root)", async () => {
    const exit = await Effect.runPromiseExit(
      resolveApp({ landofile: { name: "x" } } as never).pipe(Effect.scoped, Effect.provide(appLayer())),
    );
    expect(exit._tag).toBe("Failure");
  });

  test.each([
    ["global", "global Lando app"],
    ["scratch-shop-a1b2c3", "used by scratch apps"],
  ])("a decoded Landofile selector rejects the reserved app id %s", async (name, reason) => {
    await withTempApp(async (dir) => {
      const error = await Effect.runPromise(
        resolveApp({ landofile: { name }, root: AbsolutePath.make(dir) }).pipe(
          Effect.scoped,
          Effect.provide(appLayer()),
          Effect.flip,
        ),
      );

      expect(error).toMatchObject({
        _tag: "AppResolveError",
        reason: "not-found",
        detail: "reserved-id",
        message: expect.stringContaining(reason),
      });
    });
  });

  test("an id selector validates a compatible cwd selector", async () => {
    await withTempApp(async (dir) => {
      const app = await Effect.runPromise(
        resolveApp({ id: "embedded-app", cwd: AbsolutePath.make(dir) }).pipe(
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(app.id).toBe("embedded-app");
      expect(app.root).toBe(AbsolutePath.make(dir));
    });
  });

  test("an id selector fails when cwd resolves to a different app", async () => {
    await withTwoTempApps(async (left, right) => {
      const exit = await Effect.runPromiseExit(
        resolveApp({ id: "embedded-app", root: left as never, cwd: right as never }).pipe(
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(exit._tag).toBe("Failure");
    });
  });

  test("a root selector fails when cwd resolves to a different app", async () => {
    await withTwoTempApps(async (left, right) => {
      const exit = await Effect.runPromiseExit(
        resolveApp({ root: left as never, cwd: right as never }).pipe(
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(exit._tag).toBe("Failure");
    });
  });

  test("a landofile path selector fails when root resolves to a different app", async () => {
    await withTwoTempApps(async (left, right) => {
      const exit = await Effect.runPromiseExit(
        resolveApp({ landofile: join(left, ".lando.yml") as never, root: right as never }).pipe(
          Effect.scoped,
          Effect.provide(appLayer()),
        ),
      );

      expect(exit._tag).toBe("Failure");
    });
  });
  test("an app naming an unreachable provider fails with AppResolveError(provider-unavailable)", async () => {
    await withTempApp(async (dir) => {
      await Bun.write(
        join(dir, ".lando.yml"),
        "name: offline-app\nruntime: 4\nprovider: offline-engine\nservices: {}\n",
      );
      const unavailable = new ProviderUnavailableError({
        providerId: "offline-engine",
        operation: "capabilities",
        message: "offline-engine is not running.",
        remediation: "Start offline-engine, then retry.",
      });
      const error = await Effect.runPromise(
        resolveApp({ root: AbsolutePath.make(dir) }).pipe(
          Effect.scoped,
          Effect.provide(appLayer(() => Effect.fail(unavailable))),
          Effect.flip,
        ),
      );

      expect(error).toMatchObject({
        _tag: "AppResolveError",
        reason: "provider-unavailable",
        message: unavailable.message,
        remediation: unavailable.remediation,
      });
      expect(error.cause).toBe(unavailable);
    });
  });

  test("an app whose plan is refused fails with AppResolveError(plan-failed) and the refusal's remediation", async () => {
    await withTempApp(async (dir) => {
      await Bun.write(join(dir, ".lando.yml"), `${landofileYaml()}    projectUser: "1000:1000"\n`);
      const provider = RuntimeProvider.of({
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, projectUserMapping: "unsupported" },
      });
      const error = await Effect.runPromise(
        resolveApp({ root: AbsolutePath.make(dir) }).pipe(
          Effect.scoped,
          Effect.provide(appLayer(() => Effect.succeed(provider))),
          Effect.flip,
        ),
      );

      expect(error).toMatchObject({ _tag: "AppResolveError", reason: "plan-failed" });
      expect(error.cause).toMatchObject({ _tag: "CapabilityError", capability: "projectUserMapping" });
      expect(error.cause).toMatchObject({ remediation: error.remediation });
    });
  });

  test("a create-only refusal still resolves a handle for existing containers and start refuses it", async () => {
    await withTempApp(async (dir) => {
      await Bun.write(join(dir, ".lando.yml"), `${landofileYaml()}    pull_policy: always\n`);
      const provider = RuntimeProvider.of({
        ...TestRuntimeProvider,
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: false },
      });
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp({ root: AbsolutePath.make(dir) });
            const plan = yield* app.plan;
            const start = yield* app.start().pipe(Effect.result);
            return { plan, start };
          }),
        ).pipe(Effect.provide(appLayer(() => Effect.succeed(provider)))),
      );

      expect(result.plan.name).toBe("embedded-app");
      expect(result.start).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "CapabilityError",
          capability: "artifactPull",
        },
      });
    });
  });

  test("a handle resolves an app whose supervised stop signal only a create refuses, and start refuses it", async () => {
    await withTempUserCache(async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-resolve-plan-purpose-")));
      try {
        await Bun.write(
          join(dir, ".lando.yml"),
          `name: resolve-plan-purpose\nruntime: 4\nprovider: ${TestRuntimeProvider.id}\nservices:\n  web:\n    type: node:22\n    command: node server.mjs\n    stop_signal: SIGCHLD\n`,
        );
        const capabilities: ProviderCapabilities = {
          ...TestRuntimeProvider.capabilities,
          composeSpec: "native",
          composeKnobs: { supported: ["stop_signal"] },
        };
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const app = yield* resolveApp({ root: AbsolutePath.make(dir) });
              const plan = yield* app.plan;
              const start = yield* app.start().pipe(Effect.result);
              return { plan, start };
            }),
          ).pipe(Effect.provide(appLayer(undefined, capabilities))),
        );

        expect(result.plan.name).toBe("resolve-plan-purpose");
        expect(result.start).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "LandofileValidationError",
            issues: [expect.objectContaining({ path: ["services", "web", "stop_signal"] })],
          },
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  test("a directory without a Landofile still fails with AppResolveError(not-found)", async () => {
    await withTempUserCache(async (dir) => {
      const error = await Effect.runPromise(
        resolveApp({ root: AbsolutePath.make(dir) }).pipe(
          Effect.scoped,
          Effect.provide(appLayer()),
          Effect.flip,
        ),
      );

      expect(error).toMatchObject({ _tag: "AppResolveError", reason: "not-found" });
    });
  });
});
