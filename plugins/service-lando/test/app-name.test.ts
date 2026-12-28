import { describe, expect, test } from "bun:test";
import { DEFAULT_PASSWORD } from "@lando/sdk/secrets";

import { mysqlServiceType } from "../src/services/mysql.ts";
import { type ComposeServicePlanArgs, composeServicePlan } from "./support/compose-harness.ts";

describe("app-name consumers", () => {
  test.each([
    { appName: "authored", dataName: undefined, data: "authored" },
    { appName: "renamed", dataName: "original", data: "original" },
  ])("keeps credentials under $data when the app is $appName", async ({ appName, dataName, data }) => {
    const args = {
      serviceType: mysqlServiceType,
      service: { type: "mysql" },
      serviceName: "db",
      appRoot: "/srv/fallback",
      metadata: { resolvedAt: "2026-10-02T00:00:00Z", source: "/srv/fallback/.lando.yml", runtime: 4 },
      appName,
      ...(dataName === undefined ? {} : { dataName }),
    } satisfies ComposeServicePlanArgs;

    const plan = await composeServicePlan(args);

    expect(plan.environment.MYSQL_DATABASE).toBe(data);
    expect(plan.environment.LANDO_APP_NAME).toBe(appName);
    expect(plan.environment.MYSQL_ROOT_PASSWORD).toBe(DEFAULT_PASSWORD);
    expect(plan.mounts.find((mount) => mount.type === "volume")?.store).toBe(`lando-${data}--db--mysql-data`);
  });
});
