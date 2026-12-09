import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as VerifiedDownloader from "@lando/http-client/downloader";
import { makeTestManagedFileStore } from "@lando/managed-file/testing";
import { makeLandoPaths } from "@lando/paths";
import { NoProviderInstalledError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, GlobalConfig, ProviderId } from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  EventService,
  type LandoEvent,
  ManagedFileService,
  PathsService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import * as StateStoreLayer from "@lando/state-store/service";
import { Cause, type Context, DateTime, Effect, Exit, Layer, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as BunProcessRunner from "../../src/services/process-runner.ts";

const stateStoreLayer = StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer));

import * as PluginRegistryLayer from "../../src/plugins/registry";
import * as RuntimeProviderRegistryLayer from "../../src/providers/registry";
import { GlobalConfigSources } from "../../src/services/config.ts";

const appPlan: AppPlan = {
  id: AppId.make("myapp"),
  name: "My App",
  slug: "myapp",
  root: AbsolutePath.make("/srv/apps/myapp"),
  provider: ProviderId.make("lando"),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-05-14T00:00:00Z"),
    source: "runtime-provider-registry.test",
    runtime: 4,
  },
  extensions: {},
};

const dockerAppPlan: AppPlan = {
  ...appPlan,
  provider: ProviderId.make("docker"),
};

const registryLayer = (
  defaultProviderId: "lando" | "docker" | "missing",
  options: {
    userDataRoot?: string;
    eventService?: Context.Service.Shape<typeof EventService>;
    downloader?: Context.Service.Shape<typeof Downloader>;
  } = {},
) => {
  const userDataRoot =
    options.userDataRoot === undefined ? undefined : AbsolutePath.make(options.userDataRoot);
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    defaultProviderId,
    telemetry: { enabled: false },
    ...(userDataRoot === undefined ? {} : { userDataRoot }),
  });
  const load = Effect.succeed(config);
  const configService: Context.Service.Shape<typeof ConfigService> = ConfigService.of({
    load,
    get: (key) => Effect.map(load, (loadedConfig) => loadedConfig[key]),
  });
  const managedFiles = Effect.runSync(makeTestManagedFileStore());

  const httpClientLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
    ),
  );
  return RuntimeProviderRegistryLayer.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(GlobalConfigSources, { env: { ...process.env }, sources: { user: false, env: true } }),
    ),
    Layer.provideMerge(
      Layer.succeed(AppPlanSanitizer, AppPlanSanitizer.of({ sanitizeForPersistence: (plan) => plan })),
    ),
    Layer.provideMerge(
      Layer.succeed(
        ContainerHelperAssets,
        ContainerHelperAssets.of({ resolve: () => Effect.die("unused helper") }),
      ),
    ),
    Layer.provideMerge(Layer.succeed(ManagedFileService, managedFiles.service)),
    Layer.provideMerge(PluginRegistryLayer.layer),
    Layer.provideMerge(
      options.downloader === undefined
        ? VerifiedDownloader.layer.pipe(Layer.provide(httpClientLayer))
        : Layer.succeed(Downloader, options.downloader),
    ),
    // Plugin context construction requires HttpClient on the outer layer too.
    Layer.provideMerge(httpClientLayer),
    Layer.provideMerge(stateStoreLayer),
    Layer.provideMerge(
      Layer.succeed(
        PathsService,
        makeLandoPaths({ userDataRoot: options.userDataRoot ?? "/tmp/lando-registry-user-data" }),
      ),
    ),
    Layer.provideMerge(Layer.succeed(ConfigService, configService)),
    Layer.provideMerge(
      options.eventService === undefined ? Layer.empty : Layer.succeed(EventService, options.eventService),
    ),
  );
};

const runWithRegistry = <A, E>(
  defaultProviderId: "lando" | "docker" | "missing",
  effect: Effect.Effect<A, E, RuntimeProviderRegistry>,
  options: { userDataRoot?: string } = {},
) => Effect.runPromise(effect.pipe(Effect.provide(registryLayer(defaultProviderId, options))));

describe("RuntimeProviderRegistryLayer.layer", () => {
  // The docker provider follows the host's Docker context; pin the default so a host TLS context cannot fail selection.
  const hostDockerContext = process.env.DOCKER_CONTEXT;
  beforeAll(() => {
    process.env.DOCKER_CONTEXT = "default";
  });
  afterAll(() => {
    if (hostDockerContext === undefined) Reflect.deleteProperty(process.env, "DOCKER_CONTEXT");
    else process.env.DOCKER_CONTEXT = hostDockerContext;
  });

  test("LANDO_PROVIDER overrides the configured default provider", async () => {
    const previous = process.env.LANDO_PROVIDER;
    process.env.LANDO_PROVIDER = "docker";
    try {
      const provider = await runWithRegistry(
        "lando",
        Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select()),
      );

      expect(provider.id).toBe("docker");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      else process.env.LANDO_PROVIDER = previous;
    }
  });

  test("production registry passes setup progress to its EventService", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-registry-progress-"));
    try {
      const events: LandoEvent[] = [];
      const eventService: Context.Service.Shape<typeof EventService> = EventService.of({
        publish: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        subscribe: () => Stream.empty,
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      });
      const downloader: Context.Service.Shape<typeof Downloader> = Downloader.of({
        id: "test-downloader",
        capabilities: {
          schemes: ["https"],
          memoryDownload: false,
          cacheAware: false,
          offline: true,
          mirror: false,
        },
        download: () => Effect.die("stop before bundle download"),
      });
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const registry = yield* RuntimeProviderRegistry;
          const provider = yield* registry.select(appPlan);
          yield* Effect.scoped(provider.setup({ force: false }));
        }).pipe(Effect.provide(registryLayer("lando", { userDataRoot, eventService, downloader }))),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(events.map((event) => event._tag).slice(0, 2)).toEqual(["task.tree.start", "task.start"]);
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("selects the configured provider-lando RuntimeProvider", async () => {
    const provider = await runWithRegistry(
      "lando",
      Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select(appPlan)),
    );

    expect(provider.id).toBe("lando");
    expect(provider.displayName).toBe("Lando Runtime Provider");
  });

  test("selects provider-lando when userDataRoot is configured (private runtime paths wired)", async () => {
    const provider = await runWithRegistry(
      "lando",
      Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select(appPlan)),
      { userDataRoot: "/tmp/lando-registry-user-data" },
    );

    expect(provider.id).toBe("lando");
    expect(provider.displayName).toBe("Lando Runtime Provider");
  });

  test("selects the configured provider-docker RuntimeProvider", async () => {
    const provider = await runWithRegistry(
      "docker",
      Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select()),
    );

    expect(provider.id).toBe("docker");
    expect(provider.displayName).toBe("Docker Runtime Provider");
  });

  test("selects the provider encoded in an AppPlan over the configured default", async () => {
    const provider = await runWithRegistry(
      "lando",
      Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select(dockerAppPlan)),
    );

    expect(provider.id).toBe("docker");
    expect(provider.displayName).toBe("Docker Runtime Provider");
  });

  test("fails with NoProviderInstalledError for missing providers", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select()).pipe(
        Effect.provide(registryLayer("missing")),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(NoProviderInstalledError);
      }
    }
  });

  test("selects the active provider with its capabilities", async () => {
    const { capabilities } = await runWithRegistry(
      "lando",
      Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select()),
    );

    expect(capabilities.serviceExec).toBe(true);
    expect(capabilities.composeSpec).toBe("native");
    expect(capabilities.composeKnobs?.supported).toContain("restart");
  });

  test("lists provider ids from PluginRegistry contributions", async () => {
    const providers = await runWithRegistry(
      "lando",
      Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.list),
    );

    expect(providers.map(String)).toEqual(["lando", "docker", "podman"]);
  });
});
