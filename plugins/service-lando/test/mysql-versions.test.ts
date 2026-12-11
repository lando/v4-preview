import { describe, expect, test } from "bun:test";
import { effectiveToolingForPlan } from "@lando/engine/planner/effective-tooling";
import { LandofileValidationError } from "@lando/sdk/errors";
import { ServiceName, landoServiceHomeStoreName as homeStoreName } from "@lando/sdk/schema";
import { Schema } from "effect";

import { mysqlServiceType } from "../src/services/mysql.ts";
import { planMysqlApp } from "./support/mysql-planner.ts";

describe("MySQL managed versions", () => {
  test.each([
    ["mysql", "mysql", "mysql:8.0"],
    ["mysql:8.0", "mysql:8.0", "mysql:8.0"],
    ["mysql:8.4", "mysql:8.4", "mysql:8.4"],
    ["mysql:9.7", "mysql:9.7", "mysql:9.7"],
  ] as const)(
    "Given %s, when planning, then it retains type %s and artifact %s",
    async (type, expectedType, ref) => {
      const appPlan = await planMysqlApp({ [ServiceName.make("db")]: { type } });

      expect(appPlan.services[ServiceName.make("db")]?.type).toBe(expectedType);
      expect(appPlan.services[ServiceName.make("db")]?.artifact).toEqual({ kind: "ref", ref });
      expect(appPlan.identity?.ownerKey).toBeDefined();
      expect(effectiveToolingForPlan(appPlan)?.mysql?.service).toBe("db");
    },
  );

  test("Given an unsupported MySQL suffix, when planning, then it fails closed", async () => {
    const planned = planMysqlApp({ [ServiceName.make("db")]: { type: "mysql:5.7" } });

    await expect(planned).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: [
        expect.objectContaining({
          path: ["services", "db", "type"],
          message: expect.stringMatching(/unsupported version 5\.7.*8\.0, 8\.4, 9\.7/i),
        }),
      ],
    });
  });

  test("Given a versioned MySQL type and image, when planning, then it rejects conflicting intent", async () => {
    const planned = planMysqlApp({
      [ServiceName.make("db")]: { type: "mysql:8.4", image: "mysql:9.7" },
    });

    const failure = await planned.catch((error: unknown) => {
      if (!(error instanceof LandofileValidationError)) throw error;
      return error;
    });
    if (!(failure instanceof LandofileValidationError)) throw new Error("Expected validation failure");
    expect(failure.issues[0]?.path).toEqual(["services", "db", "image"]);
    expect(failure.issues[0]?.message).toMatch(/versioned MySQL type.*image/);
    expect(failure.issues[0]?.suggestion).toContain("Remove image or use unversioned type: mysql");
  });

  test("Given two MySQL services, when planning, then their stores are isolated and version-independent", async () => {
    const appPlan = await planMysqlApp({
      [ServiceName.make("db")]: { type: "mysql:8.0" },
      [ServiceName.make("analytics")]: { type: "mysql:9.7" },
    });
    const dbStore = appPlan.services[ServiceName.make("db")]?.mounts
      .filter((mount) => mount.type === "volume")
      .find((mount) => mount.target === "/var/lib/mysql")?.store;
    const analyticsStore = appPlan.services[ServiceName.make("analytics")]?.mounts
      .filter((mount) => mount.type === "volume")
      .find((mount) => mount.target === "/var/lib/mysql")?.store;

    expect(dbStore).toBe("lando-mysql-versions--db--mysql-data");
    expect(analyticsStore).toBe("lando-mysql-versions--analytics--mysql-data");
    expect(dbStore).not.toContain("8.0");
    expect(analyticsStore).not.toContain("9.7");
    expect(appPlan.stores.map((store) => store.name)).toEqual([
      homeStoreName("mysql-versions", "db", "root"),
      "lando-mysql-versions--db--mysql-data",
      homeStoreName("mysql-versions", "analytics", "root"),
      "lando-mysql-versions--analytics--mysql-data",
    ]);
  });

  test("Given one MySQL service across versions, when planning, then its store identity is stable", async () => {
    const mysql80 = await planMysqlApp({ [ServiceName.make("db")]: { type: "mysql:8.0" } });
    const mysql97 = await planMysqlApp({ [ServiceName.make("db")]: { type: "mysql:9.7" } });

    expect(
      mysql80.services[ServiceName.make("db")]?.mounts
        .filter((mount) => mount.type === "volume")
        .find((mount) => mount.target === "/var/lib/mysql")?.store,
    ).toBe(
      mysql97.services[ServiceName.make("db")]?.mounts
        .filter((mount) => mount.type === "volume")
        .find((mount) => mount.target === "/var/lib/mysql")?.store,
    );
  });

  test("Given the MySQL service schema, when decoding an unknown key, then it rejects it", () => {
    const decoded = Schema.decodeUnknownResult(mysqlServiceType.schema, { onExcessProperty: "error" })({
      type: "mysql",
      unsupported: true,
    });

    expect(decoded._tag).toBe("Failure");
  });
});
