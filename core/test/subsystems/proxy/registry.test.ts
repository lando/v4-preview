import { describe, expect, test } from "bun:test";
import {
  CertificateAuthorityResolver,
  type CertificateAuthorityResolverShape,
} from "@lando/engine/plugins/certificate-authority-resolver";
import { unavailableRouterReason } from "@lando/engine/subsystems/proxy/api";
import * as RouterServiceRegistryLayer from "@lando/engine/subsystems/proxy/registry";
import {
  type RouterServiceRegistration,
  RouterServiceRegistry,
  makeRouterServiceRegistry,
} from "@lando/engine/subsystems/proxy/registry";
import { makeLandoPaths } from "@lando/paths";
import { ProxyApplyError, ProxyError } from "@lando/sdk/errors";
import type { LandoPluginContext, LandoPluginModule } from "@lando/sdk/plugins";
import { AppId, GlobalConfig, PluginManifest, appIdentityKey } from "@lando/sdk/schema";
import {
  CertificateAuthority,
  ConfigService,
  ManagedFileService,
  PathsService,
  RouterService,
  type RouterServiceShape,
  StateStore,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Redacted, Result, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { makeTestManagedFileStore } from "../../../src/testing/managed-file.ts";
import { makeTestStateStore } from "../../../src/testing/state-store.ts";
import { provideTestRuntime } from "../../../src/testing/test-runtime.ts";

const service = (id: string): RouterServiceShape =>
  RouterService.of({
    id,
    capabilities: { wildcardHostnames: true, tls: true, pathPrefixes: true },
    setup: () => Effect.void,
    revalidateStartup: Effect.void,
    observeRoutes: () => Effect.succeed({ configuredAuthorities: [], observation: { status: "unknown" } }),
    applyRoutes: (routes, owner) => Effect.succeed({ app: owner.id, appliedRoutes: routes, authorities: [] }),
    removeRoutes: () => Effect.void,
    status: Effect.succeed({ state: "running", authorities: [], configuredApps: [] }),
    stop: Effect.void,
  });

const registration = (
  id: string,
  defaultFor?: RouterServiceRegistration["defaultFor"],
): RouterServiceRegistration => ({
  id,
  layer: Layer.succeed(RouterService, service(id)),
  ...(defaultFor === undefined ? {} : { defaultFor }),
});

const config = Schema.decodeSync(GlobalConfig)({});
const configLayer = Layer.succeed(
  ConfigService,
  ConfigService.of({
    load: Effect.succeed(config),
    get: (key) => Effect.succeed(config[key]),
  }),
);
const pathsLayer = Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", env: {} }));
const managedFileLayer = Layer.succeed(
  ManagedFileService,
  Effect.runSync(makeTestManagedFileStore()).service,
);
const stateStoreLayer = Layer.succeed(StateStore, makeTestStateStore().service);
const privateFileAccessLayer = Layer.succeed(
  PrivateFileAccessService,
  PrivateFileAccessService.of({
    enforce: async () => undefined,
    verify: async () => undefined,
  }),
);
const stubHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
);
const httpClientLayer = Layer.succeed(HttpClient.HttpClient, stubHttpClient);

const proxyModule = (
  id: string,
  layer: RouterServiceRegistration["layer"],
  onContext?: (context: LandoPluginContext) => void,
): LandoPluginModule => ({
  name: "@lando/proxy-test",
  manifest: Schema.decodeSync(PluginManifest)({
    name: "@lando/proxy-test",
    version: "1.0.0",
    api: 4,
    contributes: { routerServices: [{ id, module: "./proxy.ts" }] },
  }),
  routerServices: new Map([
    [
      id,
      {
        make: (context) => {
          onContext?.(context);
          return layer;
        },
      },
    ],
  ]),
});

const runInjectedSelection = (modules: ReadonlyArray<LandoPluginModule>, explicit: string) =>
  Effect.runPromise(
    Effect.flatMap(RouterServiceRegistry, (registry) => registry.select({ explicit })).pipe(
      Effect.provide(
        RouterServiceRegistryLayer.RouterServiceRegistry.layerWith(modules).pipe(
          Layer.provide(
            Layer.mergeAll(
              configLayer,
              pathsLayer,
              managedFileLayer,
              stateStoreLayer,
              privateFileAccessLayer,
              httpClientLayer,
            ),
          ),
        ),
      ),
      Effect.result,
    ),
  );

const buildSelectedProxy = (
  registry: Context.Service.Shape<typeof RouterServiceRegistry>,
  resolver: CertificateAuthorityResolverShape,
) =>
  Effect.scoped(
    Effect.map(
      Layer.build(
        RouterServiceRegistryLayer.layerSelected.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RouterServiceRegistry, RouterServiceRegistry.of(registry)),
              stateStoreLayer,
              Layer.succeed(CertificateAuthorityResolver, CertificateAuthorityResolver.of(resolver)),
              Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp/proxy-registry-test" })),
              provideTestRuntime({ bootstrap: "global" }),
            ),
          ),
        ),
      ),
      (context) => Context.get(context, RouterService),
    ),
  );

describe("RouterService registry selection", () => {
  test("resolves an id from an injected plugin descriptor module", async () => {
    // Given
    const fakeLayer = Layer.succeed(RouterService, service("fake"));
    let owningPluginId: string | undefined;
    let contextHttpClient: unknown;

    // When
    const result = await runInjectedSelection(
      [
        proxyModule("fake", fakeLayer, (context) => {
          owningPluginId = context.id;
          contextHttpClient = context.httpClient;
        }),
      ],
      "fake",
    );

    // Then
    expect(Result.isSuccess(result)).toBe(true);
    expect(owningPluginId).toBe("@lando/proxy-test");
    expect(contextHttpClient).toBeDefined();
    expect(typeof (contextHttpClient as { get?: unknown }).get).toBe("function");
    if (Result.isSuccess(result)) expect(result.success.layer).toBe(fakeLayer);
  });

  test("preserves the typed selection error for an id absent from injected modules", async () => {
    // Given
    const fakeLayer = Layer.succeed(RouterService, service("fake"));

    // When
    const result = await runInjectedSelection([proxyModule("fake", fakeLayer)], "missing");

    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(ProxyError);
      if (!(result.failure instanceof ProxyError)) throw result.failure;
      expect(result.failure.proxyId).toBe("missing");
      expect(result.failure.message).toBe("Router service missing is not installed.");
    }
  });

  test("selects the sole bundled default", async () => {
    const registry = makeRouterServiceRegistry({
      registrations: [registration("traefik")],
      configured: Effect.succeed(undefined),
      platform: "linux",
    });

    const selected = await Effect.runPromise(registry.select());

    expect(selected.id).toBe("traefik");
  });

  test("selects the Linux manifest default for a WSL host", async () => {
    // Given
    const registry = makeRouterServiceRegistry({
      registrations: [
        registration("traefik", { platform: ["linux"] }),
        registration("remote", { platform: ["darwin"] }),
      ],
      configured: Effect.succeed(undefined),
      platform: "wsl",
    });

    // When
    const selected = await Effect.runPromise(registry.select());

    // Then
    expect(selected.id).toBe("traefik");
  });

  test("explicit test contribution overrides a bundled default", async () => {
    const registry = makeRouterServiceRegistry({
      registrations: [registration("traefik", { platform: ["linux"] }), registration("test")],
      configured: Effect.succeed("traefik"),
      platform: "linux",
    });

    const selected = await Effect.runPromise(registry.select({ explicit: "test" }));

    expect(selected.id).toBe("test");
  });

  test("global config wins before manifest defaults", async () => {
    const registry = makeRouterServiceRegistry({
      registrations: [registration("traefik", { platform: ["linux"] }), registration("remote")],
      configured: Effect.succeed("remote"),
      platform: "linux",
    });

    const selected = await Effect.runPromise(registry.select());

    expect(selected.id).toBe("remote");
  });

  test("selected proxy receives a CA that resolves only when the proxy uses it", async () => {
    // Given
    let resolutions = 0;
    const requiringCa = Layer.effect(
      RouterService,
      Effect.map(CertificateAuthority, (authority) => ({
        ...service("needs-ca"),
        applyRoutes: (routes, owner) =>
          authority.issueCert({ cn: "proxy.test", sans: ["proxy.test"] }).pipe(
            Effect.as({ app: owner.id, appliedRoutes: routes, authorities: [] }),
            Effect.mapError(
              (cause) =>
                new ProxyApplyError({
                  message: "proxy CA failed",
                  proxyId: "needs-ca",
                  app: String(owner.id),
                  remediation: "Run lando setup.",
                  cause,
                }),
            ),
          ),
      })),
    );
    const resolver: CertificateAuthorityResolverShape = {
      resolve: Effect.sync(() => {
        resolutions += 1;
        return {
          id: "test-ca",
          setup: () => Effect.succeed({ trustStores: [] }),
          root: Effect.succeed({ certificate: "ca", trusted: true }),
          trustStores: Effect.succeed([]),
          issueCert: () =>
            Effect.succeed({
              certificate: "cert",
              privateKey: Redacted.make("key"),
              root: { certificate: "ca", trusted: true },
            }),
        };
      }),
    };
    const selected = await Effect.runPromise(
      buildSelectedProxy(
        {
          list: Effect.succeed(["needs-ca"]),
          select: () => Effect.succeed({ id: "needs-ca", layer: requiringCa }),
        },
        resolver,
      ),
    );
    expect(resolutions).toBe(0);

    // When
    await Effect.runPromise(
      selected.applyRoutes([], {
        id: AppId.make("demo"),
        kind: "user" as const,
        ownerKey: appIdentityKey("owner", "/apps/demo"),
      }),
    );

    // Then
    expect(resolutions).toBe(1);
  });

  test("unavailable selected proxy builds without resolving a certificate authority", async () => {
    // Given
    let resolutions = 0;
    const resolver: CertificateAuthorityResolverShape = {
      resolve: Effect.sync(() => {
        resolutions += 1;
        return {
          id: "unused-ca",
          setup: () => Effect.succeed({ trustStores: [] }),
          root: Effect.succeed({ certificate: "ca", trusted: true }),
          trustStores: Effect.succeed([]),
          issueCert: () =>
            Effect.succeed({
              certificate: "cert",
              privateKey: Redacted.make("key"),
              root: { certificate: "ca", trusted: true },
            }),
        };
      }),
    };

    // When
    const selected = await Effect.runPromise(
      buildSelectedProxy(
        {
          list: Effect.succeed([]),
          select: () =>
            Effect.fail(
              new ProxyError({
                message: "selection must not run",
                proxyId: "unavailable",
                remediation:
                  "Install or repair the `unavailable` router plugin and ensure `defaultRouterService` points at an installed id.",
              }),
            ),
        },
        resolver,
      ),
    );

    // Then
    expect(selected.id).toBe("unavailable");
    expect(resolutions).toBe(0);
  });

  test.each([
    {
      name: "with other routers installed",
      registrations: [registration("traefik", { platform: ["linux"] })],
      removed: Result.succeed(undefined),
      proxyId: "missing",
    },
    {
      name: "with no routers installed",
      registrations: [],
      removed: undefined,
      proxyId: "unavailable",
    },
  ])("#2138 a missing configured router $name builds an unavailable router", async (row) => {
    // Given: config names a router that no installed plugin contributes.
    const registry = makeRouterServiceRegistry({
      registrations: row.registrations,
      configured: Effect.succeed("missing"),
      platform: "linux",
    });
    const owner = {
      id: AppId.make("demo"),
      kind: "user" as const,
      ownerKey: appIdentityKey("owner", "/apps/demo"),
    };
    const resolver: CertificateAuthorityResolverShape = {
      resolve: Effect.die("An unavailable router must not resolve a certificate authority."),
    };

    // When: the runtime router layer is built and exercised.
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const router = yield* buildSelectedProxy(registry, resolver);
          return {
            id: router.id,
            reason: unavailableRouterReason(router)?.proxyId,
            setup: yield* Effect.scoped(router.setup({ defaultDomain: "lndo.site", router: {} })).pipe(
              Effect.result,
            ),
            apply: yield* router.applyRoutes([], owner).pipe(Effect.result),
            remove: yield* router.removeRoutes(owner).pipe(Effect.result),
            status: (yield* router.status).state,
            observed: (yield* router.observeRoutes(owner, [])).observation.status,
            stop: yield* router.stop.pipe(Effect.result),
          };
        }),
      ),
    );

    // Then: building succeeds; publication fails with the selection reason, and so does withdrawal
    // when no router is installed; observation stays soft.
    expect(result).toEqual({
      id: "unavailable",
      reason: row.proxyId,
      setup: Result.fail(expect.objectContaining({ _tag: "ProxySetupError", proxyId: row.proxyId })),
      apply: Result.fail(
        expect.objectContaining({ _tag: "ProxyApplyError", proxyId: row.proxyId, app: "demo" }),
      ),
      remove:
        row.removed ?? Result.fail(expect.objectContaining({ _tag: "ProxyError", proxyId: row.proxyId })),
      status: "stopped",
      observed: "unknown",
      stop: Result.succeed(undefined),
    });
  });
});
