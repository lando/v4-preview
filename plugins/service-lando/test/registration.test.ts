import { describe, expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { LandofileValidationError } from "@lando/sdk/errors";
import { describeFailure } from "@lando/sdk/renderer";
import {
  AppPlan,
  LandofileShape,
  PortablePath,
  ProviderId,
  type ServiceConfig,
  ServiceName,
} from "@lando/sdk/schema";
import { MSSQL_DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import { PathsService, PluginRegistry } from "@lando/sdk/services";
import { planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { globalServices, services } from "../src/index.ts";
import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { TOMCAT_CATALOG } from "../src/services/generated/tomcat-catalog.ts";
import { mssqlHealthcheck } from "../src/services/mssql-healthcheck.ts";
import { SUPPORTED_PHP_FRAMEWORKS } from "../src/services/php.ts";
import { SUPPORTED_PYTHON_FRAMEWORKS } from "../src/services/python.ts";
import { rabbitmqProbes } from "../src/services/rabbitmq-probes.ts";
import { SUPPORTED_RUBY_FRAMEWORKS } from "../src/services/ruby.ts";
import { uploadDirRegex } from "../src/services/upload-dirs.ts";
import { compileTestLandofile } from "./support/compiled-landofile.ts";
import { firstEndpointPort } from "./support/endpoint.ts";
import { expectPhpFpmPathInfoWire } from "./support/php-fpm-path-info-wire.ts";

const providerCapabilities = {
  artifactBuild: true,
  artifactPull: true,
  buildSecrets: true,
  buildSsh: true,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "native",
  hostReachability: "native",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "native",
  routeProvider: true,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: true,
  composeSpec: "native",
  providerExtensions: ["compose", "labels", "registryCredentials"],
} as const;

const registryLayer = Layer.mergeAll(services, PluginRegistryLayer.layer, BunFileSystem.layer);

const plan = (landofile: LandofileShape) =>
  Effect.runPromise(
    planWithCapabilities(compileTestLandofile(landofile), providerCapabilities).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(registryLayer),
    ),
  );

describe("@lando/service-lando registration", () => {
  test("loads both service type contributions from PluginRegistry", async () => {
    const manifest = await Effect.runPromise(
      Effect.flatMap(PluginRegistry, (registry) => registry.load("@lando/service-lando")).pipe(
        Effect.provide(registryLayer),
      ),
    );

    if (manifest.contributes === undefined) throw new Error("service-lando manifest contributions missing");
    expect(manifest.contributes.serviceTypes).toEqual([
      "apache",
      "compose",
      "desktop",
      "dotnet",
      "dotnet:8.0",
      "dotnet:9.0",
      "dotnet:10.0",
      "dotnet:11.0",
      "elasticsearch",
      "elasticsearch:8",
      "go:1.26",
      "go:1.27",
      "lando",
      "localstack",
      "mailhog",
      "mailpit",
      "mariadb",
      "meilisearch",
      "meilisearch:1",
      "memcached",
      "minio",
      "mongodb",
      "mssql",
      "mssql:2019",
      "mssql:2022",
      "mysql",
      "nginx",
      "node",
      "node:lts",
      "node:22",
      "node:24",
      "node:26",
      "opensearch",
      "opensearch:2",
      "php:8.1",
      "php:8.2",
      "php:8.3",
      "php:8.4",
      "php:8.5",
      "php:8.6",
      "adminer",
      "adminer:6",
      "phpmyadmin",
      "phpmyadmin:5",
      "phpmyadmin:latest",
      "postgres",
      "python:3.11",
      "python:3.12",
      "python:3.13",
      "python:3.14",
      "python:3.15",
      "rabbitmq",
      "rabbitmq:3",
      "rabbitmq:4",
      "redis",
      "ruby:3.3",
      "ruby:3.4",
      "ruby:4.0",
      "ruby:4.1",
      "solr",
      "solr:9",
      "static",
      "static:nginx",
      "static:caddy",
      "tomcat",
      "tomcat:9",
      "tomcat:10",
      "tomcat:11",
      "valkey",
      "varnish",
      "varnish:6",
      "varnish:7",
      "xhgui",
    ]);
  });

  test("AppPlanner resolves both service types through PluginRegistry", async () => {
    const appPlan = await plan({
      name: "registry-app",
      services: {
        [ServiceName.make("web")]: { type: "node:lts" },
        [ServiceName.make("db")]: { type: "postgres" },
      },
    });

    const encoded = Schema.encodeSync(AppPlan)(appPlan);
    expect(Schema.decodeUnknownResult(AppPlan)(encoded)._tag).toBe("Success");
    expect(appPlan.provider).toBe(ProviderId.make("lando"));
    expect(appPlan.services[ServiceName.make("web")]?.type).toBe("node:lts");
    expect(appPlan.services[ServiceName.make("db")]?.type).toBe("postgres");
    expect(appPlan.stores).toContainEqual({
      name: "lando-cache-node-packages",
      scope: "global",
      kind: "cache",
      key: "node-packages",
    });
    expect(appPlan.services[ServiceName.make("web")]?.environment.NODE_OPTIONS).toBe(
      "--require=/usr/local/lib/lando/node-package-cache.cjs",
    );
  });

  test.each([
    ["docker.io/library/python:3.15-slim", "python:3.15"],
    ["ruby:4.1.0-slim", "ruby:4.1"],
    ["golang:1.26-bookworm", "go:1.26"],
    ["python:3.150-slim", "lando"],
    ["golang:1.23", "lando"],
    ["example.test/python:3.15", "lando"],
  ])("AppPlanner infers the registered service type for image %s", async (image, type) => {
    const serviceName = ServiceName.make("web");
    const appPlan = await plan({ name: "image-inference", services: { [serviceName]: { image } } });

    expect(appPlan.services[serviceName]?.type).toBe(type);
    expect(appPlan.services[serviceName]?.artifact).toEqual({ kind: "ref", ref: image });
  });

  test.each([
    ["redis:7", "redis:7"],
    ["redis:8", "redis:8"],
  ])("AppPlanner resolves a pinned Redis image for %s", async (type, ref) => {
    const serviceName = ServiceName.make("cache");
    const appPlan = await plan({ name: "redis-version", services: { [serviceName]: { type } } });

    expect(appPlan.services[serviceName]?.artifact).toEqual({ kind: "ref", ref });
  });

  test("AppPlanner composes RabbitMQ, MinIO, and LocalStack through PluginRegistry", async () => {
    // Given
    const landofile: LandofileShape = {
      name: "catalog-app",
      services: {
        [ServiceName.make("queue")]: { type: "rabbitmq" },
        [ServiceName.make("object-store")]: {
          type: "minio",
          bucket: "uploads",
          image: "quay.io/minio/minio:RELEASE.2025-04-22T22-12-26Z",
        },
        [ServiceName.make("aws")]: { type: "localstack" },
      },
    };

    // When
    const appPlan = await plan(landofile);
    const queue = appPlan.services[ServiceName.make("queue")];
    const objectStore = appPlan.services[ServiceName.make("object-store")];
    const aws = appPlan.services[ServiceName.make("aws")];
    if (queue === undefined || objectStore === undefined || aws === undefined) {
      throw new Error("catalog planner smoke services missing");
    }

    // Then
    expect(queue.artifact).toEqual({ kind: "ref", ref: "rabbitmq:4-management" });
    expect(
      queue.endpoints.flatMap((endpoint) => ("port" in endpoint ? [[endpoint.protocol, endpoint.port]] : [])),
    ).toEqual([
      ["tcp", 5672],
      ["http", 15672],
    ]);
    expect(queue.mounts).toContainEqual({
      origin: "service",
      type: "volume",
      store: "lando-catalog-app--queue--rabbitmq-data",
      target: PortablePath.make("/var/lib/rabbitmq"),
      readOnly: false,
    });
    const queueProbes = rabbitmqProbes(5672);
    expect(queue.healthcheck).toEqual(queueProbes.healthcheck);
    expect(queue.readiness).toEqual(queueProbes.readiness);

    expect(objectStore.artifact).toEqual({
      kind: "ref",
      ref: "quay.io/minio/minio:RELEASE.2025-04-22T22-12-26Z",
    });
    expect(
      objectStore.endpoints.flatMap((endpoint) =>
        "port" in endpoint ? [[endpoint.protocol, endpoint.port]] : [],
      ),
    ).toEqual([
      ["http", 9000],
      ["http", 9001],
    ]);
    expect(objectStore.environment.MINIO_BUCKET).toBe("uploads");
    expect(objectStore.command).toEqual([
      'mkdir -p /data/$MINIO_BUCKET && exec minio server /data --address :9000 --console-address :9001 "$@"',
      "minio",
    ]);
    expect(objectStore.mounts).toContainEqual({
      origin: "service",
      type: "volume",
      store: "lando-catalog-app--object-store--minio-data",
      target: PortablePath.make("/data"),
      readOnly: false,
    });
    expect(objectStore.healthcheck?.command).toEqual(["mc", "ready", "local"]);

    expect(aws.artifact).toEqual({ kind: "ref", ref: "localstack/localstack:4.14.0" });
    expect(
      aws.endpoints.flatMap((endpoint) => ("port" in endpoint ? [[endpoint.protocol, endpoint.port]] : [])),
    ).toEqual([["http", 4566]]);
    expect(aws.mounts).toContainEqual({
      origin: "service",
      type: "volume",
      store: "lando-catalog-app--aws--localstack-data",
      target: PortablePath.make("/var/lib/localstack"),
      readOnly: false,
    });
    expect(aws.environment.GATEWAY_LISTEN).toBe("0.0.0.0:4566");
    expect(aws.healthcheck?.command).toEqual([
      "sh",
      "-c",
      "curl -sf http://localhost:4566/_localstack/health",
    ]);
  });

  test("AppPlanner composes app-scoped mailpit and mailhog without dropping global Mailpit", async () => {
    // Given
    const landofile: LandofileShape = {
      name: "mail-app",
      services: {
        [ServiceName.make("inbox")]: { type: "mailpit" },
        [ServiceName.make("legacy")]: { type: "mailhog" },
      },
    };

    // When
    const appPlan = await plan(landofile);
    const inbox = appPlan.services[ServiceName.make("inbox")];
    const legacy = appPlan.services[ServiceName.make("legacy")];
    if (inbox === undefined || legacy === undefined) {
      throw new Error("mail planner smoke services missing");
    }

    // Then
    expect(globalServices.has("mailpit")).toBe(true);
    expect(inbox.type).toBe("mailpit");
    expect(inbox.artifact).toEqual({ kind: "ref", ref: "docker.io/axllent/mailpit:v1.30.1" });
    expect(
      inbox.endpoints.flatMap((endpoint) => ("port" in endpoint ? [[endpoint.protocol, endpoint.port]] : [])),
    ).toEqual([
      ["tcp", 1025],
      ["http", 8025],
    ]);
    expect(legacy.type).toBe("mailhog");
    expect(legacy.artifact).toEqual({ kind: "ref", ref: "mailhog/mailhog:v1.0.1" });
  });

  test("PluginRegistry loads tooling for every new service type id", async () => {
    // Given
    const cases = [
      ["localstack", ["awslocal"]],
      ["minio", ["mc"]],
      ["mssql", ["sqlcmd"]],
      ["mssql:2019", ["sqlcmd"]],
      ["mssql:2022", ["sqlcmd"]],
      ["rabbitmq", ["rabbitmqctl", "rabbitmqadmin"]],
      ["rabbitmq:3", ["rabbitmqctl", "rabbitmqadmin"]],
      ["rabbitmq:4", ["rabbitmqctl", "rabbitmqadmin"]],
    ] as const;

    for (const [id, expectedTooling] of cases) {
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "tooling-app",
        services: { service: { type: id } },
      });
      const service = landofile.services?.[ServiceName.make("service")];
      if (service === undefined) throw new Error(`${id} service missing from tooling fixture`);

      // When
      const resolution = await Effect.runPromise(
        Effect.flatMap(PluginRegistry, (registry) =>
          Effect.flatMap(registry.loadServiceType(id), (serviceType) =>
            serviceType.resolve({
              name: "service",
              service,
              appName: "tooling-app",
              appRoot: "/srv/apps/tooling-app",
              metadata: {
                resolvedAt: "2026-05-18T08:00:00Z",
                source: "@lando/service-lando/test/registration",
                runtime: 4,
              },
              placement: { provider: ProviderId.make("lando"), capabilities: providerCapabilities },
            }),
          ),
        ).pipe(Effect.provide(registryLayer)),
      );

      // Then
      expect(Object.keys(resolution.tooling ?? {})).toEqual([...expectedTooling]);
    }
  });

  test("AppPlanner composes dotnet defaults through PluginRegistry", async () => {
    // Given
    const landofile: LandofileShape = {
      name: "dotnet-app",
      services: { [ServiceName.make("api")]: { type: "dotnet", tls: { cert: false } } },
    };

    // When
    const appPlan = await plan(landofile);
    const api = appPlan.services[ServiceName.make("api")];
    if (api === undefined) throw new Error("dotnet planner service missing");

    // Then
    expect(appPlan.routes[0]).toMatchObject({
      hostname: "api.dotnet-app.lndo.site",
      backend: { service: ServiceName.make("api"), protocol: "http", port: 5000 },
    });
    expect(api.mounts).toContainEqual({
      origin: "service",
      type: "volume",
      store: "lando-cache-nuget",
      target: PortablePath.make("/root/.nuget/packages"),
      readOnly: false,
    });
    expect(appPlan.stores).toContainEqual({
      name: "lando-cache-nuget",
      scope: "global",
      kind: "cache",
      key: "nuget",
    });
    expect(api.command).toEqual(["tail", "-f", "/dev/null"]);
  });

  test("AppPlanner composes mssql environment, storage, and healthcheck through PluginRegistry", async () => {
    // Given
    const landofile: LandofileShape = {
      name: "sql-app",
      services: { [ServiceName.make("database")]: { type: "mssql" } },
    };

    // When
    const appPlan = await plan(landofile);
    const database = appPlan.services[ServiceName.make("database")];
    if (database === undefined) throw new Error("mssql planner service missing");

    // Then
    expect(database.environment).toMatchObject({ ACCEPT_EULA: "Y", MSSQL_PID: "Developer" });
    const saPassword = database.environment.SA_PASSWORD;
    if (typeof saPassword !== "string") throw new Error("default mssql SA_PASSWORD must be literal");
    expect(saPassword).toBe(MSSQL_DEFAULT_PASSWORD);
    expect(database.environment.SQLCMDPASSWORD).toBe(saPassword);
    expect(database.environment.LANDO_DB_USER).toBe("sa");
    expect(database.environment.LANDO_DB_PASSWORD).toBe(saPassword);
    expect(database.mounts).toContainEqual({
      origin: "service",
      type: "volume",
      store: "lando-sql-app--database--mssql-data",
      target: PortablePath.make("/var/opt/mssql"),
      readOnly: false,
    });
    expect(database.healthcheck?.command).toEqual([...mssqlHealthcheck(1433)]);
  });

  for (const phpmyadminType of ["phpmyadmin", "phpmyadmin:5", "phpmyadmin:latest"] as const) {
    test(`AppPlanner auto-wires ${phpmyadminType} to a mysql sibling`, async () => {
      // Given
      const landofile: LandofileShape = {
        name: "pma-app",
        services: {
          [ServiceName.make("pma")]: { type: phpmyadminType, tls: { cert: false } },
          [ServiceName.make("database")]: {
            type: "mysql",
            healthcheck: { kind: "command", command: ["mysqladmin", "ping"] },
          },
        },
      };

      // When
      const appPlan = await plan(landofile);
      const pma = appPlan.services[ServiceName.make("pma")];
      if (pma === undefined) throw new Error("phpmyadmin planner service missing");

      // Then
      expect(pma.environment).toMatchObject({
        PMA_HOSTS: "database",
        PMA_USER: "lando",
        PMA_PASSWORD: "lando",
      });
      expect(pma.dependsOn).toContainEqual({
        service: ServiceName.make("database"),
        condition: "service_healthy",
        required: true,
      });
    });
  }

  test("AppPlanner honors phpmyadmin hosts overrides without a database sibling", async () => {
    // Given
    const landofile: LandofileShape = {
      name: "pma-remote-app",
      services: {
        [ServiceName.make("pma")]: {
          type: "phpmyadmin",
          hosts: ["db-a", "db-b"],
          creds: { user: "pmauser", password: "pmapass" },
          tls: { cert: false },
        },
      },
    };

    // When
    const appPlan = await plan(landofile);
    const pma = appPlan.services[ServiceName.make("pma")];
    if (pma === undefined) throw new Error("phpmyadmin planner service missing");

    // Then
    expect(pma.environment).toMatchObject({
      PMA_HOSTS: "db-a,db-b",
      PMA_USER: "pmauser",
      PMA_PASSWORD: "pmapass",
    });
    expect(pma.dependsOn).toEqual([]);
  });

  test("AppPlanner fails when phpmyadmin has neither hosts nor a database sibling", async () => {
    // Given
    const landofile: LandofileShape = {
      name: "pma-bad-app",
      services: { [ServiceName.make("pma")]: { type: "phpmyadmin", tls: { cert: false } } },
    };

    // When / Then
    await expect(plan(landofile)).rejects.toThrow(/no mysql\/mariadb siblings and no hosts/);
  });

  test("AppPlanner resolves php:8.2 and php:8.3 through PluginRegistry with explicit webroots", async () => {
    const appPlan = await plan({
      name: "php-app",
      services: {
        [ServiceName.make("web")]: { type: "php:8.2", webroot: PortablePath.make("/app/web") },
        [ServiceName.make("api")]: { type: "php:8.3", webroot: PortablePath.make("/app/public") },
      },
    });

    const web = appPlan.services[ServiceName.make("web")];
    const api = appPlan.services[ServiceName.make("api")];
    if (web === undefined || api === undefined) throw new Error("php services missing");

    expect(web.type).toBe("php:8.2");
    expect(String(web.workingDirectory)).toBe("/app");
    expect(web.environment.LANDO_APP_NAME).toBe("php-app");
    expect(web.environment.LANDO_SERVICE_TYPE).toBe("php:8.2");
    expect(web.environment.LANDO_WEBROOT).toBe("/app/web");
    expect(web.healthcheck?.kind).toBe("tcp");
    expect(web.healthcheck).toEqual(tcpProbe(80, 10));

    expect(api.type).toBe("php:8.3");
    expect(String(api.workingDirectory)).toBe("/app");
    expect(api.environment.LANDO_SERVICE_TYPE).toBe("php:8.3");
    expect(api.environment.LANDO_WEBROOT).toBe("/app/public");
  });

  test("AppPlanner resolves python:3.12 through PluginRegistry with framework presets", async () => {
    const appPlan = await plan({
      name: "py-app",
      services: {
        [ServiceName.make("web")]: { type: "python:3.12", framework: "django" },
        [ServiceName.make("api")]: { type: "python:3.12", framework: "flask" },
      },
    });

    const web = appPlan.services[ServiceName.make("web")];
    const api = appPlan.services[ServiceName.make("api")];
    if (web === undefined || api === undefined) throw new Error("python services missing");

    expect(web.type).toBe("python:3.12");
    expect(web.environment.LANDO_SERVICE_TYPE).toBe("python:3.12");
    expect(web.environment.DJANGO_SETTINGS_MODULE).toBeUndefined();
    expect(web.healthcheck).toBeUndefined();
    expect(firstEndpointPort(web)).toBe(8000);

    expect(api.type).toBe("python:3.12");
    expect(api.environment.FLASK_APP).toBeUndefined();
    expect(api.environment.FLASK_RUN_HOST).toBe("0.0.0.0");
    expect(api.healthcheck).toBeUndefined();
    expect(firstEndpointPort(api)).toBe(5000);
  });

  test("AppPlanner rejects unsupported python versions with Python-family remediation", async () => {
    const pending = plan({
      name: "py-bad",
      services: { [ServiceName.make("web")]: { type: "python:3.10" } },
    });
    const failure = await pending.catch((error: unknown) => {
      if (!(error instanceof LandofileValidationError)) throw error;
      return error;
    });
    if (!(failure instanceof LandofileValidationError)) throw new Error("Expected validation failure");
    expect(failure.issues[0]?.path).toEqual(["services", "web", "type"]);
    expect(failure.issues[0]?.message).toMatch(
      /Unsupported service type python:3\.10.*Supported alternatives:.*python:3\.11.*python:3\.15/,
    );
    expect(describeFailure(taggedErrorJson(failure)).issueLines.join("\n")).toMatch(
      /services\.web\.type:.*Supported alternatives:.*python:3\.12/,
    );
  });

  test.each(["8.0", "9.0"])(
    "AppPlanner rejects unavailable PHP %s with PHP-family remediation",
    async (version) => {
      await expect(
        plan({
          name: "php-bad",
          services: { [ServiceName.make("web")]: { type: `php:${version}` } },
        }),
      ).rejects.toMatchObject({
        _tag: "LandofileValidationError",
        issues: [
          expect.objectContaining({
            path: ["services", "web", "type"],
            message: expect.stringMatching(
              new RegExp(
                `Unsupported service type php:${version.replace(".", "\\.")}.*Supported alternatives:.*php:8\\.1.*php:8\\.5`,
              ),
            ),
          }),
        ],
      });
    },
  );

  test("AppPlanner resolves ruby:3.3 through PluginRegistry with rails framework preset", async () => {
    const appPlan = await plan({
      name: "rb-app",
      services: {
        [ServiceName.make("web")]: { type: "ruby:3.3", framework: "rails" },
        [ServiceName.make("api")]: { type: "ruby:3.3" },
      },
    });

    const web = appPlan.services[ServiceName.make("web")];
    const api = appPlan.services[ServiceName.make("api")];
    if (web === undefined || api === undefined) throw new Error("ruby services missing");

    expect(web.type).toBe("ruby:3.3");
    expect(web.environment.LANDO_SERVICE_TYPE).toBe("ruby:3.3");
    expect(web.environment.RAILS_ENV).toBeUndefined();
    expect(web.environment.RAILS_LOG_TO_STDOUT).toBe("true");
    expect(web.environment.LANDO_WEBROOT).toBe("/app/public");
    expect(web.healthcheck).toBeUndefined();
    expect(firstEndpointPort(web)).toBe(3000);

    expect(api.type).toBe("ruby:3.3");
    expect(api.environment.LANDO_WEBROOT).toBe("/app");
    expect(api.environment.RAILS_ENV).toBeUndefined();
    expect(api.healthcheck).toBeUndefined();
  });

  test("AppPlanner rejects unsupported ruby versions with Ruby-family remediation", async () => {
    await expect(
      plan({
        name: "rb-bad",
        services: { [ServiceName.make("web")]: { type: "ruby:3.2" } },
      }),
    ).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: [
        expect.objectContaining({
          path: ["services", "web", "type"],
          message: expect.stringMatching(
            /Unsupported service type ruby:3\.2.*Supported alternatives:.*ruby:3\.3/,
          ),
        }),
      ],
    });
  });

  test("AppPlanner resolves both pinned Go versions through the PluginRegistry", async () => {
    const appPlan = await plan({
      name: "go-app",
      services: {
        [ServiceName.make("web")]: { type: "go:1.26" },
        [ServiceName.make("api")]: { type: "go:1.27" },
      },
    });

    const web = appPlan.services[ServiceName.make("web")];
    const api = appPlan.services[ServiceName.make("api")];
    if (web === undefined || api === undefined) throw new Error("go services missing");

    expect(web.type).toBe("go:1.26");
    expect(web.environment.LANDO_SERVICE_TYPE).toBe("go:1.26");
    expect(web.environment.GOPATH).toBe("/go");
    expect(web.environment.GOCACHE).toBe("/root/.cache/go-build");
    expect(web.environment.CGO_ENABLED).toBe("0");
    expect(web.environment.LANDO_APP_ROOT).toBe("/app");
    expect(firstEndpointPort(web)).toBe(8080);
    expect(web.healthcheck).toBeUndefined();

    expect(api.type).toBe("go:1.27");
    expect(api.environment.LANDO_SERVICE_TYPE).toBe("go:1.27");
    expect(api.artifact).toEqual({ kind: "ref", ref: "golang:1.27" });
    expect(firstEndpointPort(api)).toBe(8080);
  });

  test.each([
    ["go", /Unsupported service type go for service web/],
    ["go:1.23", /Unsupported service type go:1\.23.*Supported alternatives:.*go:1\.26.*go:1\.27/],
  ])("AppPlanner rejects unsupported Go type %s", async (type, message) => {
    await expect(
      plan({
        name: "go-bad",
        services: { [ServiceName.make("web")]: { type } },
      }),
    ).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: [
        expect.objectContaining({
          path: ["services", "web", "type"],
          message: expect.stringMatching(message),
        }),
      ],
    });
  });

  test("AppPlanner resolves explicit static:nginx through PluginRegistry as static:nginx alias", async () => {
    const appPlan = await plan({
      name: "static-app",
      services: { [ServiceName.make("web")]: { type: "static:nginx" } },
    });

    const web = appPlan.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("static service missing");
    expect(web.type).toBe("static:nginx");
    expect(web.environment.LANDO_SERVICE_TYPE).toBe("static:nginx");
  });

  test("AppPlanner rejects unknown non-family service types with registered-types remediation", async () => {
    await expect(
      plan({
        name: "weird-app",
        services: { [ServiceName.make("web")]: { type: "totally-fake-type" } },
      }),
    ).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: [
        expect.objectContaining({
          path: ["services", "web", "type"],
          message: expect.stringMatching(
            /Unsupported service type totally-fake-type.*Registered service types:.*node:22.*node:lts.*php:8\.1.*php:8\.4.*postgres.*python:3\.12.*ruby:3\.3/,
          ),
        }),
      ],
    });
  });

  test("AppPlanner keeps a catalog listener for an authored TCP follow-up command", async () => {
    const appPlan = await plan(
      Schema.decodeUnknownSync(LandofileShape)({
        name: "tcp-follow-up",
        services: {
          [ServiceName.make("queue")]: {
            type: "rabbitmq",
            readiness: { kind: "tcp", command: ["rabbitmq-diagnostics", "-q", "ping"] },
          },
        },
      }),
    );
    const queue = appPlan.services[ServiceName.make("queue")];
    expect(queue?.readiness).toMatchObject({
      kind: "tcp",
      target: { port: 5672, transport: "tcp", names: [], primary: false },
      command: ["rabbitmq-diagnostics", "-q", "ping"],
    });
  });

  test("AppPlanner composes Tomcat and Varnish through PluginRegistry", async () => {
    const landofile: LandofileShape = {
      name: "catalog-app",
      services: {
        [ServiceName.make("appserver")]: { type: "nginx" },
        [ServiceName.make("java")]: { type: "tomcat", tls: { cert: false } },
        [ServiceName.make("cache")]: { type: "varnish", backend: "appserver", tls: { cert: false } },
      },
    };

    const appPlan = await plan(landofile);
    const java = appPlan.services[ServiceName.make("java")];
    const cache = appPlan.services[ServiceName.make("cache")];
    if (java === undefined || cache === undefined) {
      throw new Error("tomcat/varnish planner smoke services missing");
    }

    expect(java.artifact).toEqual({ kind: "ref", ref: TOMCAT_CATALOG["11"].image });
    expect(java.healthcheck).toEqual(tcpProbe(8080, 20));
    expect(cache.artifact).toEqual({ kind: "ref", ref: "varnish:7" });
    expect(cache.healthcheck).toEqual(tcpProbe(80, 5));
    expect(cache.dependsOn).toEqual([
      { service: ServiceName.make("appserver"), condition: "service_healthy", required: true },
    ]);
  });

  test("AppPlanner wires nginx FastCGI to the PHP FPM service's authored port", async () => {
    const landofile: LandofileShape = {
      name: "php-fpm-nginx",
      services: {
        [ServiceName.make("appserver")]: { type: "php:8.3", via: "fpm", port: 9070 },
        [ServiceName.make("edge")]: { type: "nginx", backend: "appserver" },
      },
    };

    const appPlan = await plan(landofile);
    const appserver = appPlan.services[ServiceName.make("appserver")];
    const edge = appPlan.services[ServiceName.make("edge")];
    if (appserver === undefined || edge === undefined) {
      throw new Error("php-fpm/nginx planner services missing");
    }

    const command = Array.isArray(edge.command)
      ? edge.command.join(" ")
      : typeof edge.command === "string"
        ? edge.command
        : "";
    expect(command).toContain("fastcgi_pass appserver:9070");
    expectPhpFpmPathInfoWire(command);
    expect(command).not.toContain("location ~* ^/");
    expect(appserver.command?.[2]).toContain("listen = 9070");
  });

  test("AppPlanner denies PHP under nginx uploadDirs inside FastCGI", async () => {
    const landofile: LandofileShape = {
      name: "php-fpm-nginx-upload-dirs",
      services: {
        [ServiceName.make("appserver")]: { type: "php:8.3", via: "fpm", port: 9070 },
        [ServiceName.make("edge")]: {
          type: "nginx",
          backend: "appserver",
          uploadDirs: ["sites/*/files"],
        },
      },
    };

    const appPlan = await plan(landofile);
    const edge = appPlan.services[ServiceName.make("edge")];
    if (edge === undefined) throw new Error("nginx uploadDirs planner service missing");

    const command = Array.isArray(edge.command)
      ? edge.command.join(" ")
      : typeof edge.command === "string"
        ? edge.command
        : "";
    const deny = `if ($fastcgi_script_name ~* "^/(?:${uploadDirRegex("sites/*/files")})/") { return 403; }`;
    expect(command).toContain(deny);
    expect(command.indexOf(deny)).toBeGreaterThan(command.indexOf("fastcgi_split_path_info"));
    expect(command.indexOf(deny)).toBeLessThan(command.indexOf("if (!-f"));
    expectPhpFpmPathInfoWire(command);
  });

  test("AppPlanner installs PHP db clients from sibling database types", async () => {
    const landofile: LandofileShape = {
      name: "php-db-app",
      services: {
        [ServiceName.make("web")]: { type: "php:8.2" },
        [ServiceName.make("api")]: { type: "php:8.3", dbClient: "postgres:16" },
        [ServiceName.make("db")]: { type: "mysql" },
        [ServiceName.make("cache")]: { type: "redis" },
      },
    };

    const appPlan = await plan(landofile);
    const web = appPlan.services[ServiceName.make("web")];
    const api = appPlan.services[ServiceName.make("api")];
    const db = appPlan.services[ServiceName.make("db")];
    if (web === undefined || api === undefined || db === undefined) {
      throw new Error("php db-client planner services missing");
    }

    const BuildStepIds = Schema.Struct({
      buildSteps: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.optionalKey(Schema.String) }))),
    });
    const stepIds = (service: typeof web) =>
      Schema.decodeUnknownSync(BuildStepIds)(
        service.extensions["@lando/core/service-features"],
      ).buildSteps?.map((step) => step.id) ?? [];
    const webSteps = stepIds(web);
    const apiSteps = stepIds(api);
    const dbSteps = stepIds(db);

    expect(webSteps).toContain("service-lando.php:db-client:mysql");
    expect(webSteps).not.toContain("service-lando.php:db-client:postgres");
    expect(apiSteps).toContain("service-lando.php:db-client:postgres");
    expect(apiSteps).not.toContain("service-lando.php:db-client:mysql");
    expect(dbSteps).not.toContain("service-lando.php:db-client:mysql");
  });

  test("AppPlanner fails closed when Varnish backend is unknown", async () => {
    const landofile: LandofileShape = {
      name: "catalog-app",
      services: {
        [ServiceName.make("cache")]: { type: "varnish", backend: "missing", tls: { cert: false } },
      },
    };

    await expect(plan(landofile)).rejects.toThrow(/missing service missing.*service_healthy/);
  });

  test("no language service type or framework preset exports framework/entrypoint selector env vars", async () => {
    const forbiddenSelectorEnv = [
      "NODE_ENV",
      "RAILS_ENV",
      "RACK_ENV",
      "DJANGO_SETTINGS_MODULE",
      "FLASK_APP",
      "APP_ENV",
      "SYMFONY_ENV",
    ] as const;

    const servicesToCheck: Record<ServiceName, ServiceConfig> = {
      [ServiceName.make("node-svc")]: { type: "node:22" },
      [ServiceName.make("go-svc")]: { type: "go:1.26" },
      [ServiceName.make("dotnet-svc")]: { type: "dotnet:9.0" },
    };

    for (const framework of SUPPORTED_PHP_FRAMEWORKS) {
      servicesToCheck[ServiceName.make(`php-${framework}`)] = { type: "php:8.3", framework };
    }
    for (const framework of SUPPORTED_PYTHON_FRAMEWORKS) {
      servicesToCheck[ServiceName.make(`python-${framework}`)] = { type: "python:3.12", framework };
    }
    for (const framework of SUPPORTED_RUBY_FRAMEWORKS) {
      servicesToCheck[ServiceName.make(`ruby-${framework}`)] = { type: "ruby:3.3", framework };
    }

    const appPlan = await plan({
      name: "selector-env-check",
      services: servicesToCheck,
    });

    for (const [serviceName, servicePlan] of Object.entries(appPlan.services)) {
      for (const envKey of forbiddenSelectorEnv) {
        expect(
          Object.hasOwn(servicePlan.environment, envKey),
          `service ${serviceName} (${servicePlan.type}) must not export ${envKey}`,
        ).toBe(false);
      }
    }
  });
});
