import { DATABASE_FAMILY_DEFAULT_PORTS } from "@lando/sdk/database-creds";
import { AbsolutePath, AppId, PortNumber, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { familyFromServiceType } from "../../src/families.ts";

export const sourcePlan = (root: string, type = "mysql:8.0", names: readonly string[] = ["database"]) => {
  const provider = ProviderId.make("test");
  return makeAppPlanFixture({
    id: AppId.make("shop"),
    name: "shop",
    slug: "shop",
    root: AbsolutePath.make(root),
    provider,
    services: Object.fromEntries(
      names.map((name) => [
        ServiceName.make(name),
        makeServicePlanFixture({
          name: ServiceName.make(name),
          type,
          provider,
          connection: {
            family: familyFromServiceType(type) ?? "mysql",
            port: PortNumber.make(DATABASE_FAMILY_DEFAULT_PORTS[familyFromServiceType(type) ?? "mysql"]),
            creds: { user: "source-user", password: "source-secret", database: "source-db" },
          },
          environment: {
            MYSQL_USER: "source-user",
            MYSQL_PASSWORD: "source-secret",
            MYSQL_DATABASE: "source-db",
            POSTGRES_USER: "source-user",
            POSTGRES_PASSWORD: "source-secret",
            POSTGRES_DB: "source-db",
            MONGO_INITDB_ROOT_USERNAME: "source-user",
            MONGO_INITDB_ROOT_PASSWORD: "source-secret",
            MONGO_INITDB_DATABASE: "source-db",
          },
        }),
      ]),
    ),
    primaryService: undefined,
  });
};
