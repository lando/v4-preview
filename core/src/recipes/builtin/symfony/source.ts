import type { RecipeSource } from "@lando/sdk/schema";
import { mariaDatabases, mysqlDatabases, postgresDatabases } from "../source-database.ts";
import {
  composerOption,
  composerTool,
  createProjectTool,
  phpAppserver,
  phpOption,
  webrootOption,
} from "../source-php.ts";
import { databaseUrl, defaultRoutes } from "../source-web.ts";

// DBAL compares MySQL versions against thresholds like 8.4.0; 8.4 sorts below it.
const doctrineUrl =
  databaseUrl('{{ startsWith(recipe.database, "postgres:") ? "postgresql" : "mysql" }}') +
  '?serverVersion={{ split(recipe.database, ":")[1] }}' +
  '{{ startsWith(recipe.database, "postgres:") ? "&charset=utf8" : ' +
  'startsWith(recipe.database, "mariadb:") ? ".0-MariaDB&charset=utf8mb4" : ".0&charset=utf8mb4" }}';

export const source = {
  id: "symfony",
  title: "Symfony",
  description: "Symfony with PHP, PostgreSQL, MariaDB or MySQL, and Redis.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["symfony", "php", "mysql"],
  options: {
    php: phpOption,
    database: {
      type: { kind: "enum", values: [...postgresDatabases, ...mariaDatabases, ...mysqlDatabases] },
      default: "postgres:16",
      prompt: { message: "Database" },
    },
    composer: composerOption,
    webroot: webrootOption("public"),
  },
  config: {
    runtime: 4,
    primary: "appserver",
    services: {
      appserver: {
        ...phpAppserver(),
        allowOverride: true,
        port: 80,
        environment: {
          DATABASE_URL: doctrineUrl,
          REDIS_URL: "redis://cache:6379",
        },
        depends_on: ["database", "cache"],
        routes: defaultRoutes,
      },
      database: { type: "{{ recipe.database }}" },
      cache: { type: "redis" },
    },
    tooling: {
      console: {
        service: "appserver",
        description: "Run the Symfony console inside the appserver service.",
        cmd: [":php-local", "bin/console"],
        wrapper: true,
      },
      composer: composerTool,
      "create-project": createProjectTool,
    },
  },
  messages: [{ text: "Run 'lando start' inside the new app directory to bring Symfony up." }],
} as const satisfies RecipeSource;
