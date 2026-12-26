import type { RecipeSource, RecipeSourceOption } from "@lando/sdk/schema";
import {
  wordpressAppserver,
  wordpressCronSchedule,
  wordpressOptions,
  wordpressRedisVariant,
  wordpressTooling,
} from "../source-wordpress.ts";

/** Bedrock requires PHP >=8.3, so this enum omits the older shared phpOption choices. */
const bedrockPhpOption = {
  type: { kind: "enum", values: ["8.3", "8.4", "8.5", "8.6"] },
  default: "8.4",
  prompt: { message: "PHP version" },
} as const satisfies RecipeSourceOption;

// Settings in the .env block stay overridable by the project and by a test runner.
// The password stays a runtime binding because a secret reference cannot be written
// to disk. The empty DATABASE_URL cancels one set earlier in an existing .env, which
// Bedrock would otherwise prefer over DB_*.
const bedrockDotenvValues = {
  WP_ENV: "development",
  DB_NAME: "{{ services.database.creds.database }}",
  DB_USER: "{{ services.database.creds.user }}",
  DB_HOST: "database:{{ services.database.port }}",
  DATABASE_URL: "",
} as const;

export const source = {
  id: "bedrock",
  title: "Bedrock",
  description: "Roots Bedrock WordPress with Composer, PHP, MariaDB, and an optional Redis cache.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["bedrock", "wordpress", "composer", "php", "mariadb"],
  options: { php: bedrockPhpOption, ...wordpressOptions },
  config: {
    lando: "^4",
    primary: "appserver",
    services: {
      appserver: {
        ...wordpressAppserver,
        webroot: "web",
        uploadDirs: ["app/uploads"],
        dotenv: { seed: ".env.example", values: bedrockDotenvValues },
        environment: {
          DB_PASSWORD: "{{ services.database.creds.password }}",
          WP_HOME: "{{ service.url }}",
          WP_SITEURL: "{{ service.url }}/wp",
        },
      },
      database: { type: "mariadb" },
    },
    tooling: wordpressTooling,
  },
  variants: [
    {
      when: "{{ recipe.cron }}",
      config: {
        services: {
          appserver: { schedule: wordpressCronSchedule, dotenv: { values: { DISABLE_WP_CRON: true } } },
        },
      },
    },
    wordpressRedisVariant,
  ],
  messages: [
    {
      text: "For a new site, run 'lando create-project roots/bedrock', then 'lando start'. In an existing checkout, run 'lando start', then 'lando composer install'. Then run 'lando wp-install' with --title, --admin_user, and --admin_email.",
    },
  ],
} as const satisfies RecipeSource;
