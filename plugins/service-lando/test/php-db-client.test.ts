import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type {
  AppFeatureContext,
  AppFeatureServiceMutators,
  AppFeatureServiceView,
  ServiceBuildStepIntent,
  ServiceType,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { PHP_FEATURE_ID, php82ServiceType, phpServiceFeature } from "../src/services/php.ts";
import {
  PHP_DB_CLIENT_FEATURE_ID,
  PHP_DB_CLIENT_REMEDIATION,
  PHP_MONGOSH_RELEASE,
  detectPhpDbClients,
  phpDbClientBuildSteps,
  phpDbClientFeature,
  resolvePhpDbClient,
} from "../src/services/php-db-client.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { planMysqlApp } from "./support/mysql-planner.ts";
import { phpResolution } from "./support/php-resolution.ts";

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        phase: Schema.optionalKey(Schema.String),
        user: Schema.optionalKey(Schema.String),
        dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
        buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
});

const metadata = {
  resolvedAt: "2026-08-21T00:00:00Z",
  source: "/srv/apps/php-db-client/.lando.yml",
  runtime: 4 as const,
};

const composePhpPlan = (
  overrides: Record<string, unknown> = {},
  serviceType: ServiceType = php82ServiceType,
) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "php-db-client",
    services: { web: { type: serviceType.id, ...overrides } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return composeServicePlan({
    serviceType,
    service,
    appRoot: "/srv/apps/php-db-client",
    appName: "php-db-client",
    serviceName: "web",
    metadata,
    featureOverrides: new Map([[PHP_FEATURE_ID, phpServiceFeature]]),
  });
};

const resolvePhp = (overrides: Record<string, unknown> = {}, serviceType: ServiceType = php82ServiceType) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "php-db-client",
    services: { web: { type: serviceType.id, ...overrides } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return Effect.runPromise(
    serviceType.resolve({
      name: "web",
      service,
      appRoot: "/srv/apps/php-db-client",
      appName: "php-db-client",
      metadata,
    }),
  );
};

const buildStepsFor = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? [];

const expectRejectsToThrow = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
  let rejected = false;
  await promise.then(
    () => undefined,
    (error: unknown) => {
      rejected = true;
      const message =
        error instanceof ServiceTypeError
          ? [error.message, ...(error.issues ?? []).map((issue) => issue.suggestion ?? "")].join(" ")
          : error instanceof Error
            ? error.message
            : String(error);
      expect(message).toMatch(pattern);
    },
  );
  expect(rejected).toBe(true);
};

const unusedMutators = {
  addEnv: () => undefined,
  addMount: () => undefined,
  setAppMount: () => undefined,
  addStorage: () => undefined,
  addHostAlias: () => undefined,
  setHealthcheck: () => undefined,
  setReadiness: () => undefined,
  setCerts: () => undefined,
  setEntrypoint: () => undefined,
  setCommand: () => undefined,
  setInit: () => undefined,
  setArtifact: () => undefined,
  setUser: () => undefined,
  setWorkingDirectory: () => undefined,
  addDependency: () => undefined,
} satisfies Omit<AppFeatureServiceMutators, "service" | "addBuildStep">;

const viewOf = (input: {
  readonly serviceName: string;
  readonly serviceType: string;
  readonly featureIds?: ReadonlyArray<string>;
  readonly image?: string;
  readonly build?: Record<string, unknown>;
  readonly dbClient?: unknown;
}): AppFeatureServiceView => {
  const normalizedConfig = Schema.decodeUnknownSync(ServiceConfig)({
    type: input.serviceType,
    ...(input.image === undefined ? {} : { image: input.image }),
    ...(input.build === undefined ? {} : { build: input.build }),
    ...(input.dbClient === undefined ? {} : { dbClient: input.dbClient }),
  });
  return {
    serviceName: input.serviceName,
    serviceType: input.serviceType,
    base: "lando",
    primary: false,
    featureIds: input.featureIds ?? [],
    normalizedConfig,
    resolutionMetadata:
      input.featureIds?.includes(PHP_FEATURE_ID) === true
        ? phpResolution(normalizedConfig).metadata
        : undefined,
  };
};

const applyFeature = (views: ReadonlyArray<AppFeatureServiceView>) => {
  const steps = new Map<string, Array<ServiceBuildStepIntent>>();
  for (const view of views) steps.set(view.serviceName, []);
  const mutatorsFor = (view: AppFeatureServiceView): AppFeatureServiceMutators => ({
    service: view,
    addBuildStep: (step) => {
      steps.get(view.serviceName)?.push(step);
    },
    ...unusedMutators,
  });
  const context: AppFeatureContext = {
    featureId: phpDbClientFeature.id,
    appName: "php-db-client",
    appRoot: "/srv/apps/php-db-client",
    config: {},
    selected: views,
    forEachSelected: (mutate) => {
      for (const view of views) mutate(mutatorsFor(view));
    },
    select: (name) => {
      const view = views.find((candidate) => candidate.serviceName === name);
      return view === undefined ? undefined : mutatorsFor(view);
    },
    addClonedService: () => undefined,
  };
  Effect.runSync(phpDbClientFeature.apply(context));
  return steps;
};

describe("PHP dbClient option", () => {
  test("Given omitted dbClient, when resolving, then it selects auto", () => {
    expect(resolvePhpDbClient(undefined)).toEqual({ mode: "auto" });
  });

  test("Given dbClient auto, when resolving, then it selects auto", () => {
    expect(resolvePhpDbClient("auto")).toEqual({ mode: "auto" });
  });

  test("Given dbClient false, when resolving, then it disables clients", () => {
    expect(resolvePhpDbClient(false)).toEqual({ mode: "disabled" });
  });

  test("Given every supported explicit family version, when resolving, then it selects that client", () => {
    expect(resolvePhpDbClient("mariadb:11.4")).toEqual({
      mode: "explicit",
      family: "mariadb",
      version: "11.4",
    });
    expect(resolvePhpDbClient("mariadb:11.8")).toEqual({
      mode: "explicit",
      family: "mariadb",
      version: "11.8",
    });
    expect(resolvePhpDbClient("mysql:8.0")).toEqual({ mode: "explicit", family: "mysql", version: "8.0" });
    expect(resolvePhpDbClient("postgres:16")).toEqual({
      mode: "explicit",
      family: "postgres",
      version: "16",
    });
    expect(resolvePhpDbClient("postgres:19")).toEqual({
      mode: "explicit",
      family: "postgres",
      version: "19",
    });
    expect(resolvePhpDbClient("mongodb:7")).toEqual({ mode: "explicit", family: "mongodb", version: "7" });
  });

  test("Given an unknown dbClient, when resolving the PHP service, then it fails closed with remediation", async () => {
    await expectRejectsToThrow(resolvePhp({ dbClient: "nope" }), /Unsupported database client/);
    await expectRejectsToThrow(
      resolvePhp({ dbClient: "nope" }),
      new RegExp(PHP_DB_CLIENT_REMEDIATION.replaceAll("|", "\\|")),
    );
  });

  test("Given invalid dbClient on a custom image, when resolving, then it still fails closed", async () => {
    await expectRejectsToThrow(
      resolvePhp({ image: "php:8.2-apache-bookworm", dbClient: "oracle:19" }),
      /Unsupported database client/,
    );
  });

  test("Given mysql mariadb postgres and mongodb siblings, when detecting, then it installs one sorted client per family", () => {
    const detected = detectPhpDbClients([
      viewOf({ serviceName: "sql", serviceType: "mysql" }),
      viewOf({ serviceName: "maria", serviceType: "mariadb" }),
      viewOf({ serviceName: "pg", serviceType: "postgres" }),
      viewOf({ serviceName: "mongo", serviceType: "mongodb" }),
      viewOf({ serviceName: "sql2", serviceType: "mysql" }),
      viewOf({ serviceName: "mssql", serviceType: "mssql" }),
    ]);
    expect(detected.map((entry) => entry.family)).toEqual(["mariadb", "mongodb", "mysql", "postgres"]);
  });

  test("Given duplicate families at different versions, when detecting, then it keeps the highest supported version", () => {
    const detected = detectPhpDbClients([
      viewOf({ serviceName: "old", serviceType: "mariadb:10.6" }),
      viewOf({ serviceName: "new", serviceType: "mariadb:11.4" }),
    ]);
    expect(detected).toEqual([{ family: "mariadb", version: "11.4" }]);
  });

  test("Given normalized single-id database views, when detecting, then it reads official image versions and falls back for custom images or replacement builds", () => {
    expect(
      detectPhpDbClients([
        viewOf({ serviceName: "pg16", serviceType: "postgres", image: "postgres:16" }),
        viewOf({ serviceName: "pg19", serviceType: "postgres", image: "postgres:19" }),
        viewOf({ serviceName: "maria", serviceType: "mariadb", image: "mariadb:10.11" }),
      ]),
    ).toEqual([
      { family: "mariadb", version: "10.11" },
      { family: "postgres", version: "19" },
    ]);
    expect(
      detectPhpDbClients([
        viewOf({ serviceName: "pgvec", serviceType: "postgres", image: "pgvector/pgvector:pg18" }),
      ]),
    ).toEqual([{ family: "postgres", version: "16" }]);
    expect(
      detectPhpDbClients([
        viewOf({
          serviceName: "pgbuild",
          serviceType: "postgres",
          image: "postgres:19",
          build: { context: "." },
        }),
      ]),
    ).toEqual([{ family: "postgres", version: "16" }]);
    expect(
      detectPhpDbClients([
        viewOf({
          serviceName: "pgstep",
          serviceType: "postgres",
          image: "postgres:19",
          build: { artifact: ["true"] },
        }),
      ]),
    ).toEqual([{ family: "postgres", version: "19" }]);
  });

  test("Given mssql only, when detecting, then it installs nothing", () => {
    expect(detectPhpDbClients([viewOf({ serviceName: "db", serviceType: "mssql" })])).toEqual([]);
  });

  test.each([{}, { image: "php:8.2-apache-bookworm" }])(
    "Given stock PHP with auto and database siblings, when the AppFeature applies, then PHP receives sorted db-client build steps (%j)",
    (stockImage) => {
      const steps = applyFeature([
        viewOf({
          serviceName: "web",
          serviceType: "php:8.2",
          featureIds: [PHP_FEATURE_ID],
          ...stockImage,
          dbClient: "auto",
        }),
        viewOf({ serviceName: "db", serviceType: "mysql" }),
        viewOf({ serviceName: "pg", serviceType: "postgres" }),
        viewOf({ serviceName: "mssql", serviceType: "mssql" }),
      ]);
      const ids = (steps.get("web") ?? []).map((step) => step.id);
      expect(ids).toEqual(["service-lando.php:db-client:mysql", "service-lando.php:db-client:postgres"]);
      expect(steps.get("db")).toEqual([]);
    },
  );

  test("Given dbClient false, when the AppFeature applies, then it adds no db-client steps", () => {
    const steps = applyFeature([
      viewOf({
        serviceName: "web",
        serviceType: "php:8.2",
        featureIds: [PHP_FEATURE_ID],
        dbClient: false,
      }),
      viewOf({ serviceName: "db", serviceType: "mysql" }),
    ]);
    expect(steps.get("web")).toEqual([]);
  });

  test("Given an explicit client without siblings, when the AppFeature applies, then it still installs that client", () => {
    const steps = applyFeature([
      viewOf({
        serviceName: "web",
        serviceType: "php:8.2",
        featureIds: [PHP_FEATURE_ID],
        dbClient: "mariadb:11.4",
      }),
      viewOf({ serviceName: "cache", serviceType: "redis" }),
    ]);
    const installed = steps.get("web") ?? [];
    expect(installed).toHaveLength(1);
    expect(installed[0]?.id).toBe("service-lando.php:db-client:mariadb");
    expect(String(installed[0]?.command)).toContain("mariadb-client");
    expect(String(installed[0]?.command)).toContain("DEBIAN_FRONTEND=noninteractive");
    expect(String(installed[0]?.command)).not.toMatch(/[\r\n]/);
  });

  test("Given a custom image, when the AppFeature applies, then it skips install for valid auto and explicit values", () => {
    const autoSteps = applyFeature([
      viewOf({
        serviceName: "web",
        serviceType: "php:8.2",
        featureIds: [PHP_FEATURE_ID],
        image: "registry.example.com/php:8.2-custom",
        dbClient: "auto",
      }),
      viewOf({ serviceName: "db", serviceType: "mysql" }),
    ]);
    const explicitSteps = applyFeature([
      viewOf({
        serviceName: "web",
        serviceType: "php:8.2",
        featureIds: [PHP_FEATURE_ID],
        image: "registry.example.com/php:8.2-custom",
        dbClient: "postgres:16",
      }),
    ]);
    expect(autoSteps.get("web")).toEqual([]);
    expect(explicitSteps.get("web")).toEqual([]);
  });

  test("Given generated client steps, when inspecting commands, then they are single-line signed installs with build-key identity", () => {
    const [mysql, mongo] = phpDbClientBuildSteps([
      { family: "mysql", version: "8.4" },
      { family: "mongodb", version: "7" },
    ]);
    expect(mysql?.id).toBe("service-lando.php:db-client:mysql");
    expect(mysql?.phase).toBe("build");
    expect(mysql?.user).toBe("root");
    expect("privileged" in (mysql ?? {})).toBe(false);
    expect(mysql?.dependsOn).toEqual(["service-lando.php:prerequisites"]);
    expect(mongo?.user).toBe("root");
    expect("privileged" in (mongo ?? {})).toBe(false);
    expect(String(mysql?.command)).toContain("mysql-community-client");
    expect(String(mysql?.command)).toContain("mysql-8.4-lts");
    expect(String(mysql?.command)).not.toMatch(/[\r\n]/);
    expect(mysql?.buildKeyInputs).toMatchObject({
      dbClient: {
        family: "mysql",
        version: "8.4",
        source: { kind: "apt", package: "mysql-community-client" },
      },
    });

    expect(mongo?.id).toBe("service-lando.php:db-client:mongodb");
    expect(String(mongo?.command)).toContain(PHP_MONGOSH_RELEASE.artifacts.amd64.sha256);
    expect(String(mongo?.command)).toContain(PHP_MONGOSH_RELEASE.artifacts.arm64.url);
    expect(String(mongo?.command)).not.toMatch(/[\r\n]/);
    expect(mongo?.buildKeyInputs).toMatchObject({
      dbClient: {
        family: "mongodb",
        version: "7",
        source: { kind: "archive", packageVersion: PHP_MONGOSH_RELEASE.version },
      },
    });
  });

  test("Given different requested versions, when building steps, then buildKeyInputs change", () => {
    const [left] = phpDbClientBuildSteps([{ family: "postgres", version: "18" }]);
    const [right] = phpDbClientBuildSteps([{ family: "postgres", version: "19" }]);
    expect(left?.buildKeyInputs).not.toEqual(right?.buildKeyInputs);
    expect(String(left?.command)).toContain("postgresql-client-18");
    expect(String(right?.command)).toContain("postgresql-client-19");
  });

  const planPhpDbClientStep = async (
    db: NonNullable<LandofileShape["services"]>[ServiceName],
    family: "mariadb" | "postgres",
  ) => {
    const appPlan = await planMysqlApp({
      [ServiceName.make("app")]: { type: "php:8.3" },
      [ServiceName.make("db")]: db,
    });
    const app = appPlan.services[ServiceName.make("app")];
    if (app === undefined) throw new Error("PHP app service missing");
    return buildStepsFor(app).find((step) => step.id === `service-lando.php:db-client:${family}`);
  };

  test("Given postgres:19 and stock PHP auto selection, when planning an app, then it installs postgresql-client-19", async () => {
    const step = await planPhpDbClientStep({ type: "postgres:19" }, "postgres");
    expect(String(step?.command)).toContain("postgresql-client-19");
    expect(step?.buildKeyInputs).toMatchObject({
      dbClient: { family: "postgres", version: "19", source: { package: "postgresql-client-19" } },
    });
  });

  test("Given versioned postgres with a custom image, when planning an app, then PHP auto selection preserves the authored major", async () => {
    const step = await planPhpDbClientStep(
      { type: "postgres:18", image: "pgvector/pgvector:pg18" },
      "postgres",
    );
    expect(String(step?.command)).toContain("postgresql-client-18");
    expect(step?.buildKeyInputs).toMatchObject({
      dbClient: { family: "postgres", version: "18", source: { package: "postgresql-client-18" } },
    });
  });

  test("Given versioned postgres with a different official image, when planning an app, then PHP auto selection follows the official image series", async () => {
    const step = await planPhpDbClientStep({ type: "postgres:18", image: "postgres:19" }, "postgres");
    expect(String(step?.command)).toContain("postgresql-client-19");
    expect(step?.buildKeyInputs).toMatchObject({
      dbClient: { family: "postgres", version: "19", source: { package: "postgresql-client-19" } },
    });
  });

  test("Given versioned postgres with a replacement build, when planning an app, then PHP auto selection falls back to default", async () => {
    const step = await planPhpDbClientStep({ type: "postgres:19", build: { context: "." } }, "postgres");
    expect(String(step?.command)).toContain("postgresql-client-16");
    expect(step?.buildKeyInputs).toMatchObject({
      dbClient: { family: "postgres", version: "16", source: { package: "postgresql-client-16" } },
    });
  });

  test("Given mariadb:11.8 and stock PHP auto selection, when planning an app, then it installs the 11.8 client", async () => {
    const step = await planPhpDbClientStep({ type: "mariadb:11.8" }, "mariadb");
    expect(String(step?.command)).toContain("https://deb.mariadb.org/11.8/debian bookworm main");
    expect(String(step?.command)).toContain("APT::Update::Error-Mode=any");
    expect(String(step?.command)).toContain("'mariadb-client=1:11.8.*'");
    expect(step?.buildKeyInputs).toMatchObject({
      dbClient: { family: "mariadb", version: "11.8", source: { package: "mariadb-client" } },
    });
  });

  test("Given an uncataloged official MariaDB image, when planning an app, then PHP auto selection falls back to default", async () => {
    const step = await planPhpDbClientStep({ type: "mariadb", image: "mariadb:10.3" }, "mariadb");
    expect(String(step?.command)).toContain("https://deb.mariadb.org/11.4/debian bookworm main");
    expect(String(step?.command)).toContain("'mariadb-client=1:11.4.*'");
    expect(step?.buildKeyInputs).toMatchObject({
      dbClient: { family: "mariadb", version: "11.4", source: { package: "mariadb-client" } },
    });
  });

  test("Given stock PHP planning without AppFeature, when composing a single service, then it does not invent db-client steps", async () => {
    const plan = await composePhpPlan();
    expect(buildStepsFor(plan).map((step) => step.id)).not.toContain("service-lando.php:db-client:mysql");
  });

  test("the AppFeature id is the registered contribution", () => {
    expect(phpDbClientFeature.id).toBe(PHP_DB_CLIENT_FEATURE_ID);
    expect(phpDbClientFeature.activatedBy).toEqual({ services: { hasFeature: PHP_FEATURE_ID } });
    expect(phpDbClientFeature.selectors).toEqual({
      hasFeature: [PHP_FEATURE_ID],
      types: ["mariadb", "mongodb", "mysql", "mysql:8.0", "mysql:8.4", "mysql:9.7", "postgres"],
    });
  });
});
