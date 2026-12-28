import { describe, expect, test } from "bun:test";
import { effectiveToolingForPlan } from "@lando/engine/planner/effective-tooling";
import { ServiceName, landoServiceHomeStoreName as homeStoreName } from "@lando/sdk/schema";
import { Schema } from "effect";

import { mysqlServiceType } from "../src/services/mysql.ts";
import { planMysqlApp } from "./support/mysql-planner.ts";

describe("MySQL managed versions", () => {
  test.each([
    ["mysql", "mysql:8.0"],
    ["mysql:8.0", "mysql:8.0"],
    ["mysql:8.4", "mysql:8.4"],
    ["mysql:9.7", "mysql:9.7"],
  ] as const)("Given %s, when planning, then it is a mysql service running %s", async (type, ref) => {
    const appPlan = await planMysqlApp({ [ServiceName.make("db")]: { type } });

    expect(appPlan.services[ServiceName.make("db")]?.type).toBe("mysql");
    expect(appPlan.services[ServiceName.make("db")]?.artifact).toEqual({ kind: "ref", ref });
    expect(appPlan.identity?.ownerKey).toBeDefined();
    expect(effectiveToolingForPlan(appPlan)?.mysql?.service).toBe("db");
  });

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

  test.each(["mysql:8.0.36", "docker.io/library/mysql:8.0-debian", `mysql@sha256:${"ab".repeat(32)}`])(
    "Given mysql:8.0 with the official image %s, when planning, then it runs that image the way it runs its own",
    async (image) => {
      const db = ServiceName.make("db");
      const settings = { extraArgs: ["--max-connections=77"], cnf: { max_allowed_packet: "256M" } };
      const [pinned, own] = await Promise.all(
        [{ image }, {}].map(async (authored) => {
          const plan = await planMysqlApp({ [db]: { type: "mysql:8.0", ...settings, ...authored } });
          return plan.services[db];
        }),
      );

      expect(pinned?.type).toBe("mysql");
      expect(pinned?.artifact).toEqual({ kind: "ref", ref: image });
      expect(pinned?.command).toEqual(own?.command);
      expect(pinned?.command).toContain("--socket=/var/run/mysqld/mysqld.sock");
      expect(pinned?.command).toContain("--skip-log-bin");
      expect(pinned?.healthcheck).toEqual(own?.healthcheck);
    },
  );

  test("Given mysql:8.4 with a custom image, when planning, then the image keeps its own command", async () => {
    const db = ServiceName.make("db");
    const plan = await planMysqlApp({ [db]: { type: "mysql:8.4", image: "example/mysql:8", home: false } });

    expect(plan.services[db]?.artifact).toEqual({ kind: "ref", ref: "example/mysql:8" });
    expect(plan.services[db]?.command).toBeUndefined();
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
