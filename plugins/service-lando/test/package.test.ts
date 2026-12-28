import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { Layer } from "effect";
import packageJson from "../package.json";

const expectedServiceTypes = [
  "apache",
  "compose",
  "desktop",
  "dotnet",
  "dotnet:8.0",
  "dotnet:9.0",
  "dotnet:10.0",
  "dotnet:11.0",
  "elasticsearch",
  "elasticsearch:8",
  "go",
  "go:1.26",
  "go:1.27",
  "lando",
  "localstack",
  "mailhog",
  "mailpit",
  "mariadb",
  "meilisearch",
  "meilisearch:1",
  "memcached",
  "minio",
  "mongodb",
  "mssql",
  "mssql:2019",
  "mssql:2022",
  "mysql",
  "nginx",
  "node",
  "node:lts",
  "node:22",
  "node:24",
  "node:26",
  "opensearch",
  "opensearch:2",
  "php:8.1",
  "php:8.2",
  "php:8.3",
  "php:8.4",
  "php:8.5",
  "php:8.6",
  "adminer",
  "adminer:6",
  "phpmyadmin",
  "phpmyadmin:5",
  "phpmyadmin:latest",
  "postgres",
  "python:3.11",
  "python:3.12",
  "python:3.13",
  "python:3.14",
  "python:3.15",
  "rabbitmq",
  "rabbitmq:3",
  "rabbitmq:4",
  "redis",
  "ruby:3.3",
  "ruby:3.4",
  "ruby:4.0",
  "ruby:4.1",
  "solr",
  "solr:9",
  "static",
  "static:nginx",
  "static:caddy",
  "tomcat",
  "tomcat:9",
  "tomcat:10",
  "tomcat:11",
  "valkey",
  "varnish",
  "varnish:6",
  "varnish:7",
  "xhgui",
];

describe("@lando/service-lando package", () => {
  test("exports the package skeleton", async () => {
    const plugin = await import("@lando/service-lando");

    expect(plugin.PLUGIN_NAME).toBe("@lando/service-lando");
    expect(plugin.serviceTypes).toBeInstanceOf(Map);
    expect([...plugin.serviceTypes.keys()]).toEqual(expectedServiceTypes);
    expect(Layer.isLayer(plugin.services)).toBe(true);
    expect(plugin.manifest).toMatchObject({
      name: "@lando/service-lando",
      version: packageJson.version,
      api: 4,
      contributes: {
        serviceTypes: expectedServiceTypes,
      },
    });
  });

  test("keeps packaged plugin.yaml contributions in sync with the manifest", async () => {
    const plugin = await import("@lando/service-lando");
    const packaged = Bun.YAML.parse(await readFile(new URL("../plugin.yaml", import.meta.url), "utf8"));

    expect(packaged).toMatchObject({ contributes: plugin.manifest.contributes });
    expect(Object.keys((packaged as { contributes: object }).contributes).sort()).toEqual(
      Object.keys(plugin.manifest.contributes ?? {}).sort(),
    );
  });
});
