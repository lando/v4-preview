import type { RecipeSource } from "@lando/sdk/schema";
import { composerTool, createProjectTool, phpOption } from "../source-php.ts";
import { defaultRoutes, redisOption } from "../source-web.ts";

export const source = {
  id: "wordpress",
  title: "WordPress",
  description: "WordPress with PHP, MariaDB, and an optional Redis cache.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["wordpress", "php", "mariadb"],
  options: {
    php: phpOption,
    redis: redisOption,
    cron: {
      type: { kind: "boolean" },
      default: false,
      prompt: { message: "Run WordPress cron every five minutes?" },
    },
  },
  config: {
    runtime: 4,
    primary: "appserver",
    services: {
      appserver: {
        type: "php:{{ recipe.php }}",
        framework: "wordpress",
        allowOverride: true,
        uploadDirs: ["wp-content/uploads"],
        port: 80,
        depends_on: ["database"],
        routes: defaultRoutes,
      },
      database: { type: "mariadb" },
    },
    tooling: {
      wp: {
        service: "appserver",
        description: "Run WP-CLI inside the appserver service.",
        cmds: ["wp"],
        wrapper: true,
      },
      "wp-install": {
        service: "appserver",
        description: "Install WordPress at the URL Lando publishes.",
        cmd: ["wp", "core", "install", "--url={{ services.appserver.url }}"],
        wrapper: true,
      },
      "wp-replace-url": {
        service: "appserver",
        description: "Replace an imported site URL with the one Lando publishes.",
        args: { from: { required: true, description: "URL the imported database uses." } },
        cmd: [
          "wp",
          "search-replace",
          "{{ args.from }}",
          "{{ services.appserver.url }}",
          "--all-tables",
          "--skip-columns=guid",
        ],
      },
      composer: composerTool,
      "create-project": createProjectTool,
    },
  },
  variants: [
    {
      when: "{{ options.cron }}",
      config: {
        services: {
          appserver: {
            schedule: [
              {
                name: "wp-cron",
                every: "*/5 * * * *",
                run: ["wp", "cron", "event", "run", "--due-now"],
                user: "www-data",
              },
            ],
          },
        },
      },
    },
    {
      when: "{{ options.redis }}",
      config: { services: { appserver: { depends_on: ["cache"] }, cache: { type: "redis" } } },
    },
  ],
  messages: [{ text: "Run 'lando start' inside the new app directory to bring WordPress up." }],
} as const satisfies RecipeSource;
