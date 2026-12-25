import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { serviceTypes } from "../src/index.ts";

const representativeConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  php: {
    type: "php:8.4",
    framework: "wordpress",
    via: "apache",
    webroot: "web",
    allowOverride: true,
    composer: "2",
    xdebug: "debug",
    dbClient: "auto",
    uploadDirs: ["wp-content/uploads"],
    ini: { memory_limit: "512M" },
  },
  mysql: { type: "mysql:8.4", port: 3306, creds: { database: "app" } },
  desktop: { type: "desktop", port: 6080 },
  minio: { type: "minio", image: "example.test/minio:fixture", consolePort: 9001, bucket: "uploads" },
  dotnet: { type: "dotnet:9.0", port: 5000 },
  localstack: { type: "localstack", port: 4566 },
  mailhog: { type: "mailhog", port: 1025 },
  mailpit: { type: "mailpit", port: 1025, mailFrom: false },
  mssql: { type: "mssql:2022", port: 1433, creds: { database: "app" } },
  adminer: { type: "adminer", port: 8080 },
  phpmyadmin: { type: "phpmyadmin", port: 80, hosts: ["database"] },
  rabbitmq: { type: "rabbitmq:4", port: 5672 },
  tomcat: { type: "tomcat:10", port: 8080, webroot: "public" },
  varnish: { type: "varnish:7", port: 80, backend: "web" },
  xhgui: { type: "xhgui", port: 80 },
};

describe("typed catalog ServiceType schemas", () => {
  const typedFamilies = new Map<string, Schema.Top>();
  for (const [id, serviceType] of serviceTypes) {
    if (serviceType.schema === Schema.Unknown) continue;
    const family = id.split(":")[0] ?? id;
    if (!typedFamilies.has(family)) typedFamilies.set(family, serviceType.schema);
  }

  test("covers every ServiceType family that ships a typed schema", () => {
    expect([...typedFamilies.keys()].sort()).toEqual(Object.keys(representativeConfigs).sort());
  });

  for (const [family, schema] of typedFamilies) {
    test(`${family} schema decodes representative config and rejects unknown keys`, () => {
      const sample = representativeConfigs[family];
      expect(sample).toBeDefined();
      const valid = Schema.decodeUnknownResult(schema as Schema.Codec<unknown>)(sample, {
        onExcessProperty: "error",
      });
      expect(Result.isSuccess(valid)).toBe(true);

      const invalid = Schema.decodeUnknownResult(schema as Schema.Codec<unknown>)(
        { ...sample, unknownSchemaDriftKey: true },
        { onExcessProperty: "error" },
      );
      expect(Result.isFailure(invalid)).toBe(true);
    });
  }
});
