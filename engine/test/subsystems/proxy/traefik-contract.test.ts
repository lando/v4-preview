import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTraefikRouterService } from "@lando/proxy-traefik";
import { AppId, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { runRouterServiceContractSuite } from "@lando/sdk/test";
import { Effect } from "effect";
import * as BunFileSystem from "../../../src/services/file-system.ts";
import {
  makeRouterStateStore,
  observeRouterTlsPeer,
  routerCertificateAuthority,
} from "./router-state-fixture.ts";
import { makeTraefikApiFixture } from "./traefik-api-fixture.ts";

test("bundled Traefik satisfies the RouterService contract suite", async () => {
  const files = new Map<string, string>();
  const runtime = makeTraefikApiFixture(
    {
      readDir: (path) =>
        Effect.sync(() =>
          [...files.keys()]
            .filter((file) => file.startsWith(`${path}/`))
            .map((file) => file.slice(path.length + 1)),
        ),
      readText: (path) => Effect.sync(() => files.get(path) ?? ""),
    },
    "/lando/global/proxy-traefik/dynamic",
  );
  const service = makeTraefikRouterService({
    stateStore: makeRouterStateStore(),
    readTraefikState: () => Effect.succeed("running"),
    httpClient: runtime.httpClient,
    probeBind: () => Effect.succeed({ kind: "success" }),
    certificateAuthority: routerCertificateAuthority,
    observeTlsPeer: observeRouterTlsPeer,
    fileSystem: {
      mkdir: () => Effect.void,
      exists: (path) =>
        Effect.succeed(files.has(path) || path.endsWith("/dynamic") || path.endsWith("/certs")),
      readDir: (path) =>
        Effect.succeed(
          [...files.keys()]
            .filter((file) => file.startsWith(`${path}/`))
            .map((file) => file.slice(path.length + 1)),
        ),
      readText: (path) => Effect.succeed(files.get(path) ?? ""),
      writeAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      writeSecretAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      remove: (path) => Effect.sync(() => void files.delete(path)),
    },
    paths: { platform: "linux", globalAppRoot: "/lando/global" },
    probeForward: () => Effect.succeed({ kind: "success" }),
    globalApp: {
      ownedPublishPorts: runtime.ownedPublishPorts,
      ensureRunning: () =>
        Effect.succeed([
          {
            name: "traefik",
            state: "running",
            endpoints: ["http://127.0.0.1:38080", "https://127.0.0.1:38443"],
          },
        ]),
    },
  });

  await Effect.runPromise(
    runRouterServiceContractSuite({
      service,
      readRoutes: service.readAppliedRoutes,
    }),
  );

  expect([...files.keys()]).toEqual(["/lando/global/proxy-traefik/dynamic/.lando-port-acquisition.json"]);
  // Two schemes for the `both` route plus the HTTPS route and its HTTP upgrade companion.
  expect(runtime.snapshots.some(({ routers }) => routers.length === 4)).toBe(true);
  expect(runtime.snapshots.at(-1)?.routers).toHaveLength(2);
});

test("real filesystem status sees configured routing and stop removes route and certificate artifacts", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-proxy-lifecycle-"));
  try {
    const certificateAuthority = routerCertificateAuthority;
    const fileSystem = await Effect.runPromise(FileSystem.pipe(Effect.provide(BunFileSystem.layer)));
    const proxyFileSystem = {
      mkdir: fileSystem.mkdir,
      exists: fileSystem.exists,
      readDir: fileSystem.readDir,
      readText: fileSystem.readText,
      writeAtomic: fileSystem.writeAtomic,
      writeSecretAtomic: fileSystem.writeAtomic,
      remove: fileSystem.remove,
    };
    const runtime = makeTraefikApiFixture(proxyFileSystem, join(root, "proxy-traefik", "dynamic"));
    const service = makeTraefikRouterService({
      stateStore: makeRouterStateStore(),
      readTraefikState: () => Effect.succeed("running"),
      httpClient: runtime.httpClient,
      probeBind: () => Effect.succeed({ kind: "success" }),
      certificateAuthority,
      observeTlsPeer: observeRouterTlsPeer,
      fileSystem: proxyFileSystem,
      paths: { platform: "linux", globalAppRoot: root },
      probeForward: () => Effect.succeed({ kind: "success" }),
      globalApp: {
        ownedPublishPorts: runtime.ownedPublishPorts,
        ensureRunning: () =>
          Effect.succeed([
            {
              name: "traefik",
              state: "running",
              endpoints: ["http://127.0.0.1:38080", "https://127.0.0.1:38443"],
            },
          ]),
      },
    });
    const owner = {
      id: AppId.make("real-filesystem"),
      kind: "user" as const,
      ownerKey: appIdentityKey("owner", "/apps/real-filesystem"),
    };
    await Effect.runPromise(Effect.scoped(service.setup({ defaultDomain: "lndo.site" })));
    await Effect.runPromise(
      service.applyRoutes(
        [
          {
            hostname: "real-filesystem.lndo.site",
            priority: 2,
            scheme: "https",
            service: ServiceName.make("web"),
            backend: { service: ServiceName.make("web"), protocol: "http", port: 8080 },
          },
        ],
        owner,
      ),
    );

    // When
    const fresh = makeTraefikRouterService({
      stateStore: makeRouterStateStore(),
      readTraefikState: () => Effect.succeed("running"),
      certificateAuthority,
      fileSystem: proxyFileSystem,
      paths: { platform: "linux", globalAppRoot: root },
      globalApp: { ensureRunning: () => Effect.succeed([]) },
    });
    const status = await Effect.runPromise(fresh.status);
    await Effect.runPromise(service.stop);

    // Then
    expect(status.state).toBe("running");
    expect(status.configuredApps).toEqual([owner.id]);
    const dynamic = join(root, "proxy-traefik", "dynamic");
    expect(
      await fileSystem.exists(join(dynamic, `routes-${owner.ownerKey}.yml`)).pipe(Effect.runPromise),
    ).toBe(false);
    expect(await fileSystem.exists(join(dynamic, "tls-default.yml")).pipe(Effect.runPromise)).toBe(false);
    expect(
      await fileSystem.exists(join(dynamic, "certs", `${owner.ownerKey}.crt`)).pipe(Effect.runPromise),
    ).toBe(false);
    expect(
      await fileSystem.exists(join(dynamic, "certs", `${owner.ownerKey}.key`)).pipe(Effect.runPromise),
    ).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
