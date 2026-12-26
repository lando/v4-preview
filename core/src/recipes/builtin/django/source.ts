import type { RecipeSource } from "@lando/sdk/schema";
import { defaultRoutes } from "../source-web.ts";

// Keep DJANGO_SETTINGS_MODULE out of the container environment so manage.py,
// pytest.ini / pyproject.toml, and config/celery.py select the settings module
// instead of shadowing non-`config` projects or dedicated test settings.
const environment = {
  DATABASE_URL: "{{ services.database.connectionUrl }}",
  REDIS_URL: "{{ services.cache.connectionUrl }}",
} as const;

export const source = {
  id: "django",
  title: "Django",
  description: "Django with PostgreSQL or SQLite, Redis, and an optional Celery worker.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["django", "python"],
  options: {
    database: {
      type: { kind: "enum", values: ["postgres", "sqlite"] },
      default: "postgres",
      prompt: { message: "Database" },
    },
    celery: {
      type: { kind: "boolean" },
      default: false,
      prompt: { message: "Add a Celery worker service?" },
    },
  },
  config: {
    lando: "^4",
    services: {
      web: {
        type: "python:3.12",
        framework: "django",
        port: 8000,
        environment,
        depends_on: ["cache"],
        routes: defaultRoutes,
      },
      cache: { type: "redis" },
    },
    tooling: {
      django: {
        service: "web",
        description: "Run the Django management script inside the web service.",
        cmds: ["python manage.py"],
        wrapper: true,
      },
      pip: {
        service: "web",
        description: "Run pip in the shared Python environment.",
        cmds: ["python -m pip"],
        wrapper: true,
      },
    },
  },
  variants: [
    {
      when: "{{ recipe.celery }}",
      config: {
        services: {
          worker: {
            type: "python:3.12",
            framework: "django",
            command: "celery -A config worker --loglevel=info",
            endpoints: [],
            restart: "unless-stopped",
            environment,
            depends_on: ["cache"],
          },
        },
      },
    },
    {
      when: '{{ eq(recipe.database, "postgres") }}',
      config: {
        services: { web: { depends_on: ["database", "cache"] }, database: { type: "postgres" } },
      },
    },
    {
      when: '{{ and(recipe.celery, eq(recipe.database, "postgres")) }}',
      config: { services: { worker: { depends_on: ["database", "cache"] } } },
    },
    {
      when: '{{ eq(recipe.database, "sqlite") }}',
      config: {
        services: {
          web: {
            appMount: { target: "/app" },
            sqlite: { path: "db.sqlite3" },
            environment: { DATABASE_URL: "sqlite:////app/db.sqlite3" },
          },
        },
      },
    },
    {
      when: '{{ and(recipe.celery, eq(recipe.database, "sqlite")) }}',
      config: { services: { worker: { environment: { DATABASE_URL: "sqlite:////app/db.sqlite3" } } } },
    },
  ],
  messages: [
    {
      text: "Run 'lando start' inside the new app directory to start the containers. With Celery, install Django with 'lando pip' before that start so the worker stays down until the project exists. Once Django is installed, run 'lando django runserver 0.0.0.0:8000' to serve the app.",
    },
  ],
} as const satisfies RecipeSource;
