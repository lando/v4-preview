import { describe, expect, test } from "bun:test";
import { DatabaseConnection, PortNumber } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { runAppFeatureContract } from "@lando/sdk/test";
import { Effect } from "effect";

import { mailpitWireFeature } from "../src/app-features/mailpit.ts";
import { adminerWireFeature } from "../src/services/adminer.ts";
import { nginxPhpFpmWireFeature } from "../src/services/nginx.ts";
import { phpDbClientFeature } from "../src/services/php-db-client.ts";
import { PHP_FEATURE_ID } from "../src/services/php-feature.ts";
import { phpMyAdminWireFeature } from "../src/services/phpmyadmin.ts";
import { phpResolution } from "./support/php-resolution.ts";

describe("service-lando catalog x app-feature contract suite", () => {
  const phpService = {
    serviceName: "appserver",
    serviceType: "php:8.3",
    base: "lando" as const,
    featureIds: [PHP_FEATURE_ID],
    normalizedConfig: { type: "php:8.3", via: "fpm" },
    resolutionMetadata: phpResolution({ type: "php:8.3", via: "fpm" }).metadata,
  };

  test("mailpit-style php SMTP app feature satisfies runAppFeatureContract", async () => {
    const mailpitSmtp: AppFeatureDefinition = {
      id: "service-lando.mailpit.smtp",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      selectors: { types: ["php"] },
      requires: { globalServices: ["mailpit"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachSelected((service) => {
            service.addEnv("MAIL_HOST", "mailpit.global.internal");
            service.addEnv("MAIL_PORT", "1025");
          });
        }),
    };

    return expect(
      Effect.runPromise(
        runAppFeatureContract({
          feature: mailpitSmtp,
          services: [
            { serviceName: "appserver", serviceType: "php", base: "lando", framework: "drupal" },
            { serviceName: "node", serviceType: "node", base: "lando" },
          ],
        }),
      ),
    ).resolves.toBeUndefined();
  });

  test("shipped phpmyadmin wire feature satisfies runAppFeatureContract", async () => {
    return expect(
      Effect.runPromise(
        runAppFeatureContract({
          feature: phpMyAdminWireFeature,
          services: [
            { serviceName: "pma", serviceType: "phpmyadmin", base: "lando" },
            {
              serviceName: "database",
              serviceType: "mysql",
              base: "lando",
              connection: DatabaseConnection.make({
                family: "mysql",
                port: PortNumber.make(3306),
                creds: {
                  user: "app",
                  database: "app",
                  password: { _tag: "SecretRef", reference: "DB_PASSWORD" },
                },
              }),
            },
          ],
        }),
      ),
    ).resolves.toBeUndefined();
  });

  test("shipped adminer wire feature satisfies runAppFeatureContract", async () => {
    return expect(
      Effect.runPromise(
        runAppFeatureContract({
          feature: adminerWireFeature,
          services: [
            { serviceName: "adminer", serviceType: "adminer", base: "lando" },
            {
              serviceName: "database",
              serviceType: "postgres",
              base: "lando",
              connection: DatabaseConnection.make({
                family: "postgres",
                port: PortNumber.make(5432),
                creds: {
                  user: "app",
                  database: "app",
                  password: { _tag: "SecretRef", reference: "DB_PASSWORD" },
                },
              }),
            },
          ],
        }),
      ),
    ).resolves.toBeUndefined();
  });
  test("shipped nginx php-fpm wire feature satisfies runAppFeatureContract", async () => {
    return expect(
      Effect.runPromise(
        runAppFeatureContract({
          feature: nginxPhpFpmWireFeature,
          services: [
            phpService,
            {
              serviceName: "edge",
              serviceType: "nginx",
              base: "lando",
              normalizedConfig: { type: "nginx", backend: "appserver" },
            },
            { serviceName: "db", serviceType: "mariadb", base: "lando" },
          ],
        }),
      ),
    ).resolves.toBeUndefined();
  });

  test("shipped mailpit wire feature satisfies runAppFeatureContract", async () => {
    return expect(
      Effect.runPromise(
        runAppFeatureContract({
          feature: mailpitWireFeature,
          services: [{ serviceName: "mail", serviceType: "mailpit", base: "lando" }, phpService],
        }),
      ),
    ).resolves.toBeUndefined();
  });

  test("shipped php db-client feature satisfies runAppFeatureContract", async () => {
    return expect(
      Effect.runPromise(
        runAppFeatureContract({
          feature: phpDbClientFeature,
          services: [phpService, { serviceName: "db", serviceType: "mariadb", base: "lando" }],
        }),
      ),
    ).resolves.toBeUndefined();
  });
});
