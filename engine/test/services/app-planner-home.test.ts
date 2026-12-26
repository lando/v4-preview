import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  LandofileShape,
  PortablePath,
  ServiceName,
  landoServiceHomeStoreName as homeStoreName,
} from "@lando/sdk/schema";
import { PathsService, PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { serviceFeatureBuildSteps } from "../../src/planner/extensions.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import {
  HOST_GATEWAY_TARGET,
  HOST_INTERNAL_ALIAS,
  HOST_IP_ENV_KEY,
} from "../../src/subsystems/networking.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { runNotice } from "../operations/volume-transition-support.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const capabilities = {
  ...TestRuntimeProvider.capabilities,
  artifactBuild: true,
};

const planEffect = (appRoot: string, landofile: LandofileShape, providerCapabilities = capabilities) => {
  const planner = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        PluginRegistryLayer.layer,
        BunFileSystem.layer,
        Layer.succeed(
          PathsService,
          makeLandoPaths({
            platform: "linux",
            home: appRoot,
            env: {},
            userCacheRoot: join(appRoot, "cache"),
          }),
        ),
      ),
    ),
  );
  return planWithCapabilities(literalTestLandofile(landofile, appRoot), providerCapabilities).pipe(
    Effect.provide(planner),
  );
};

const withAppRoot = async <T>(run: (appRoot: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-home-"));
  const appRoot = join(root, "app");
  await mkdir(appRoot, { recursive: true });
  try {
    return await run(appRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const plan = (appRoot: string, landofile: LandofileShape, providerCapabilities = capabilities) =>
  Effect.runPromise(planEffect(appRoot, landofile, providerCapabilities));

const planFailure = async (appRoot: string, landofile: LandofileShape) => {
  const exit = await Effect.runPromiseExit(planEffect(appRoot, landofile));
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected failure");
  return Option.getOrThrow(Cause.findErrorOption(exit.cause));
};

const landofile = (services: Record<string, unknown>): LandofileShape =>
  Schema.decodeUnknownSync(LandofileShape)({ name: "home-app", runtime: 4, services });

const digest = `sha256:${"a".repeat(64)}`;

const backendFor = (type: string) => (type.startsWith("varnish") ? { backend: "origin" } : {});
const backendService = (type: string) => (type.startsWith("varnish") ? { origin: { type: "nginx" } } : {});

describe("AppPlanner home persistence and host reachability", () => {
  test.each(["elasticsearch", "elasticsearch:8"])("prepares the %s catalog home", async (type) => {
    await withAppRoot(async (appRoot) => {
      const result = await plan(appRoot, landofile({ search: { type } }));
      const search = result.services[ServiceName.make("search")];
      expect(search?.home).toEqual({
        state: "persisted",
        target: "/usr/share/elasticsearch",
        store: homeStoreName(result.slug, "search", "elasticsearch"),
        user: "elasticsearch",
      });
      expect(
        search?.mounts.find(
          (mount) => mount.type === "volume" && mount.target === "/usr/share/elasticsearch",
        ),
      ).toMatchObject({
        initialization: { owner: "user", user: "elasticsearch", mode: 0o755 },
      });
      expect(
        serviceFeatureBuildSteps(search?.extensions ?? {}).filter((step) => step.phase === "build"),
      ).toEqual([]);
    });
  });
  test.each([
    ["mssql", "/home/mssql", "mssql"],
    ["mssql:2019", "/home/mssql", "mssql"],
    ["mssql:2022", "/home/mssql", "mssql"],
    ["solr", "/home/solr", "solr"],
    ["solr:9", "/home/solr", "solr"],
  ] as const)("prepares the %s passwd home separately from its data store", async (type, target, user) => {
    await withAppRoot(async (appRoot) => {
      const result = await plan(appRoot, landofile({ web: { type } }));
      const web = result.services[ServiceName.make("web")];
      expect(web?.home).toMatchObject({ state: "persisted", target, user });
      expect(web?.mounts.find((mount) => mount.type === "volume" && mount.target === target)).toMatchObject({
        initialization: { owner: "user", user, mode: 0o755 },
      });
      expect(
        serviceFeatureBuildSteps(web?.extensions ?? {}).filter((step) => step.phase === "build"),
      ).toEqual([]);
      expect(
        web?.mounts.some((mount) => mount.target === (user === "mssql" ? "/var/opt/mssql" : "/var/solr")),
      ).toBe(true);
    });
  });
  test.each(["varnish", "varnish:6", "varnish:7"])(
    "persists %s as its final planned root user",
    async (type) => {
      await withAppRoot(async (appRoot) => {
        const result = await plan(
          appRoot,
          landofile({
            web: { type, backend: "appserver", tls: { cert: false } },
            appserver: { type: "nginx" },
          }),
        );
        const web = result.services[ServiceName.make("web")];
        expect(web?.user).toBe("root");
        expect(web?.home).toMatchObject({ state: "persisted", target: "/root", user: "root" });
        const homeMount = web?.mounts.find((mount) => mount.type === "volume" && mount.target === "/root");
        expect(homeMount).toBeDefined();
        expect(homeMount?.type === "volume" ? homeMount.initialization : undefined).toBeUndefined();
      });
    },
  );
  test.each(["varnish", "varnish:7"])(
    "does not persist %s's nonexistent home for an authored varnish user",
    async (type) => {
      await withAppRoot(async (appRoot) => {
        const result = await plan(
          appRoot,
          landofile({
            web: { type, user: "varnish", backend: "appserver", tls: { cert: false } },
            appserver: { type: "nginx" },
          }),
        );
        const web = result.services[ServiceName.make("web")];
        expect(web?.user).toBe("varnish");
        expect(web?.home).toEqual({ state: "unknown", reason: "undeclared-user", user: "varnish" });
        expect(web?.mounts.some((mount) => mount.target === "/nonexistent")).toBe(false);
        expect(
          serviceFeatureBuildSteps(web?.extensions ?? {}).filter((step) => step.phase === "build"),
        ).toEqual([]);
      });
    },
  );
  test("prepares a catalog home selected implicitly by defaultUser", async () => {
    await withAppRoot(async (appRoot) => {
      const registry = Layer.effect(
        PluginRegistry,
        Effect.gen(function* () {
          const base = yield* PluginRegistry;
          return PluginRegistry.of({
            ...base,
            loadServiceType: (id) =>
              base.loadServiceType(id).pipe(
                Effect.map((type) =>
                  id === "node:22"
                    ? {
                        ...type,
                        identity: {
                          defaultUser: "node",
                          homes: { node: "/home/node" },
                          preparedHomes: ["node"],
                        },
                      }
                    : type,
                ),
              ),
          });
        }),
      ).pipe(Layer.provide(PluginRegistryLayer.layer));
      const result = await Effect.runPromise(
        planWithCapabilities(
          literalTestLandofile(landofile({ web: { type: "node:22" } }), appRoot),
          capabilities,
        ).pipe(
          Effect.provide(
            AppPlannerLayer.layer.pipe(
              Layer.provide(Layer.mergeAll(registry, BunFileSystem.layer, pathsServiceLayer())),
            ),
          ),
        ),
      );
      const web = result.services[ServiceName.make("web")];
      expect(web?.home).toMatchObject({ state: "persisted", user: "node", target: "/home/node" });
      expect(
        web?.mounts.find((mount) => mount.type === "volume" && mount.target === "/home/node"),
      ).toMatchObject({
        initialization: { owner: "user", user: "node", mode: 0o755 },
      });
    });
  });
  test.each([
    [{ type: "php:8.3", user: "www-data" }, "/var/www", "www-data", true],
    [{ type: "php:8.3" }, "/root", "root", false],
    [{ type: "php:8.3", user: "root" }, "/root", "root", false],
    [{ type: "node:22", user: "node" }, "/home/node", "node", false],
  ] as const)(
    "persists %j with only the required home preparation",
    async (service, target, user, prepared) => {
      await withAppRoot(async (appRoot) => {
        const result = await plan(appRoot, landofile({ web: service }));
        const web = result.services[ServiceName.make("web")];
        const store = homeStoreName(result.slug, "web", user);
        expect(web?.home).toEqual({ state: "persisted", target, store, user });
        expect(result.stores).toContainEqual({ name: store, scope: "service", kind: "data" });
        const mount = web?.mounts.find((entry) => entry.type === "volume" && entry.target === target);
        if (prepared) {
          expect(mount).toMatchObject({
            initialization: { owner: "user", user, mode: 0o755 },
          });
        } else {
          expect(mount?.type === "volume" ? mount.initialization : undefined).toBeUndefined();
        }
      });
    },
  );

  test.each([
    { home: false },
    { storage: [{ store: "authored", target: "/var/www" }] },
    { mounts: [".:/var/www"] },
    { appMount: "/var/www" },
    { tmpfs: ["/var/www:rw"] },
  ])("does not prepare a PHP home when persistence is declined or authored: %j", async (overrides) => {
    await withAppRoot(async (appRoot) => {
      const result = await plan(
        appRoot,
        landofile({ web: { type: "php:8.3", user: "www-data", ...overrides } }),
      );
      const web = result.services[ServiceName.make("web")];
      expect(web?.home?.state).toBe(overrides.home === false ? "disabled" : "authored");
      const mount = web?.mounts.find((entry) => entry.type === "volume" && entry.target === "/var/www");
      expect(mount?.type === "volume" ? mount.initialization : undefined).toBeUndefined();
    });
  });

  test("a feature-seeded cache and prepared home do not require an artifact build", async () => {
    await withAppRoot(async (appRoot) => {
      const result = await plan(
        appRoot,
        landofile({ web: { type: "node:22" }, search: { type: "solr:9" } }),
        {
          ...capabilities,
          artifactBuild: false,
        },
      );
      const web = result.services[ServiceName.make("web")];
      const search = result.services[ServiceName.make("search")];
      expect(
        serviceFeatureBuildSteps(web?.extensions ?? {}).filter((step) => step.phase === "build"),
      ).toEqual([]);
      expect(
        serviceFeatureBuildSteps(search?.extensions ?? {}).filter((step) => step.phase === "build"),
      ).toEqual([]);
      expect(
        web?.mounts.find((mount) => mount.type === "volume" && mount.target === "/var/lib/lando/node-cache"),
      ).toMatchObject({ initialization: { owner: "each-writer" } });
      expect(
        search?.mounts.find((mount) => mount.type === "volume" && mount.target === "/home/solr"),
      ).toMatchObject({ initialization: { owner: "user", user: "solr", mode: 0o755 } });
    });
  });

  test("allows prepared-home planning on a stock unbuilt type when the provider cannot build artifacts", async () => {
    await withAppRoot(async (appRoot) => {
      const result = await plan(appRoot, landofile({ search: { type: "elasticsearch:8" } }), {
        ...capabilities,
        artifactBuild: false,
      });
      const search = result.services[ServiceName.make("search")];
      expect(search?.artifact?.kind).toBe("ref");
      expect(
        search?.mounts.find(
          (mount) => mount.type === "volume" && mount.target === "/usr/share/elasticsearch",
        ),
      ).toMatchObject({ initialization: { owner: "user", user: "elasticsearch", mode: 0o755 } });
    });
  });

  test("Given a catalog type and planned user, When planned, Then one service-scoped home store is created", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(appRoot, landofile({ web: { type: "node:22", user: "node" } }));
      const web = appPlan.services[ServiceName.make("web")];
      const store = homeStoreName(appPlan.slug, "web", "node");
      const homeMount = {
        origin: "derived" as const,
        type: "volume" as const,
        store,
        target: PortablePath.make("/home/node"),
        readOnly: false,
      };
      expect(web?.mounts).toContainEqual(homeMount);
      expect(web?.mounts.filter((mount) => mount.type === "volume" && mount.store === store)).toHaveLength(1);
      expect(appPlan.stores).toContainEqual({ name: store, scope: "service", kind: "data" });
    });
  });

  test("Given authored storage spelled with a trailing slash at the catalog home, When planned, Then the authored store is kept and no home store is stacked", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({
          web: {
            type: "node:22",
            user: "node",
            storage: [{ store: "keep-home", target: "/home/node/" }],
          },
        }),
      );
      const web = appPlan.services[ServiceName.make("web")];
      const homeTarget = PortablePath.make("/home/node");
      expect(web?.mounts).toContainEqual({
        type: "volume",
        store: "keep-home",
        target: homeTarget,
        origin: "authored",
        readOnly: false,
      });
      expect(web?.mounts.filter((mount) => mount.target === homeTarget)).toHaveLength(1);
      expect(appPlan.stores.some((entry) => entry.name === homeStoreName(appPlan.slug, "web", "node"))).toBe(
        false,
      );
    });
  });

  test("Given a previous generated home store, When authored as storage, Then its exact runtime name is preserved", async () => {
    await withAppRoot(async (appRoot) => {
      const previous = await plan(appRoot, landofile({ web: { type: "node:22", user: "node" } }));
      const home = previous.services[ServiceName.make("web")]?.home;
      if (home?.state !== "persisted") throw new Error("Expected a persisted home");
      const next = await plan(
        appRoot,
        landofile({
          web: {
            type: "node:22",
            image: "custom/node:latest",
            appMount: false,
            storage: [{ store: home.store, target: home.target }],
          },
        }),
      );
      expect(next.services[ServiceName.make("web")]?.mounts).toEqual([
        {
          type: "volume",
          origin: "authored",
          store: home.store,
          target: PortablePath.make(home.target),
          readOnly: false,
        },
        expect.objectContaining({
          type: "bind",
          origin: "derived",
          target: "/etc/lando/certs/lando-local-ca.pem",
        }),
      ]);
      expect(next.stores).toEqual([{ name: home.store, scope: "service", kind: "data" }]);
    });
  });

  test("Given a versioned catalog type, When planned, Then the pinned artifact tag does not look like a custom image", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(appRoot, landofile({ db: { type: "mariadb:11.4" } }));
      const db = appPlan.services[ServiceName.make("db")];
      const store = homeStoreName(appPlan.slug, "db", "root");
      expect(db?.mounts).toContainEqual({
        type: "volume",
        store,
        target: PortablePath.make("/root"),
        origin: "derived",
        readOnly: false,
      });
      expect(db?.mounts.filter((mount) => mount.type === "volume" && mount.store === store)).toHaveLength(1);
      expect(appPlan.stores).toContainEqual({ name: store, scope: "service", kind: "data" });
    });
  });

  test.each([
    ["mariadb", "mariadb:latest"],
    ["mariadb:11.4", "mariadb:11.8"],
    ["mariadb", "docker.io/library/mariadb:10.3"],
    ["mariadb", `mariadb@${digest}`],
    ["mariadb:11.4", `mariadb:11.8@${digest}`],
    ["valkey", "valkey/valkey:7"],
    ["nginx", "nginx:1.27"],
    ["varnish:7", "varnish:6.0"],
  ])(
    "Given type %s on its own repository as %s, When planned, Then the home volume stays",
    async (type, image) => {
      await withAppRoot(async (appRoot) => {
        const services = { db: { type, ...backendFor(type) }, ...backendService(type) };
        const before = await plan(appRoot, landofile(services));
        const after = await plan(appRoot, landofile({ ...services, db: { ...services.db, image } }));
        const name = ServiceName.make("db");
        const home = {
          state: "persisted",
          target: "/root",
          store: homeStoreName(after.slug, "db", "root"),
          user: "root",
        } as const;
        expect(before.services[name]?.home).toEqual(home);
        expect(after.services[name]?.home).toEqual(home);
        expect(await runNotice(before, after)).toEqual([]);
      });
    },
  );

  test("Given a node service pinned to another node tag, When planned as node, Then /home/node stays", async () => {
    await withAppRoot(async (appRoot) => {
      const web = { type: "node:22", user: "node" };
      const before = await plan(appRoot, landofile({ web }));
      const after = await plan(appRoot, landofile({ web: { ...web, image: "node:22-alpine" } }));
      expect(after.services[ServiceName.make("web")]?.home).toMatchObject({ target: "/home/node" });
      expect(await runNotice(before, after)).toEqual([]);
    });
  });

  test.each([
    ["another repository", { type: "mariadb", image: "bitnami/mariadb:11.4" }],
    ["a mirror host", { type: "mariadb:11.4", image: "ghcr.io/library/mariadb:11.4" }],
    ["a Dockerfile build", { type: "mariadb:11.4", build: { context: "." } }],
    // Alpine and Debian builds of php disagree on this account's home.
    ["a prepared account", { type: "php:8.3", image: "php:8.3-cli-alpine", user: "www-data" }],
    ["a repository whose accounts move", { type: "apache", image: "httpd:2.4", user: "www-data" }],
    // The home is the install directory, so an old volume would hide the new version's files.
    ["an account the image runs as", { type: "opensearch", image: "opensearchproject/opensearch:3" }],
    [
      "that account named by the author",
      { type: "opensearch", image: "opensearchproject/opensearch:3", user: "opensearch" },
    ],
  ])("Given %s, When planned, Then the home stays custom", async (_label, service) => {
    await withAppRoot(async (appRoot) => {
      const result = await plan(appRoot, landofile({ app: service }));
      expect(result.services[ServiceName.make("app")]?.home).toMatchObject({
        state: "unknown",
        reason: "custom-image",
      });
    });
  });

  test("Given home.path on an official image, When its tag changes, Then the authored path keeps its volume", async () => {
    await withAppRoot(async (appRoot) => {
      const db = { type: "mariadb:11.4", home: { path: "/chosen" } };
      const before = await plan(appRoot, landofile({ db }));
      const after = await plan(appRoot, landofile({ db: { ...db, image: "mariadb:latest" } }));
      expect(after.services[ServiceName.make("db")]?.home).toEqual({
        state: "persisted",
        target: "/chosen",
        store: homeStoreName(after.slug, "db", "root"),
        user: "root",
      });
      expect(await runNotice(before, after)).toEqual([]);
    });
  });

  test("Given a compose image without a home path, When planned, Then the home is unknown without a generated store", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({ web: { type: "compose", image: "traefik/whoami:v1.10" } }),
      );
      expect(appPlan.services[ServiceName.make("web")]?.home).toEqual({
        state: "unknown",
        reason: "custom-image",
      });
      expect(appPlan.stores.some((entry) => entry.name.startsWith(`lando-${appPlan.slug}-web-home`))).toBe(
        false,
      );
    });
  });

  test("Given an explicit home.path on a custom image, When planned, Then that destination is the generated store", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({
          web: { type: "compose", image: "traefik/whoami:v1.10", home: { path: "/home/whoami" } },
        }),
      );
      const web = appPlan.services[ServiceName.make("web")];
      const store = homeStoreName(appPlan.slug, "web");
      expect(web?.mounts).toContainEqual({
        type: "volume",
        store,
        target: PortablePath.make("/home/whoami"),
        origin: "derived",
        readOnly: false,
      });
      expect(web?.mounts.filter((mount) => mount.type === "volume" && mount.store === store)).toHaveLength(1);
    });
  });

  test("Given apache running as www-data, When planned, Then one home store targets /home/www-data", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(appRoot, landofile({ web: { type: "apache", user: "www-data" } }));
      const web = appPlan.services[ServiceName.make("web")];
      const store = homeStoreName(appPlan.slug, "web", "www-data");
      expect(
        web?.mounts.filter((mount) => mount.type === "volume").filter((mount) => mount.store === store),
      ).toEqual([
        {
          type: "volume",
          store,
          target: PortablePath.make("/home/www-data"),
          readOnly: false,
          origin: "derived",
        },
      ]);
      expect(appPlan.stores.filter((entry) => entry.name === store)).toEqual([
        { name: store, scope: "service", kind: "data" },
      ]);
    });
  });

  test.each([
    { type: "compose", image: "traefik/whoami:v1.10" },
    { type: "compose", image: "example/custom:1", home: {} },
    { type: "apache", user: "lando-nonexistent" },
    { type: "apache", image: "example/custom-httpd:1", user: "www-data" },
    { type: "compose", build: { context: "." } },
    { type: "nginx", user: "nginx" },
    { type: "static", user: "nobody" },
  ])(
    "Given an unknown home for %j, When planned, Then neither plan contains a home store",
    async (service) => {
      await withAppRoot(async (appRoot) => {
        const appPlan = await plan(appRoot, landofile({ web: service }), {
          ...capabilities,
          artifactBuild: true,
        });
        expect(appPlan.services[ServiceName.make("web")]?.home?.state).toBe("unknown");
        expect(appPlan.stores.some((entry) => entry.name.startsWith(`lando-${appPlan.slug}-web-home`))).toBe(
          false,
        );
      });
    },
  );

  test("Given an explicit home.path that is the filesystem root, When planned, Then LandofileValidationError is raised before provider action", async () => {
    await withAppRoot(async (appRoot) => {
      const failure = await planFailure(
        appRoot,
        landofile({
          web: { type: "compose", image: "traefik/whoami:v1.10", home: { path: "/" } },
        }),
      );
      expect(failure).toBeInstanceOf(LandofileValidationError);
      expect(failure).toMatchObject({
        _tag: "LandofileValidationError",
        issues: [{ path: ["services", "web", "home", "path"] }],
      });
      expect(String((failure as LandofileValidationError).message)).toContain(
        "cannot mount over the filesystem root",
      );
    });
  });

  test("Given an explicit home.path that resolves to root, When planned, Then LandofileValidationError is raised", async () => {
    await withAppRoot(async (appRoot) => {
      const failure = await planFailure(
        appRoot,
        landofile({
          web: { type: "compose", image: "traefik/whoami:v1.10", home: { path: "/data/.." } },
        }),
      );
      expect(failure).toBeInstanceOf(LandofileValidationError);
      expect(failure).toMatchObject({
        _tag: "LandofileValidationError",
        issues: [{ path: ["services", "web", "home", "path"] }],
      });
    });
  });

  test("Given emulated host reachability, When planned, Then the alias and LANDO_HOST_IP are realized", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(appRoot, landofile({ web: { type: "node:22", user: "node" } }));
      const web = appPlan.services[ServiceName.make("web")];
      expect(web?.environment[HOST_IP_ENV_KEY]).toBe(HOST_INTERNAL_ALIAS);
      expect(web?.hostAliases).toContainEqual({ hostname: HOST_INTERNAL_ALIAS, ip: HOST_GATEWAY_TARGET });
    });
  });

  test("Given a provider that cannot reach the host, When planned, Then neither alias nor LANDO_HOST_IP exist", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(appRoot, landofile({ web: { type: "node:22", user: "node" } }), {
        ...capabilities,
        hostReachability: "none",
      });
      const web = appPlan.services[ServiceName.make("web")];
      expect(HOST_IP_ENV_KEY in (web?.environment ?? {})).toBe(false);
      expect(web?.hostAliases.some((alias) => alias.hostname === HOST_INTERNAL_ALIAS)).toBe(false);
    });
  });
});
