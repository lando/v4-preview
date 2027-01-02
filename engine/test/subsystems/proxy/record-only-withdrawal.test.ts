import { expect, test } from "bun:test";
import { win32 } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { appCertificateFiles, layer as traefikLayer } from "@lando/proxy-traefik";
import { GlobalAppError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, appIdentityKey } from "@lando/sdk/schema";
import { FileSystem, GlobalAppService, PathsService, RouterService, StateStore } from "@lando/sdk/services";
import { makeTestRouterService } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { makeGlobalAppServiceForRoot } from "../../../src/global-app/service.ts";
import { withdrawOwnerRoutes } from "../../../src/lifecycle/route-withdrawal.ts";
import { CertificateAuthorityResolver } from "../../../src/plugins/certificate-authority-resolver.ts";
import * as Events from "../../../src/services/event-service.ts";
import * as BunFileSystem from "../../../src/services/file-system.ts";
import {
  RouterServiceRegistry,
  layerSelected,
  makeRouterServiceRegistry,
} from "../../../src/subsystems/proxy/registry.ts";
import { makeTestStateStore } from "../../../src/testing/state-store.ts";
import { makeRouterStateStore } from "./router-state-fixture.ts";

const paths = makeLandoPaths({ platform: "win32", userDataRoot: "C:\\lando-test", env: {} });
const owner = { id: AppId.make("demo"), ownerKey: appIdentityKey("owner", "C:\\apps\\demo") };
const proxyPaths = { platform: "win32", globalAppRoot: paths.globalAppRoot } as const;
const yaml = win32.join(paths.globalAppRoot, "proxy-traefik", "dynamic", `routes-${owner.ownerKey}.yml`);
const sibling = win32.join(win32.dirname(yaml), `routes-${appIdentityKey("owner", "C:\\apps\\other")}.yml`);
const { cert, key } = appCertificateFiles(proxyPaths, owner);
const failure = new GlobalAppError({
  message: "Replacement runtime must not reload.",
  remediation: "Do not touch the runtime in record-only mode.",
  operation: "restartRunningService",
});

const fixture = (configured: string, installOrdinaryOnly: boolean) => {
  const files = new Map([
    [yaml, '# lando-route-file: {"version":1,"app":"demo"}\nhttp:\n'],
    [sibling, '# lando-route-file: {"version":1,"app":"other"}\nhttp:\n'],
    [cert, "prior leaf certificate"],
    [key, "prior leaf key"],
  ]);
  const runtimeCalls: string[] = [];
  const replacementRuntime = (operation: string) =>
    Effect.sync(() => void runtimeCalls.push(operation)).pipe(Effect.andThen(Effect.fail(failure)));
  const fileSystem = Layer.effect(
    FileSystem,
    Effect.map(FileSystem, (fs) => ({
      ...fs,
      exists: (path) => Effect.sync(() => files.has(path)),
      readText: (path) => Effect.sync(() => files.get(path) ?? ""),
      remove: (path) => Effect.sync(() => void files.delete(path)),
    })),
  ).pipe(Layer.provide(BunFileSystem.layer));
  const globalApp = Layer.effect(
    GlobalAppService,
    Effect.map(FileSystem, (fs) => ({
      ...makeGlobalAppServiceForRoot(Effect.succeed(AbsolutePath.make(paths.globalAppRoot)), fs),
      restartRunningService: (service) => replacementRuntime(`restart:${service}`),
      reconcileAppNetworks: (service) => replacementRuntime(`networks:${service}`),
    })),
  ).pipe(Layer.provide(fileSystem));
  const { removeRouteFiles: _removeRouteFiles, ...ordinaryOnly } = makeTestRouterService();
  const registry = makeRouterServiceRegistry({
    registrations: [
      {
        id: "traefik",
        layer: traefikLayer(makeRouterStateStore()).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("no HTTP")),
            ),
          ),
        ),
      },
      ...(installOrdinaryOnly
        ? [
            {
              id: "ordinary-only",
              layer: Layer.succeed(RouterService, {
                ...ordinaryOnly,
                id: "ordinary-only",
                removeRoutes: () => Effect.sync(() => void runtimeCalls.push("ordinary-only:remove")),
              }),
            },
          ]
        : []),
    ],
    configured: Effect.succeed(configured),
    platform: "win32",
  });
  const router = Layer.fresh(layerSelected).pipe(
    Layer.provide(
      Layer.mergeAll(
        fileSystem,
        globalApp,
        Layer.succeed(RouterServiceRegistry, registry),
        Layer.succeed(PathsService, paths),
        Layer.succeed(StateStore, makeTestStateStore().service),
        Layer.succeed(PrivateFileAccessService, {
          enforce: async () => undefined,
          verify: async () => undefined,
        }),
        Layer.succeed(CertificateAuthorityResolver, {
          resolve: Effect.die("Route withdrawal must not need a CA."),
        }),
      ),
    ),
  );
  return { files, router, runtimeCalls };
};

test.each([
  { configured: "traefik", installOrdinaryOnly: false, outcome: "withdrawn" },
  { configured: "missing", installOrdinaryOnly: false, outcome: "withdrawn" },
  { configured: "missing", installOrdinaryOnly: true, outcome: "skipped" },
  { configured: "ordinary-only", installOrdinaryOnly: true, outcome: "refused" },
] as const)(
  "Windows record-only withdrawal with $configured configured is $outcome without native access",
  async ({ configured, installOrdinaryOnly, outcome }) => {
    const { files, router, runtimeCalls } = fixture(configured, installOrdinaryOnly);
    const before = [...files];
    const result = await Effect.runPromise(
      withdrawOwnerRoutes(owner, "routes-only").pipe(
        Effect.provide(router),
        Effect.provide(Events.layer),
        Effect.result,
      ),
    );

    expect(runtimeCalls).toEqual([]);
    if (outcome === "refused") {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProxyError", proxyId: "ordinary-only" },
      });
      expect([...files]).toEqual(before);
    } else {
      expect(result).toMatchObject({ _tag: "Success", success: { kind: outcome } });
      expect([...files]).toEqual(before.filter(([path]) => path === sibling));
    }
  },
);
