import { expect, test } from "bun:test";

import { PortNumber, ServiceName } from "@lando/sdk/schema";

import { planMysqlApp } from "./support/mysql-planner.ts";

for (const type of ["mysql:8.0", "mysql:8.4", "mysql:9.7"]) {
  for (const hosts of [undefined, "db"]) {
    test(`Given ${type} and phpMyAdmin hosts=${hosts}, when planning, then it wires the sibling credentials and dependency`, async () => {
      const services = {
        [ServiceName.make("db")]: {
          type,
          port: PortNumber.make(13306),
          creds: { user: "alice", password: "db-secret", database: "example" },
          healthcheck: { kind: "command" as const, command: ["mysqladmin", "ping"] },
        },
        [ServiceName.make("pma")]: {
          type: "phpmyadmin",
          tls: { cert: false },
          ...(hosts === undefined ? {} : { hosts }),
        },
      };

      const plan = await planMysqlApp(services);

      const pma = plan.services[ServiceName.make("pma")];
      expect(pma?.environment).toMatchObject({
        PMA_HOSTS: "db",
        PMA_PORTS: "13306",
        PMA_USER: "alice",
        PMA_PASSWORD: "db-secret",
      });
      expect(pma?.dependsOn).toContainEqual({
        service: ServiceName.make("db"),
        condition: "service_healthy",
        required: true,
      });
    });
  }
}

test("aligns phpMyAdmin ports with authored host order, duplicates, and external hosts", async () => {
  const plan = await planMysqlApp({
    [ServiceName.make("zdb")]: { type: "mysql", port: PortNumber.make(13306) },
    [ServiceName.make("adb")]: {
      type: "mariadb",
      port: PortNumber.make(23306),
      environment: { MYSQL_TCP_PORT: "23306" },
    },
    [ServiceName.make("pma")]: {
      type: "phpmyadmin",
      tls: { cert: false },
      hosts: ["zdb", "remote.example.com", "adb", "zdb"],
      creds: { user: "lando", password: "lando" },
    },
  });
  expect(plan.services[ServiceName.make("pma")]?.environment).toMatchObject({
    PMA_HOSTS: "zdb,remote.example.com,adb,zdb",
    PMA_PORTS: "13306,3306,23306,13306",
  });
});

test("aligns discovered MySQL and MariaDB ports with sorted hosts", async () => {
  const plan = await planMysqlApp({
    [ServiceName.make("zdb")]: { type: "mysql", port: PortNumber.make(13306) },
    [ServiceName.make("adb")]: {
      type: "mariadb",
      port: PortNumber.make(23306),
      environment: { MYSQL_TCP_PORT: "23306" },
    },
    [ServiceName.make("pma")]: { type: "phpmyadmin", tls: { cert: false } },
  });
  expect(plan.services[ServiceName.make("pma")]?.environment).toMatchObject({
    PMA_HOSTS: "adb,zdb",
    PMA_PORTS: "23306,13306",
  });
});
