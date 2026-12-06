import type { RecipeSource } from "@lando/sdk/schema";
import { defaultRoutes } from "../source-web.ts";

// Keep RAILS_ENV and DATABASE_URL out of the container environment so Rails' own
// config/database.yml chooses app_development for development and app_test for
// tests, and test/test_helper.rb (`ENV["RAILS_ENV"] ||= "test"`) selects test even
// when a test file boots directly. Libpq variables supply host, port, user, and
// password (including secret references resolved at container creation).
export const source = {
  id: "rails",
  title: "Ruby on Rails",
  description: "Ruby on Rails with PostgreSQL or SQLite and Redis.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["rails", "ruby"],
  options: {
    database: {
      type: { kind: "enum", values: ["postgres", "sqlite"] },
      default: "postgres",
      prompt: { message: "Database" },
    },
  },
  config: {
    runtime: 4,
    services: {
      web: {
        type: "ruby:3.3",
        framework: "rails",
        webroot: "public",
        port: 3000,
        environment: {
          RAILS_LOG_TO_STDOUT: "true",
          REDIS_URL: "redis://cache:6379",
        },
        build: {
          artifact: [
            "apt-get update && apt-get install -y --no-install-recommends build-essential git libpq-dev libyaml-dev",
            "gem install rails --no-document",
          ],
        },
        depends_on: ["cache"],
        routes: defaultRoutes,
      },
      cache: { type: "redis" },
    },
    tooling: {
      rails: {
        service: "web",
        description: "Run the Rails CLI inside the web service.",
        cmds: ["rails"],
        wrapper: true,
      },
      bundle: {
        service: "web",
        description: "Run Bundler inside the web service.",
        cmds: ["bundle"],
        wrapper: true,
      },
      rake: {
        service: "web",
        description: "Run Rake inside the web service.",
        cmd: [":ruby-local", "rake"],
        wrapper: true,
      },
    },
  },
  files: [{ src: "assets/Gemfile", dest: "Gemfile", template: false }],
  variants: [
    {
      when: '{{ eq(options.database, "postgres") }}',
      config: {
        services: {
          web: {
            environment: {
              PGHOST: "database",
              PGPORT: "{{ services.database.port }}",
              PGUSER: "{{ services.database.creds.user }}",
              PGPASSWORD: "{{ services.database.creds.password }}",
            },
            depends_on: ["database", "cache"],
          },
          database: {
            type: "postgres",
            creds: { database: "app_development" },
          },
        },
      },
    },
    {
      when: '{{ eq(options.database, "sqlite") }}',
      config: {
        services: {
          web: {
            appMount: { target: "/app" },
            sqlite: { path: "storage/development.sqlite3" },
          },
        },
      },
    },
  ],
  postInit: [
    {
      type: "message",
      text: "Run 'lando start' inside the new app directory to start the containers. Once Rails is installed, run 'lando rails server -b 0.0.0.0' to serve the app.",
    },
  ],
} as const satisfies RecipeSource;
