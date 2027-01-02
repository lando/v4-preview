import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { serviceTypeVersionMatrices } from "../../../scripts/build-service-type-reference.ts";
import { serviceTypes } from "../src/index.ts";
import { TOMCAT_CATALOG } from "../src/services/generated/tomcat-catalog.ts";
import {
  PHP_DB_CLIENT_FAMILIES,
  PHP_DB_CLIENT_VERSIONS,
  phpDbClientBuildSteps,
  resolvePhpDbClient,
} from "../src/services/php-db-client.ts";

const EXPECTED_OWNED_MATRICES = {
  dotnet: {
    "8.0": "mcr.microsoft.com/dotnet/sdk:8.0",
    "9.0": "mcr.microsoft.com/dotnet/sdk:9.0",
    "10.0": "mcr.microsoft.com/dotnet/sdk:10.0",
    "11.0": "mcr.microsoft.com/dotnet/sdk:11.0",
  },
  elasticsearch: { "8": "docker.elastic.co/elasticsearch/elasticsearch:8.19.25" },
  go: { "1.26": "golang:1.26", "1.27": "golang:1.27" },
  mariadb: { "10.11": "mariadb:10.11", "11.4": "mariadb:11.4", "11.8": "mariadb:11.8" },
  meilisearch: { "1": "getmeili/meilisearch:v1.11" },
  mongodb: { "7": "mongo:7" },
  mssql: {
    "2019": "mcr.microsoft.com/mssql/server:2019-latest",
    "2022": "mcr.microsoft.com/mssql/server:2022-latest",
  },
  mysql: { "8.0": "mysql:8.0", "8.4": "mysql:8.4", "9.7": "mysql:9.7" },
  node: { lts: "node:26", "22": "node:22", "24": "node:24", "26": "node:26" },
  opensearch: { "2": "opensearchproject/opensearch:2" },
  php: {
    "8.1": "php:8.1-apache-bookworm",
    "8.2": "php:8.2-apache-bookworm",
    "8.3": "php:8.3-apache-bookworm",
    "8.4": "php:8.4-apache-bookworm",
    "8.5": "php:8.5-apache-bookworm",
    "8.6": "php:8.6-apache-bookworm",
  },
  adminer: { "6": "adminer:6" },
  phpmyadmin: { "5": "phpmyadmin:5", latest: "phpmyadmin:latest" },
  postgres: {
    "15": "postgres:15",
    "16": "postgres:16",
    "17": "postgres:17",
    "18": "postgres:18",
    "19": "postgres:19",
  },
  python: {
    "3.11": "python:3.11-slim",
    "3.12": "python:3.12-slim",
    "3.13": "python:3.13-slim",
    "3.14": "python:3.14-slim",
    "3.15": "python:3.15-slim",
  },
  rabbitmq: { "3": "rabbitmq:3-management", "4": "rabbitmq:4-management" },
  redis: { "7": "redis:7", "8": "redis:8" },
  ruby: { "3.3": "ruby:3.3-slim", "3.4": "ruby:3.4-slim", "4.0": "ruby:4.0-slim", "4.1": "ruby:4.1-slim" },
  solr: { "9": "solr:9" },
  tomcat: {
    "9": TOMCAT_CATALOG["9"].image,
    "10": TOMCAT_CATALOG["10"].image,
    "11": TOMCAT_CATALOG["11"].image,
  },
  varnish: { "6": "varnish:6", "7": "varnish:7" },
} as const;

describe("canonical ServiceType version metadata", () => {
  test("publishes the owned shipped version matrix with complete artifact pins", () => {
    const published = Object.fromEntries(
      serviceTypeVersionMatrices().map((matrix) => [matrix.family, matrix.artifacts]),
    );

    expect(published).toEqual(EXPECTED_OWNED_MATRICES);
  });

  test("keeps every registered variant in a family on one canonical matrix", () => {
    for (const [id, serviceType] of serviceTypes) {
      if (serviceType.versions === undefined) continue;
      const family = id.split(":", 1)[0] ?? id;
      const matrix = serviceTypeVersionMatrices().find((candidate) => candidate.family === family);
      if (matrix === undefined) throw new Error(`Missing canonical matrix for ${family}`);
      expect(serviceType.versions).toEqual(matrix.versions);
      expect(serviceType.artifacts).toEqual(matrix.artifacts);
    }
  });

  test("generates the service type reference from the canonical matrices", async () => {
    const output = resolve(import.meta.dirname, "../../../docs/reference/service-types.mdx");
    const generated = await Bun.file(output).text();

    for (const [family, artifacts] of Object.entries(EXPECTED_OWNED_MATRICES)) {
      expect(generated).toContain(`| \`${family}\` |`);
      for (const artifact of Object.values(artifacts)) expect(generated).toContain(`\`${artifact}\``);
    }
  });

  test("keeps PHP dbClient versions and install sources aligned with every catalog database version", () => {
    const matrices = new Map(serviceTypeVersionMatrices().map((matrix) => [matrix.family, matrix.versions]));
    for (const family of PHP_DB_CLIENT_FAMILIES) {
      const catalogVersions = matrices.get(family);
      expect(catalogVersions, `missing catalog matrix for ${family}`).toBeDefined();
      for (const version of catalogVersions ?? []) {
        expect(PHP_DB_CLIENT_VERSIONS[family]).toContain(version);
        expect(resolvePhpDbClient(`${family}:${version}`)).toEqual({
          mode: "explicit",
          family,
          version,
        });
        expect(phpDbClientBuildSteps([{ family, version }], "bookworm")).toHaveLength(1);
      }
    }
  });
});
