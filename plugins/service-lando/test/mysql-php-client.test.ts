import { describe, expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";

import { planMysqlApp } from "./support/mysql-planner.ts";

const buildStepsFor = (extensions: Readonly<Record<string, unknown>>) => {
  const BuildSteps = Schema.Struct({
    buildSteps: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.optionalKey(Schema.String),
          command: Schema.Unknown,
          buildKeyInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      ),
    ),
  });
  return Schema.decodeUnknownSync(BuildSteps)(extensions["@lando/core/service-features"]).buildSteps ?? [];
};

describe("MySQL PHP client selection", () => {
  test("Given MySQL 9.7 and stock PHP auto selection, when planning, then the 9.7 client source is selected", async () => {
    const appPlan = await planMysqlApp({
      [ServiceName.make("app")]: { type: "php:8.3" },
      [ServiceName.make("db")]: { type: "mysql:9.7" },
    });
    const app = appPlan.services[ServiceName.make("app")];
    if (app === undefined) throw new Error("PHP app service missing");
    const mysqlStep = buildStepsFor(app.extensions).find(
      (step) => step.id === "service-lando.php:db-client:mysql",
    );

    expect(String(mysqlStep?.command)).toContain("mysql-9.7-lts");
    expect(String(mysqlStep?.command)).toContain("dpkg --print-architecture");
    expect(String(mysqlStep?.command)).toContain("Supported: amd64");
    expect(String(mysqlStep?.command)).toContain("BCA43417C3B485DD128EC6D4B7B3B788A8D3785C");
    expect(mysqlStep?.buildKeyInputs).toMatchObject({
      dbClient: {
        family: "mysql",
        version: "9.7",
        source: {
          architectures: ["amd64", "arm64"],
          verification: { kind: "apt-release-signature" },
        },
      },
    });
  });

  test("Given a custom MySQL image and explicit PHP client, when planning, then it preserves both choices", async () => {
    const customImage = `example/mysql-custom@sha256:${"deadbeef".repeat(8)}`;
    const appPlan = await planMysqlApp({
      [ServiceName.make("app")]: { type: "php:8.3", dbClient: "mysql:9.7" },
      [ServiceName.make("db")]: { type: "mysql", image: customImage, home: false },
    });
    const app = appPlan.services[ServiceName.make("app")];
    const db = appPlan.services[ServiceName.make("db")];
    if (app === undefined || db === undefined) throw new Error("planned services missing");
    const mysqlStep = buildStepsFor(app.extensions).find(
      (step) => step.id === "service-lando.php:db-client:mysql",
    );

    expect(db.type).toBe("mysql");
    expect(db.artifact).toEqual({ kind: "ref", ref: customImage });
    expect(String(mysqlStep?.command)).toContain("mysql-9.7-lts");
  });

  test.each([
    { type: "mysql", image: `example/mysql-custom@sha256:${"deadbeef".repeat(8)}` },
    ...["mysql", "mysql:9", "mysql:lts", "docker.io/library/mysql:innovation"].map((image) => ({
      type: "mysql:8.0",
      image,
    })),
  ])(
    "Given $type running $image and PHP auto selection, when planning, then it requires an explicit client",
    async ({ type, image }) => {
      const planned = planMysqlApp({
        [ServiceName.make("app")]: { type: "php:8.3" },
        [ServiceName.make("db")]: { type, image, home: false },
      });

      await expect(planned).rejects.toMatchObject({
        _tag: "LandofileValidationError",
        issues: [
          {
            path: ["services", "app", "dbClient"],
            message:
              "Automatic client selection on app failed because Lando can't tell which MySQL version db's image runs.",
            suggestion:
              "Set services.app.dbClient to the version db runs (mysql:8.0, mysql:8.4, or mysql:9.7), or false to install no client.",
          },
        ],
      });
    },
  );

  test.each([
    ["mysql", "mysql:8.0.36", "8.0"],
    ["mysql", "docker.io/library/mysql:8.4.3-oraclelinux9", "8.4"],
    ["mysql:8.0", "mysql:8.4.3", "8.4"],
    ["mysql:8.4", "example/mysql:latest", "8.4"],
    ["mysql:8.4", `mysql@sha256:${"deadbeef".repeat(8)}`, "8.4"],
  ])("Given %s running %s, when planning, then PHP gets the %s client", async (type, image, version) => {
    const plan = await planMysqlApp({
      [ServiceName.make("app")]: { type: "php:8.3" },
      [ServiceName.make("db")]: { type, image, home: false },
    });
    const app = plan.services[ServiceName.make("app")];
    if (app === undefined) throw new Error("PHP app service missing");
    const clients = buildStepsFor(app.extensions).filter(
      (step) => step.id === "service-lando.php:db-client:mysql",
    );
    expect(clients).toMatchObject([{ buildKeyInputs: { dbClient: { family: "mysql", version } } }]);
  });

  test("Given an official MySQL image with no matching client, when planning, then the message names its version", async () => {
    const planned = planMysqlApp({
      [ServiceName.make("app")]: { type: "php:8.3" },
      [ServiceName.make("db")]: { type: "mysql", image: "mysql:5.7.44" },
    });

    await expect(planned).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: [
        {
          path: ["services", "app", "dbClient"],
          message: 'Automatic client selection on app failed for database service "db" running MySQL 5.7.',
          suggestion:
            "Set dbClient: false on the PHP service or check compatibility before choosing one of mysql:8.0, mysql:8.4, mysql:9.7.",
        },
      ],
    });
  });

  test("Given mixed MySQL series, when planning, then each automatic PHP service is told which clients to choose from", async () => {
    const planned = planMysqlApp({
      [ServiceName.make("app")]: { type: "php:8.3" },
      [ServiceName.make("worker")]: { type: "php:8.3", dbClient: "auto" },
      [ServiceName.make("chosen")]: { type: "php:8.3", dbClient: "mysql:8.0" },
      [ServiceName.make("db")]: { type: "mysql:8.4" },
      [ServiceName.make("replica")]: { type: "mysql:8.4" },
      [ServiceName.make("legacy")]: { type: "mysql:8.0" },
    });

    await expect(planned).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: ["app", "worker"].map((name) => ({
        path: ["services", name, "dbClient"],
        message:
          "Automatic client selection on app, worker failed because db runs MySQL 8.4, replica runs MySQL 8.4, and legacy runs MySQL 8.0.",
        suggestion: `Set services.${name}.dbClient to mysql:8.4 or mysql:8.0, or false to install no client.`,
      })),
    });
  });

  test.each(["mysql:8.4", "mysql:8.0"])(
    "Given mixed MySQL series, when dbClient is the suggested %s, then the app plans with that client",
    async (dbClient) => {
      const plan = await planMysqlApp({
        [ServiceName.make("app")]: { type: "php:8.3", dbClient },
        [ServiceName.make("db")]: { type: "mysql:8.4" },
        [ServiceName.make("legacy")]: { type: "mysql:8.0" },
      });
      const app = plan.services[ServiceName.make("app")];
      if (app === undefined) throw new Error("PHP app service missing");
      const clients = buildStepsFor(app.extensions).filter(
        (step) => step.id === "service-lando.php:db-client:mysql",
      );
      expect(clients).toMatchObject([
        { buildKeyInputs: { dbClient: { version: dbClient.slice("mysql:".length) } } },
      ]);
    },
  );
});
