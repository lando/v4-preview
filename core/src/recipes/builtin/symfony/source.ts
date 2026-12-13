import type { RecipeSource } from "@lando/sdk/schema";
import { mariaDatabases, postgresDatabases } from "../source-database.ts";
import {
  composerOption,
  composerTool,
  createProjectTool,
  phpAppserver,
  phpOption,
  webrootOption,
} from "../source-php.ts";
import { databaseUrl, defaultRoutes } from "../source-web.ts";

const databaseVersion = '{{ split(recipe.database, ":")[1] }}';

export const source = {
  id: "symfony",
  title: "Symfony",
  description: "Symfony with PHP, PostgreSQL or MariaDB, and Redis.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["symfony", "php"],
  options: {
    php: phpOption,
    database: {
      type: { kind: "enum", values: [...postgresDatabases, ...mariaDatabases] },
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
          DATABASE_URL: `${databaseUrl("postgresql")}?serverVersion=${databaseVersion}&charset=utf8`,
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
  variants: [
    {
      when: '{{ startsWith(options.database, "mariadb:") }}',
      config: {
        services: {
          appserver: {
            environment: {
              DATABASE_URL: `${databaseUrl("mysql")}?serverVersion=${databaseVersion}.0-MariaDB&charset=utf8mb4`,
            },
          },
        },
      },
    },
  ],
  messages: [{ text: "Run 'lando start' inside the new app directory to bring Symfony up." }],
} as const satisfies RecipeSource;
