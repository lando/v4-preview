import { describe, expect, test } from "bun:test";
import { ServiceTypeCollisionError } from "@lando/sdk/errors";
import type { ServiceConfig } from "@lando/sdk/schema";
import type {
  FeatureRef,
  ServiceImageIdentity,
  ServiceType,
  ServiceTypeInput,
  ServiceTypeResolution,
} from "@lando/sdk/services";
import { Cause, Effect, Exit, Option, Schema } from "effect";

import {
  MAX_SERVICE_TYPE_EXTENDS_DEPTH,
  composeExtendedServiceType,
  mergeResolutionOverParent,
} from "../../src/services/extends.ts";

const emptyConfig = (): ServiceConfig => ({}) as ServiceConfig;

const makeType = (
  id: string,
  options: {
    readonly extends?: string;
    readonly base?: "l337" | "lando";
    readonly artifacts?: Record<string, string>;
    readonly identity?: ServiceImageIdentity;
    readonly versions?: ReadonlyArray<string>;
    readonly resolution?: (input: ServiceTypeInput) => ServiceTypeResolution;
    readonly marker?: boolean;
  } = {},
): ServiceType => {
  const base = options.base ?? "lando";
  const type: ServiceType & { privateMarker?: () => unknown } = {
    id,
    name: id,
    base,
    schema: Schema.Unknown,
    ...(options.extends === undefined ? {} : { extends: options.extends }),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.versions === undefined ? {} : { versions: options.versions }),
    resolve: (input: ServiceTypeInput): Effect.Effect<ServiceTypeResolution, never> =>
      Effect.succeed(options.resolution?.(input) ?? { base, normalizedConfig: input.service, features: [] }),
  };
  if (options.marker === true) type.privateMarker = () => ({ marker: id });
  return type;
};

const runInput = (service: ServiceConfig = emptyConfig()): ServiceTypeInput => ({
  appName: "myapp",
  name: "web",
  service,
  appRoot: "/app",
  metadata: { resolvedAt: "2026-01-01T00:00:00.000Z", source: "/app/.lando.yml", runtime: 4 },
});

describe("composeExtendedServiceType", () => {
  test("returns the type unchanged when it declares no extends", async () => {
    const type = makeType("mariadb");
    const composed = await Effect.runPromise(composeExtendedServiceType(type, () => undefined));
    expect(composed).toBe(type);
  });

  test("resolves a child extends parent, merging features and config parent-first", async () => {
    const parent = makeType("mariadb", {
      base: "lando",
      resolution: (input) => ({
        base: "lando",
        normalizedConfig: { ...input.service, bucket: "parentdb" } as ServiceConfig,
        features: [{ id: "lando.storage" }, { id: "lando.env", config: { from: "parent" } }],
      }),
    });
    const child = makeType("drupal-mariadb", {
      extends: "mariadb",
      base: "lando",
      resolution: (input) => ({
        base: "lando",
        normalizedConfig: { ...input.service, user: "drupal" } as ServiceConfig,
        features: [{ id: "lando.env", config: { from: "child" } }, { id: "drupal.settings" }],
      }),
    });
    const lookup = (id: string): ServiceType | undefined => (id === "mariadb" ? parent : undefined);

    const composed = await Effect.runPromise(composeExtendedServiceType(child, lookup));
    const resolution = await Effect.runPromise(composed.resolve(runInput()));

    expect(resolution.base).toBe("lando");
    expect(resolution.normalizedConfig.bucket).toBe("parentdb");
    expect(resolution.normalizedConfig.user).toBe("drupal");
    const featureIds = resolution.features.map((f: FeatureRef) => f.id);
    expect(featureIds).toEqual(["lando.storage", "lando.env", "drupal.settings"]);
    const env = resolution.features.find((f: FeatureRef) => f.id === "lando.env");
    expect(env?.config).toEqual({ from: "child" });
  });

  test("preserves the leaf's private fields and merges artifacts/versions", async () => {
    const parent = makeType("mariadb", {
      artifacts: { "10.11": "mariadb:10.11", "10.5": "mariadb:10.5" },
      versions: ["10.11", "10.5"],
    });
    const child = makeType("drupal-mariadb", {
      extends: "mariadb",
      artifacts: { "10.11": "drupal/mariadb:10.11" },
      versions: ["10.11"],
      marker: true,
    });
    const lookup = (id: string): ServiceType | undefined => (id === "mariadb" ? parent : undefined);

    const composed = (await Effect.runPromise(composeExtendedServiceType(child, lookup))) as ServiceType & {
      privateMarker?: () => unknown;
    };

    expect(typeof composed.privateMarker).toBe("function");
    expect(composed.artifacts).toEqual({ "10.11": "drupal/mariadb:10.11", "10.5": "mariadb:10.5" });
    expect(composed.versions).toEqual(["10.11", "10.5"]);
  });

  test("inherits parent-only identity onto the composed type", async () => {
    const parent = makeType("mariadb", {
      identity: {
        defaultUser: "mysql",
        homes: { mysql: "/var/lib/mysql", root: "/root" },
        projectUser: { name: "mysql", uid: 999, gid: 999 },
        projectUserDefault: { launcherImage: "mariadb:10.11" },
      },
    });
    const child = makeType("drupal-mariadb", { extends: "mariadb" });
    const lookup = (id: string): ServiceType | undefined => (id === "mariadb" ? parent : undefined);

    const composed = await Effect.runPromise(composeExtendedServiceType(child, lookup));

    expect(composed.identity).toEqual({
      defaultUser: "mysql",
      homes: { mysql: "/var/lib/mysql", root: "/root" },
      projectUser: { name: "mysql", uid: 999, gid: 999 },
      projectUserDefault: { launcherImage: "mariadb:10.11" },
    });
  });

  test("preserves child-only identity when the parent declares none", async () => {
    const parent = makeType("mariadb");
    const child = makeType("drupal-mariadb", {
      extends: "mariadb",
      identity: {
        defaultUser: "www-data",
        homes: { "www-data": "/var/www" },
      },
    });
    const lookup = (id: string): ServiceType | undefined => (id === "mariadb" ? parent : undefined);

    const composed = await Effect.runPromise(composeExtendedServiceType(child, lookup));

    expect(composed.identity).toEqual({
      defaultUser: "www-data",
      homes: { "www-data": "/var/www" },
    });
  });

  test.each([
    {},
    { projectUser: { name: "drupal", uid: 120, gid: 121 } },
    {
      projectUser: { name: "drupal", uid: 120, gid: 121 },
      projectUserDefault: { launcherImage: "drupal/mariadb:10.11" },
    },
  ] satisfies ReadonlyArray<Pick<ServiceImageIdentity, "projectUser" | "projectUserDefault">>)(
    "merges homes while taking only the child identity's project-user policy (%j)",
    async (projectUserPolicy) => {
      const parent = makeType("mariadb", {
        identity: {
          defaultUser: "mysql",
          homes: { mysql: "/var/lib/mysql", root: "/root" },
          projectUser: { name: "mysql", uid: 999, gid: 999 },
          projectUserDefault: { launcherImage: "mariadb:10.11" },
          preparedHomes: ["mysql"],
        },
      });
      const child = makeType("drupal-mariadb", {
        extends: "mariadb",
        identity: {
          defaultUser: "drupal",
          homes: { mysql: "/home/mysql", drupal: "/home/drupal" },
          ...projectUserPolicy,
          preparedHomes: ["mysql", "drupal"],
        },
      });
      const lookup = (id: string): ServiceType | undefined => (id === "mariadb" ? parent : undefined);

      const composed = await Effect.runPromise(composeExtendedServiceType(child, lookup));

      expect(composed.identity).toEqual({
        defaultUser: "drupal",
        homes: { mysql: "/home/mysql", root: "/root", drupal: "/home/drupal" },
        ...projectUserPolicy,
        preparedHomes: ["mysql", "drupal"],
      });
    },
  );

  test("omits the identity key when neither side declares it", async () => {
    const parent = makeType("mariadb");
    const child = makeType("drupal-mariadb", { extends: "mariadb" });
    const lookup = (id: string): ServiceType | undefined => (id === "mariadb" ? parent : undefined);

    const composed = await Effect.runPromise(composeExtendedServiceType(child, lookup));

    expect(Object.hasOwn(composed, "identity")).toBe(false);
  });

  test("rejects an extends chain deeper than the maximum depth", async () => {
    const types = new Map<string, ServiceType>();
    types.set("level0", makeType("level0"));
    for (let i = 1; i <= MAX_SERVICE_TYPE_EXTENDS_DEPTH + 1; i += 1) {
      types.set(`level${i}`, makeType(`level${i}`, { extends: `level${i - 1}` }));
    }
    const leaf = types.get(`level${MAX_SERVICE_TYPE_EXTENDS_DEPTH + 1}`) as ServiceType;
    const exit = await Effect.runPromiseExit(composeExtendedServiceType(leaf, (id) => types.get(id)));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ServiceTypeCollisionError);
      expect((error as ServiceTypeCollisionError).message).toContain("maximum extends depth");
    }
  });

  test("rejects a cyclic extends chain", async () => {
    const types = new Map<string, ServiceType>();
    types.set("a", makeType("a", { extends: "b" }));
    types.set("b", makeType("b", { extends: "a" }));
    const exit = await Effect.runPromiseExit(
      composeExtendedServiceType(types.get("a") as ServiceType, (id) => types.get(id)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ServiceTypeCollisionError);
      expect((error as ServiceTypeCollisionError).message).toContain("cyclic");
    }
  });

  test("rejects an extends reference to an unregistered parent", async () => {
    const child = makeType("orphan", { extends: "ghost" });
    const exit = await Effect.runPromiseExit(composeExtendedServiceType(child, () => undefined));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ServiceTypeCollisionError);
      expect((error as ServiceTypeCollisionError).message).toContain("unregistered parent");
    }
  });

  test("allows a chain at exactly the maximum depth", async () => {
    const types = new Map<string, ServiceType>();
    types.set("level0", makeType("level0"));
    for (let i = 1; i <= MAX_SERVICE_TYPE_EXTENDS_DEPTH; i += 1) {
      types.set(`level${i}`, makeType(`level${i}`, { extends: `level${i - 1}` }));
    }
    const leaf = types.get(`level${MAX_SERVICE_TYPE_EXTENDS_DEPTH}`) as ServiceType;
    const composed = await Effect.runPromise(composeExtendedServiceType(leaf, (id) => types.get(id)));
    const resolution = await Effect.runPromise(composed.resolve(runInput()));
    expect(resolution.base).toBe("lando");
  });
});

describe("mergeResolutionOverParent", () => {
  test("child base, merged config, features-by-id, child-wins tooling", () => {
    const parent: ServiceTypeResolution = {
      base: "l337",
      normalizedConfig: { bucket: "a", user: "p" } as ServiceConfig,
      features: [{ id: "x" }, { id: "y", config: { k: 1 } }],
      tooling: { db: { service: "web", cmd: "parent" } },
    };
    const child: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: { user: "c" } as ServiceConfig,
      features: [{ id: "y", config: { k: 2 } }, { id: "z" }],
      tooling: { db: { service: "web", cmd: "child" } },
    };

    const merged = mergeResolutionOverParent(parent, child);
    expect(merged.base).toBe("lando");
    expect(merged.normalizedConfig.bucket).toBe("a");
    expect(merged.normalizedConfig.user).toBe("c");
    expect(merged.features.map((f) => f.id)).toEqual(["x", "y", "z"]);
    expect(merged.features.find((f) => f.id === "y")?.config).toEqual({ k: 2 });
    expect(merged.tooling?.db?.cmd).toBe("child");
  });

  test("merges normalizedConfig object arrays by identity key, not wholesale replace", () => {
    const parent: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: {
        endpoints: [
          { kind: "internal", name: "web", port: 80, protocol: "http" },
          { kind: "internal", name: "metrics", port: 9090, protocol: "http" },
        ],
      } as ServiceConfig,
      features: [],
    };
    const child: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: {
        endpoints: [{ kind: "internal", name: "web", port: 8080, protocol: "http" }],
      } as ServiceConfig,
      features: [],
    };

    const merged = mergeResolutionOverParent(parent, child);
    const endpoints = merged.normalizedConfig.endpoints ?? [];
    const web = endpoints.find((endpoint) => endpoint.name === "web");
    const metrics = endpoints.find((endpoint) => endpoint.name === "metrics");
    expect(endpoints.map((e) => e.name)).toEqual(["web", "metrics"]);
    expect(web !== undefined && "port" in web ? web.port : undefined).toBe(8080);
    expect(metrics !== undefined && "port" in metrics ? metrics.port : undefined).toBe(9090);
  });

  test.each([
    { label: "inherits", child: { normalizedConfig: {} as ServiceConfig }, expected: { port: 443 } },
    {
      label: "preserves an explicit child association",
      child: {
        normalizedConfig: {} as ServiceConfig,
        generatedCertificateEndpoint: { port: 8443 },
      },
      expected: { port: 8443 },
    },
    {
      label: "drops the association when the child changes image",
      child: { normalizedConfig: { image: "registry.example.com/php:custom" } as ServiceConfig },
      expected: undefined,
    },
    {
      label: "drops the association when the child authors a command",
      child: { normalizedConfig: { command: ["start"] } as ServiceConfig },
      expected: undefined,
    },
    {
      label: "drops the association when the child supplies a replacement build",
      child: { normalizedConfig: { build: { context: "." } } as ServiceConfig },
      expected: undefined,
    },
    {
      label: "keeps the association for additive build steps",
      child: { normalizedConfig: { build: { artifact: ["echo extra"] } } as ServiceConfig },
      expected: { port: 443 },
    },
    {
      label: "keeps the association for an authored user",
      child: { normalizedConfig: { user: "www-data" } as ServiceConfig },
      expected: { port: 443 },
    },
  ])("merges the generated-listener association: $label", ({ child, expected }) => {
    const parent: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: {} as ServiceConfig,
      features: [],
      generatedCertificateEndpoint: { port: 443 },
    };
    const merged = mergeResolutionOverParent(parent, { base: "lando", features: [], ...child });
    expect(merged.generatedCertificateEndpoint).toEqual(expected);
  });

  test("keeps the generated-listener association when a child adds steps to the parent's Dockerfile build", () => {
    // Given
    const build = { context: ".", dockerfile: "Dockerfile" };
    const parent: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: { build } as ServiceConfig,
      features: [],
      generatedCertificateEndpoint: { port: 443 },
    };
    const child: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: { build: { ...build, app: ["composer install"] } } as ServiceConfig,
      features: [],
    };

    // When
    const merged = mergeResolutionOverParent(parent, child);

    // Then
    expect(merged.generatedCertificateEndpoint).toEqual({ port: 443 });
  });

  test("revokes inherited TLS listener ownership when an unchanged command gets a different prefix", () => {
    const parent: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: { command: [":serve", "listener"] },
      features: [],
      launchers: { ":serve": ["parent"] },
      generatedCertificateEndpoint: { port: 443 },
    };
    const child = { ...parent, launchers: { ":serve": ["child"] as const } };
    const { generatedCertificateEndpoint, ...override } = child;
    expect(mergeResolutionOverParent(parent, override).generatedCertificateEndpoint).toBeUndefined();
    expect(mergeResolutionOverParent(parent, child).generatedCertificateEndpoint).toEqual(
      generatedCertificateEndpoint,
    );
  });

  test("inherits parent launchers a child omits and lets a child replace one marker", () => {
    const parent: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: { command: [":serve", "listener"] },
      features: [],
      launchers: { ":serve": ["parent"], ":local": ["parent-local"] },
      generatedCertificateEndpoint: { port: 443 },
    };
    const omitted = mergeResolutionOverParent(parent, { base: "lando", normalizedConfig: {}, features: [] });
    expect(omitted.launchers).toEqual(parent.launchers);
    expect(omitted.generatedCertificateEndpoint).toEqual({ port: 443 });
    const replaced = mergeResolutionOverParent(parent, {
      base: "lando",
      normalizedConfig: {},
      features: [],
      launchers: { ":local": ["child-local"] },
    });
    expect(replaced.launchers).toEqual({ ":serve": ["parent"], ":local": ["child-local"] });
    expect(replaced.generatedCertificateEndpoint).toEqual({ port: 443 });
  });

  test("deep-merges a same-id feature's config rather than replacing it wholesale", () => {
    const parent: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: {} as ServiceConfig,
      features: [{ id: "feat", config: { keep: 1, override: "parent" } }],
    };
    const child: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: {} as ServiceConfig,
      features: [{ id: "feat", config: { override: "child", added: true } }],
    };

    const merged = mergeResolutionOverParent(parent, child);
    expect(merged.features.find((f) => f.id === "feat")?.config).toEqual({
      keep: 1,
      override: "child",
      added: true,
    });
  });

  test("merges logSources by id with child precedence", () => {
    const parent: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: {} as ServiceConfig,
      features: [],
      logSources: [
        {
          id: "access" as never,
          path: "/var/log/parent/access.log" as never,
          stream: "stdout",
          strategy: "redirect",
          required: false,
          timestamps: false,
        },
        {
          id: "error" as never,
          path: "/var/log/parent/error.log" as never,
          stream: "stderr",
          strategy: "redirect",
          required: false,
          timestamps: false,
        },
      ],
    };
    const child: ServiceTypeResolution = {
      base: "lando",
      normalizedConfig: {} as ServiceConfig,
      features: [],
      logSources: [
        {
          id: "error" as never,
          path: "/var/log/child/error.log" as never,
          stream: "stderr",
          strategy: "follow",
          required: false,
          timestamps: false,
        },
        {
          id: "app" as never,
          path: "/app/logs/app.log" as never,
          stream: "stderr",
          strategy: "follow",
          required: false,
          timestamps: false,
        },
      ],
    };

    const merged = mergeResolutionOverParent(parent, child);
    expect(merged.logSources?.map((source) => String(source.id))).toEqual(["access", "error", "app"]);
    expect(String(merged.logSources?.find((source) => String(source.id) === "error")?.path)).toBe(
      "/var/log/child/error.log",
    );
    expect(merged.logSources?.find((source) => String(source.id) === "error")?.strategy).toBe("follow");
  });
});
