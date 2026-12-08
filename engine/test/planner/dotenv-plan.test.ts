import { expect, test } from "bun:test";
import { emptyProvenance } from "@lando/landofile/provenance";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { withValueOrigins } from "@lando/sdk/landofile";
import { CurrentExecutableAppPlan, type ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result, Schema } from "effect";
import { adoptDotenvFiles } from "../../src/planner/dotenv.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as Planner from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const root = process.cwd();

const planIn = (appRoot: string, landofile: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const compiled = yield* compileTestLandofile({ name: "dotenv-plan", ...landofile }, appRoot);
    const planner = yield* AppPlanner;
    return yield* planner.plan(compiled, TestRuntimeProvider.capabilities);
  }).pipe(
    Effect.provide(Planner.layer.pipe(Layer.provide(pathsServiceLayer()))),
    Effect.provide(Registry.layer),
  );

const plan = (landofile: Readonly<Record<string, unknown>>) => planIn(root, landofile);

const database = (): ServiceConfig => ({ type: "mariadb:11.4" });

test("resolves peer port and credential expressions into dotenv text", async () => {
  // Given a service that reads its database facts at plan time.
  const planned = await Effect.runPromise(
    plan({
      services: {
        web: {
          type: "php:8.3",
          dotenv: {
            values: {
              DB_HOST: "database",
              DB_PORT: "{{ services.database.port }}",
              DB_USERNAME: "{{ services.database.creds.user }}",
            },
          },
        },
        database: database(),
      },
    }),
  );
  // When the plan carries the resolved file.
  const web = planned.services[ServiceName.make("web")];
  const peer = planned.services[ServiceName.make("database")];
  const peerConnection = peer?.connection;
  const peerPort = String(peerConnection === undefined ? peer?.plannedPort : peerConnection.port);
  const peerUser = String(peerConnection?.creds.user);
  // Then every value is literal text and the file defaults to .env.
  expect(web?.dotenv).toEqual({
    file: ".env",
    values: { DB_HOST: "database", DB_PORT: peerPort, DB_USERNAME: peerUser },
  });
  expect(peer?.dotenv).toBeUndefined();
});

test("coerces a boolean peer expression to dotenv text at plan scope", async () => {
  const planned = await Effect.runPromise(
    plan({
      services: {
        web: { type: "php:8.3", dotenv: { values: { MATCH: "{{ eq(services.database.port, 3306) }}" } } },
        database: database(),
      },
    }),
  );
  expect(planned.services[ServiceName.make("web")]?.dotenv?.values.MATCH).toBe("true");
});

test("canonicalizes a declared dotenv file and keeps a service-level override", async () => {
  const planned = await Effect.runPromise(
    plan({
      services: {
        web: { type: "php:8.3", dotenv: { file: "./config//app.env", values: { A: "1" } } },
      },
    }),
  );
  expect(planned.services[ServiceName.make("web")]?.dotenv).toEqual({
    file: "config/app.env",
    values: { A: "1" },
  });
});

test("merges disjoint declarations of one file into every declaring service", async () => {
  // Given two services that each declare a different key of the same file.
  const planned = await Effect.runPromise(
    plan({
      services: {
        appserver: { type: "php:8.3", dotenv: { values: { A: "1" } } },
        worker: { type: "php:8.3", via: "cli", dotenv: { values: { B: "2" } } },
      },
    }),
  );
  // Then both plans state the file's merged content, so neither depends on --service.
  expect(planned.services[ServiceName.make("appserver")]?.dotenv).toEqual({
    file: ".env",
    values: { A: "1", B: "2" },
  });
  expect(planned.services[ServiceName.make("worker")]?.dotenv).toEqual({
    file: ".env",
    values: { A: "1", B: "2" },
  });
});

test("reports disagreeing values on the later declaring service", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      plan({
        services: {
          a: { type: "php:8.3", dotenv: { values: { KEEP: "one" } } },
          b: { type: "php:8.3", dotenv: { values: { KEEP: "two" } } },
        },
      }),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected an agreement failure");
  if (result.failure._tag !== "LandofileValidationError") throw result.failure;
  expect(result.failure).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [
      {
        path: ["services", "b", "dotenv", "values", "KEEP"],
        message: expect.stringContaining("disagree on its value"),
      },
    ],
  });
});

test("reports disagreeing seeds for one file", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      plan({
        services: {
          a: { type: "php:8.3", dotenv: { seed: ".env.example", values: { A: "1" } } },
          b: { type: "php:8.3", dotenv: { seed: ".env.other", values: { B: "2" } } },
        },
      }),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a seed agreement failure");
  if (result.failure._tag !== "LandofileValidationError") throw result.failure;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["services", "b", "dotenv", "seed"],
      message: "Services a and b declare different seed files for .env.",
    },
  ]);
});

test("merges an inherited object name as an ordinary dotenv key", async () => {
  // Given two services that agree on a key named like Object.prototype.constructor.
  const planned = await Effect.runPromise(
    plan({
      services: {
        appserver: { type: "php:8.3", dotenv: { values: { constructor: "same" } } },
        worker: { type: "php:8.3", via: "cli", dotenv: { values: { constructor: "same" } } },
      },
    }),
  );
  // Then it is planned as a value, not mistaken for an inherited member.
  const values = planned.services[ServiceName.make("appserver")]?.dotenv?.values;
  expect(values).toBeDefined();
  expect(Object.hasOwn(values ?? {}, "constructor")).toBe(true);
  expect(Object.entries(values ?? {}).find(([key]) => key === "constructor")?.[1]).toBe("same");
  expect(planned.services[ServiceName.make("worker")]?.dotenv?.values).toEqual(values);
});

test.each([
  [{ file: ".lando.yml", values: { A: "1" } }, "dotenv", "file", "cannot be a Landofile"],
  [{ file: ".LANDO.YML", values: { A: "1" } }, "dotenv", "file", "cannot be a Landofile"],
  [{ file: "nested/.lando.yml", values: { A: "1" } }, "dotenv", "file", "cannot be a Landofile"],
  [
    { file: "config/x.env", seed: "./config//x.env", values: { A: "1" } },
    "dotenv",
    "seed",
    "cannot be the dotenv file",
  ],
  [{ values: { BAD: "a\u0001b" } }, "dotenv", "values", "control character"],
] as const)("refuses %j with a located issue", async (dotenv, _scope, leaf, message) => {
  const result = await Effect.runPromise(
    Effect.result(plan({ services: { web: { type: "php:8.3", dotenv } } })),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a dotenv refusal");
  if (result.failure._tag !== "LandofileValidationError") throw result.failure;
  const issue = result.failure.issues[0];
  expect(issue?.message).toContain(message);
  expect(issue?.path.slice(0, 2)).toEqual(["services", "web"]);
  expect(issue?.path.at(-1)).toBe(leaf === "file" ? "file" : leaf === "seed" ? "seed" : "BAD");
});

test("refuses a peer secret that would be written into the dotenv file", async () => {
  // Given a database password delivered as a secret binding.
  const result = await Effect.runPromise(
    Effect.result(
      plan({
        services: {
          database: { type: "mariadb:11.4", creds: { password: "${secret:DB}" } },
          web: {
            type: "php:8.3",
            dotenv: { values: { DB_PASSWORD: "{{ services.database.creds.password }}" } },
          },
        },
      }),
    ),
  );
  // Then planning refuses the descriptor instead of lowering a secret into a project file.
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a secret-binding refusal");
  expect(result.failure).toMatchObject({
    _tag: "ConfigExpressionError",
    path: ["services", "web", "dotenv", "values", "DB_PASSWORD"],
    message: expect.stringContaining("secret reference"),
  });
});

test("keeps a secret database password as a runtime binding beside the dotenv settings", async () => {
  // Given the Laravel recipe's shape: DB_* in the dotenv block and the password in the environment.
  const planned = await Effect.runPromise(
    plan({
      services: {
        database: { type: "mariadb:11.4", creds: { password: "${secret:DB}" } },
        appserver: {
          type: "php:8.4",
          environment: { DB_PASSWORD: "{{ services.database.creds.password }}" },
          dotenv: {
            seed: ".env.example",
            values: {
              DB_CONNECTION: "mysql",
              DB_HOST: "database",
              DB_PORT: "{{ services.database.port }}",
              DB_DATABASE: "{{ services.database.creds.database }}",
              DB_USERNAME: "{{ services.database.creds.user }}",
            },
          },
        },
      },
    }),
  );
  // Then the password stays a deferred descriptor and never reaches the file Lando writes.
  const appserver = planned.services[ServiceName.make("appserver")];
  expect(appserver?.environment.DB_PASSWORD).toEqual({ _tag: "SecretRef", reference: "DB" });
  expect(Object.hasOwn(appserver?.dotenv?.values ?? {}, "DB_PASSWORD")).toBe(false);
  expect(Object.keys(appserver?.dotenv?.values ?? {}).sort()).toEqual([
    "DB_CONNECTION",
    "DB_DATABASE",
    "DB_HOST",
    "DB_PORT",
    "DB_USERNAME",
  ]);
});

test("a schedule companion does not inherit the parent's dotenv", async () => {
  const planned = await Effect.runPromise(
    plan({
      services: {
        appserver: {
          type: "php:8.3",
          dotenv: { values: { A: "1" } },
          schedule: [{ name: "tick", every: "* * * * *", run: ["true"] }],
        },
      },
    }),
  );
  expect(planned.services[ServiceName.make("appserver")]?.dotenv?.values).toEqual({ A: "1" });
  expect(planned.services[ServiceName.make("appserver-schedule")]?.dotenv).toBeUndefined();
});

test("a second plan carries the same merged dotenv content", async () => {
  const landofile = {
    services: {
      appserver: { type: "php:8.3", dotenv: { seed: ".env.example", values: { A: "1" } } },
      worker: { type: "php:8.3", via: "cli", dotenv: { values: { B: "2" } } },
    },
  } as const;
  const first = await Effect.runPromise(plan(landofile));
  const second = await Effect.runPromise(plan(landofile));
  expect(second.services[ServiceName.make("worker")]?.dotenv).toEqual(
    first.services[ServiceName.make("worker")]?.dotenv,
  );
  expect(second.services[ServiceName.make("appserver")]?.dotenv).toEqual({
    file: ".env",
    seed: ".env.example",
    values: { A: "1", B: "2" },
  });
});

test("refuses a dotenv file that is a loaded Landofile include fragment", async () => {
  // Given planning provenance that records a local include fragment as a source.
  const appRoot = "/workspace/dotenv-source";
  const plan = Schema.decodeUnknownSync(CurrentExecutableAppPlan)({
    valueModel: 1,
    id: "app",
    name: "app",
    slug: "app",
    root: appRoot,
    provider: "lando",
    services: {
      web: {
        name: "web",
        type: "php:8.3",
        provider: "lando",
        environment: {},
        mounts: [],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: ".lando.yml", runtime: 4 },
        extensions: {},
        dotenv: { file: "config/services.yml", values: { A: "1" } },
      },
    },
    routes: [],
    stores: [],
    fileSync: [],
    metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: ".lando.yml", runtime: 4 },
    extensions: {},
  });
  const provenance = {
    ...emptyProvenance(
      withValueOrigins({}, () => ({ file: `${appRoot}/.lando.yml`, layer: "canonical" as const, path: [] }))
        .origins,
    ),
    landofilePath: `${appRoot}/.lando.yml`,
    documents: [
      {
        file: `${appRoot}/config/services.yml`,
        layer: "canonical" as const,
        form: "yaml" as const,
        content: "",
        document: {},
        digest: landofileSourceDigest(new Uint8Array()),
      },
    ],
  };
  // When planning adopts the dotenv files.
  const result = await Effect.runPromise(Effect.result(adoptDotenvFiles(plan, provenance)));
  // Then the loaded fragment is refused with a located issue.
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a source refusal");
  if (result.failure._tag !== "LandofileValidationError") throw result.failure;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["services", "web", "dotenv", "file"],
      message: expect.stringContaining("cannot be a Landofile Lando loads (config/services.yml)"),
    },
  ]);
});

test("refuses dotenv files that differ only by letter case", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      plan({
        services: {
          a: { type: "php:8.3", dotenv: { file: ".env", values: { A: "1" } } },
          b: { type: "php:8.3", dotenv: { file: ".ENV", values: { B: "2" } } },
        },
      }),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a case refusal");
  if (result.failure._tag !== "LandofileValidationError") throw result.failure;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["services", "b", "dotenv", "file"],
      message: expect.stringContaining("differ only by letter case"),
    },
  ]);
});

test("names the actual declarers when three services disagree on a key", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      plan({
        services: {
          a: { type: "php:8.3", dotenv: { values: { OTHER: "x" } } },
          b: { type: "php:8.3", dotenv: { values: { KEEP: "one" } } },
          c: { type: "php:8.3", dotenv: { values: { KEEP: "two" } } },
        },
      }),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected an agreement failure");
  if (result.failure._tag !== "LandofileValidationError") throw result.failure;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["services", "c", "dotenv", "values", "KEEP"],
      message: "Services b and c both keep KEEP in .env but disagree on its value.",
    },
  ]);
});

test("names the actual declarers when three services disagree on a seed", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      plan({
        services: {
          a: { type: "php:8.3", dotenv: { values: { OTHER: "x" } } },
          b: { type: "php:8.3", dotenv: { seed: ".env.one", values: { KEEP: "one" } } },
          c: { type: "php:8.3", dotenv: { seed: ".env.two", values: { KEEP: "one" } } },
        },
      }),
    ),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a seed agreement failure");
  if (result.failure._tag !== "LandofileValidationError") throw result.failure;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["services", "c", "dotenv", "seed"],
      message: "Services b and c declare different seed files for .env.",
    },
  ]);
});
