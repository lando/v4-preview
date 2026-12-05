import type { RecipeSource } from "@lando/sdk/schema";
import {
  composerOption,
  composerTool,
  createProjectTool,
  phpAppserver,
  phpOption,
  webrootOption,
} from "../source-php.ts";
import { defaultRoutes } from "../source-web.ts";

// Database settings live in the app's .env block, not the container environment,
// so a test runner that sets DB_* (phpunit.xml) wins and never inherits the dev
// database. The password stays a runtime binding because a secret reference cannot
// be written to disk; a stock phpunit.xml never sets DB_PASSWORD.
const serverDotenv = {
  DB_HOST: "database",
  DB_PORT: "{{ services.database.port }}",
  DB_DATABASE: "{{ services.database.creds.database }}",
  DB_USERNAME: "{{ services.database.creds.user }}",
} as const;
const serverEnvironment = {
  DB_PASSWORD: "{{ services.database.creds.password }}",
} as const;

export const source = {
  id: "laravel",
  title: "Laravel",
  description:
    "Laravel with PHP, MariaDB, PostgreSQL or SQLite, Redis, an optional queue worker, and an optional scheduler job.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["laravel", "php"],
  options: {
    php: phpOption,
    database: {
      type: { kind: "enum", values: ["mariadb:11.4", "postgres:16", "sqlite"] },
      default: "mariadb:11.4",
      prompt: { message: "Database" },
    },
    composer: composerOption,
    webroot: webrootOption("public"),
    worker: { type: { kind: "boolean" }, default: false, prompt: { message: "Add a queue worker service?" } },
    scheduler: {
      type: { kind: "boolean" },
      default: false,
      prompt: { message: "Run Laravel's task scheduler every minute?" },
    },
  },
  config: {
    runtime: 4,
    primary: "appserver",
    services: {
      appserver: {
        ...phpAppserver("laravel"),
        uploadDirs: ["storage"],
        allowOverride: true,
        port: 80,
        depends_on: ["cache"],
        dotenv: { seed: ".env.example", values: { DB_CONNECTION: "sqlite" } },
        routes: defaultRoutes,
      },
      cache: { type: "redis" },
      node: { type: "node:22", endpoints: [] },
    },
    tooling: {
      artisan: {
        service: "appserver",
        description: "Run a Laravel Artisan command inside the appserver service.",
        cmd: [":php-local", "artisan"],
        wrapper: true,
      },
      composer: composerTool,
      "create-project": createProjectTool,
    },
  },
  variants: [
    {
      when: "{{ options.worker }}",
      config: {
        services: {
          worker: {
            type: "php:{{ recipe.php }}",
            framework: "laravel",
            via: "cli",
            command: "php artisan queue:work",
            restart: "unless-stopped",
            depends_on: ["cache"],
            dotenv: { seed: ".env.example", values: { DB_CONNECTION: "sqlite" } },
          },
        },
      },
    },
    {
      when: "{{ options.scheduler }}",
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
      when: '{{ eq(options.database, "sqlite") }}',
      config: {
        services: {
          appserver: { appMount: { target: "/app" }, sqlite: { path: "database/database.sqlite" } },
        },
      },
    },
    ...(
      [
        ["mariadb:11.4", "mysql"],
        ["postgres:16", "pgsql"],
      ] as const
    ).flatMap(([database, connection]) => {
      const dotenv = { values: { ...serverDotenv, DB_CONNECTION: connection } };
      return [
        {
          when: `{{ eq(options.database, "${database}") }}`,
          config: {
            services: {
              appserver: { dotenv, environment: serverEnvironment, depends_on: ["database", "cache"] },
              database: { type: "{{ recipe.database }}" },
            },
          },
        },
        {
          when: `{{ and(options.worker, eq(options.database, "${database}")) }}`,
          config: {
            services: {
              worker: { dotenv, environment: serverEnvironment, depends_on: ["database", "cache"] },
            },
          },
        },
      ];
    }),
  ],
  postInit: [
    {
      type: "message",
      text: "Run 'lando start' inside the new app directory to bring Laravel up. With a queue worker, run 'lando create-project laravel/laravel' before that start so the worker does not start before the code exists.",
    },
  ],
} as const satisfies RecipeSource;
