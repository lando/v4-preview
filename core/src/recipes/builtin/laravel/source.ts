import type { RecipeSource } from "@lando/sdk/schema";
import { mariaDatabases, mysqlDatabases, postgresDatabases } from "../source-database.ts";
import {
  composerOption,
  createProjectTool,
  phpAppserver,
  phpOption,
  phpRedisClient,
  webrootOption,
} from "../source-php.ts";
import { defaultRoutes, redisOption } from "../source-web.ts";

// Database settings live in the app's .env block, not the container environment,
// so a test runner that sets DB_* (phpunit.xml) wins and never inherits the dev
// database. The password stays a runtime binding because a secret reference cannot
// be written to disk; a stock phpunit.xml never sets DB_PASSWORD.
const serverDatabase = {
  dotenv: {
    values: {
      DB_CONNECTION: '{{ startsWith(recipe.database, "postgres:") ? "pgsql" : "mysql" }}',
      DB_HOST: "database",
      DB_PORT: "{{ services.database.port }}",
      DB_DATABASE: "{{ services.database.creds.database }}",
      DB_USERNAME: "{{ services.database.creds.user }}",
    },
  },
  environment: { DB_PASSWORD: "{{ services.database.creds.password }}" },
  depends_on: ["database"],
} as const;

// SQLite is a file, so the database dependency comes with the server databases.
const { depends_on: _, ...appserver } = phpAppserver();
const redisClient = { ...phpRedisClient, dotenv: { values: { REDIS_HOST: "cache" } } } as const;

export const source = {
  id: "laravel",
  title: "Laravel",
  description:
    "Laravel with PHP, MariaDB, PostgreSQL, SQLite or MySQL, optional Redis, an optional queue worker, and an optional scheduler job.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["laravel", "php", "mysql"],
  options: {
    php: phpOption,
    database: {
      type: { kind: "enum", values: [...mariaDatabases, ...postgresDatabases, "sqlite", ...mysqlDatabases] },
      default: "mariadb:11.4",
      prompt: { message: "Database" },
    },
    composer: composerOption,
    webroot: webrootOption("public"),
    redis: redisOption,
    worker: { type: { kind: "boolean" }, default: false, prompt: { message: "Add a queue worker service?" } },
    scheduler: {
      type: { kind: "boolean" },
      default: false,
      prompt: { message: "Run Laravel's task scheduler every minute?" },
    },
  },
  config: {
    lando: "^4",
    primary: "appserver",
    services: {
      appserver: {
        ...appserver,
        uploadDirs: ["storage"],
        allowOverride: true,
        port: 80,
        dotenv: { seed: ".env.example", values: { DB_CONNECTION: "sqlite" } },
        routes: defaultRoutes,
      },
      node: { type: "node:22", endpoints: [] },
    },
    tooling: {
      artisan: {
        service: "appserver",
        description: "Run a Laravel Artisan command inside the appserver service.",
        cmd: [":php-local", "artisan"],
        wrapper: true,
      },
      "create-project": createProjectTool,
    },
  },
  variants: [
    {
      when: "{{ recipe.worker }}",
      config: {
        services: {
          worker: {
            type: "php:{{ recipe.php }}",
            via: "cli",
            command: "php artisan queue:work",
            restart: "unless-stopped",
            dotenv: { seed: ".env.example", values: { DB_CONNECTION: "sqlite" } },
          },
        },
      },
    },
    {
      when: "{{ recipe.scheduler }}",
      config: {
        services: {
          appserver: {
            schedule: [
              {
                name: "laravel-scheduler",
                every: "* * * * *",
                run: ["php", "/app/artisan", "schedule:run"],
                user: "www-data",
              },
            ],
          },
        },
      },
    },
    {
      when: '{{ eq(recipe.database, "sqlite") }}',
      config: {
        services: {
          appserver: { appMount: { target: "/app" }, sqlite: { path: "database/database.sqlite" } },
        },
      },
    },
    {
      when: '{{ ne(recipe.database, "sqlite") }}',
      config: {
        services: {
          appserver: serverDatabase,
          database: { type: "{{ recipe.database }}" },
        },
      },
    },
    {
      when: '{{ and(recipe.worker, ne(recipe.database, "sqlite")) }}',
      config: { services: { worker: serverDatabase } },
    },
    {
      when: "{{ recipe.redis }}",
      config: { services: { appserver: redisClient, cache: { type: "redis" } } },
    },
    {
      when: "{{ and(recipe.worker, recipe.redis) }}",
      config: { services: { worker: redisClient } },
    },
  ],
  messages: [
    {
      text: "Run 'lando start' inside the new app directory to bring Laravel up. With a queue worker, run 'lando create-project laravel/laravel' before that start so the worker does not start before the code exists.",
    },
  ],
} as const satisfies RecipeSource;
