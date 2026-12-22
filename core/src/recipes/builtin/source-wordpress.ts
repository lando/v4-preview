import type { RecipeConfigLayer, RecipeSourceOption } from "@lando/sdk/schema";
import { composerTool, createProjectTool } from "./source-php.ts";
import { defaultRoutes, redisOption } from "./source-web.ts";

export const wordpressOptions = {
  redis: redisOption,
  cron: {
    type: { kind: "boolean" },
    default: false,
    prompt: { message: "Run WordPress cron every five minutes?" },
  },
} as const satisfies Readonly<Record<string, RecipeSourceOption>>;

export const wordpressAppserver = {
  type: "php:{{ recipe.php }}",
  framework: "wordpress",
  allowOverride: true,
  port: 80,
  depends_on: ["database"],
  routes: defaultRoutes,
} as const;

export const wordpressTooling = {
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
} as const;

export const wordpressCronSchedule = [
  {
    name: "wp-cron",
    every: "*/5 * * * *",
    run: ["wp", "cron", "event", "run", "--due-now"],
    user: "www-data",
  },
] as const;

export const wordpressRedisVariant = {
  when: "{{ options.redis }}",
  config: { services: { appserver: { depends_on: ["cache"] }, cache: { type: "redis" } } },
} as const satisfies RecipeConfigLayer;
