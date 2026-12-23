import type { RecipeSource } from "@lando/sdk/schema";
import { phpOption } from "../source-php.ts";
import {
  wordpressAppserver,
  wordpressCronSchedule,
  wordpressOptions,
  wordpressRedisVariant,
  wordpressTooling,
} from "../source-wordpress.ts";

/** WP-CLI reads `--extra-php` from standard input and copies it into wp-config.php. */
const wpConfigCommand = (extraPhp: readonly string[]) =>
  [
    `printf '%s\\n' ${extraPhp.map((line) => `"${line}"`).join(" ")} |`,
    'wp config create --dbname="$DB_NAME" --dbuser="$DB_USER" --dbpass="$DB_PASSWORD" --dbhost="$DB_HOST" --extra-php "$@"',
  ].join(" ");

const siteUrlConstants = [
  "define( 'WP_HOME', getenv( 'WP_HOME' ) );",
  "define( 'WP_SITEURL', getenv( 'WP_HOME' ) );",
] as const;

export const source = {
  id: "wordpress",
  title: "WordPress",
  description: "WordPress with PHP, MariaDB, and an optional Redis cache.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["wordpress", "php", "mariadb"],
  options: { php: phpOption, ...wordpressOptions },
  config: {
    runtime: 4,
    primary: "appserver",
    services: {
      appserver: {
        ...wordpressAppserver,
        uploadDirs: ["wp-content/uploads"],
        environment: { WP_HOME: "{{ service.url }}" },
      },
      database: { type: "mariadb" },
    },
    tooling: {
      ...wordpressTooling,
      "wp-config": {
        service: "appserver",
        description: "Create wp-config.php with Lando's database settings and site URL.",
        // A secret-store password cannot be bound in a list command, and `env` needs no shell quoting.
        env: {
          DB_NAME: "{{ services.database.creds.database }}",
          DB_USER: "{{ services.database.creds.user }}",
          DB_PASSWORD: "{{ services.database.creds.password }}",
          DB_HOST: "database:{{ services.database.port }}",
        },
        cmd: wpConfigCommand(siteUrlConstants),
        wrapper: true,
      },
    },
  },
  variants: [
    {
      when: "{{ options.cron }}",
      config: {
        services: { appserver: { schedule: wordpressCronSchedule } },
        tooling: {
          "wp-config": {
            cmd: wpConfigCommand([...siteUrlConstants, "define( 'DISABLE_WP_CRON', true );"]),
          },
        },
      },
    },
    wordpressRedisVariant,
  ],
  messages: [
    {
      text: "Inside the new app directory, run 'lando start', 'lando wp core download', and 'lando wp-config'. Then run 'lando wp-install' with --title, --admin_user, and --admin_email.",
    },
  ],
} as const satisfies RecipeSource;
