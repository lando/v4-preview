import type { RecipeSource, RecipeSourceOption } from "@lando/sdk/schema";
import { composerOption, webrootOption } from "../source-php.ts";
import { CRAFT_PHP_INI_PATH, CRAFT_PHP_INI_TARGET } from "./php-config.ts";

/** Craft 5 requires PHP ^8.2, so this enum omits the shared phpOption 8.1 choice. */
const craftPhpOption = {
  type: { kind: "enum", values: ["8.2", "8.3", "8.4", "8.5", "8.6"] },
  default: "8.4",
  prompt: { message: "PHP version" },
} as const satisfies RecipeSourceOption;

const craftDotenvValues = {
  CRAFT_DB_DRIVER: "mysql",
  CRAFT_DB_SERVER: "database",
  CRAFT_DB_PORT: "{{ services.database.port }}",
  CRAFT_DB_DATABASE: "{{ services.database.creds.database }}",
  CRAFT_DB_USER: "{{ services.database.creds.user }}",
  CRAFT_DEV_MODE: true,
  CRAFT_ENVIRONMENT: "dev",
  CRAFT_ALLOW_ADMIN_CHANGES: true,
  CRAFT_DISALLOW_ROBOTS: true,
} as const;

export const source = {
  id: "craft",
  title: "Craft CMS",
  description: "Craft CMS 5 with Apache PHP and MariaDB or MySQL.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["craft", "php", "apache", "mariadb"],
  extends: "lamp",
  options: {
    php: craftPhpOption,
    composer: composerOption,
    webroot: webrootOption("web"),
  },
  config: {
    services: {
      appserver: {
        framework: "craft",
        allowOverride: true,
        uploadDirs: ["cpresources"],
        dotenv: { seed: ".env.example.dev", values: craftDotenvValues },
        environment: {
          CRAFT_DB_PASSWORD: "{{ services.database.creds.password }}",
          PRIMARY_SITE_URL: "{{ service.url }}",
        },
        mounts: [{ source: `./${CRAFT_PHP_INI_PATH}`, target: CRAFT_PHP_INI_TARGET, readOnly: true }],
      },
    },
    tooling: {
      craft: {
        service: "appserver",
        description: "Run the Craft CLI inside the appserver service.",
        cmd: [":php-local", "craft"],
        wrapper: true,
      },
      "craft-install": {
        service: "appserver",
        description: "Install Craft at the URL Lando publishes.",
        cmd: [":php-local", "craft", "install", "--site-url={{ services.appserver.url }}", "--interactive=0"],
        wrapper: true,
      },
    },
  },
  files: [{ src: "assets/craft.ini", dest: CRAFT_PHP_INI_PATH, template: false }],
  postInit: [
    {
      type: "message",
      text: "After start, create Craft 5 with 'lando create-project craftcms/craft \"^5\" --no-scripts', rename composer.json.default to composer.json, then run 'lando craft-install'.",
    },
  ],
} as const satisfies RecipeSource;
