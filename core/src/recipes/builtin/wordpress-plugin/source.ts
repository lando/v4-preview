import type { RecipeConfigLayer, RecipeSource, RecipeSourceOption } from "@lando/sdk/schema";
import { composerOption, composerTool, phpAppserver, phpOption } from "../source-php.ts";
import { defaultRoutes } from "../source-web.ts";
import { wordpressPluginMountTarget, wordpressPluginSyncArgv } from "./stack.ts";

const pluginDir = "/app";
/**
 * One app-scoped volume holds the WordPress site, so the nginx edge serves the
 * same tree the appserver syncs. Each service nests the checkout in it.
 */
const pluginSiteVolume = `site:${pluginDir}`;
const pluginAppMount = {
  target: wordpressPluginMountTarget("{{ recipe.type }}", "{{ recipe.slug }}"),
};

const pluginAppserver = {
  ...phpAppserver("wordpress"),
  webroot: pluginDir,
  working_dir: pluginDir,
  appMount: pluginAppMount,
  mounts: [pluginSiteVolume],
  environment: {
    LANDO_SITE_URL: "{{ services.appserver.url }}",
    WORDPRESS_DB_NAME: "{{ services.database.creds.database }}",
    WORDPRESS_DB_USER: "{{ services.database.creds.user }}",
    WORDPRESS_DB_PASSWORD: "{{ services.database.creds.password }}",
    WORDPRESS_DB_HOST: "database:{{ services.database.port }}",
    WORDPRESS_DB_IDENTITY: "{{ recipe.database }}",
  },
};

const pluginToolingDir = { dir: pluginDir } as const;

const wordpressPluginWebVariants = [
  {
    when: '{{ eq(options.webserver, "apache") }}',
    config: {
      services: {
        appserver: {
          allowOverride: true,
          port: 80,
          routes: defaultRoutes,
          uploadDirs: ["wp-content/uploads"],
        },
      },
    },
  },
  {
    when: '{{ eq(options.webserver, "nginx") }}',
    config: {
      services: {
        appserver: { via: "fpm", environment: { LANDO_SITE_URL: "{{ services.edge.url }}" } },
        edge: {
          type: "nginx",
          backend: "appserver",
          webroot: pluginDir,
          uploadDirs: ["wp-content/uploads"],
          routes: defaultRoutes,
          appMount: pluginAppMount,
          mounts: [`${pluginSiteVolume}:ro`],
        },
      },
    },
  },
] as const satisfies readonly RecipeConfigLayer[];

const wordpressPluginDatabase = {
  type: { kind: "enum", values: ["mariadb:11.4", "mysql:8.0"] },
  default: "mariadb:11.4",
  prompt: { message: "Database" },
} as const satisfies RecipeSourceOption;

export const source = {
  id: "wordpress-plugin",
  title: "WordPress plugin",
  description:
    "WordPress plugin or theme with a container WordPress site, nested app mount, and project-local PHPUnit.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["wordpress", "wordpress-plugin", "php", "mariadb", "phpunit"],
  options: {
    slug: {
      type: { kind: "string", pattern: "^[a-z][a-z0-9_-]*$" },
      default: "example",
      prompt: {
        message: "Plugin or theme slug",
        validationMessage: "Slug must match the plugin or theme directory, such as my-plugin.",
      },
    },
    type: {
      type: { kind: "enum", values: ["plugin", "theme"] },
      default: "plugin",
      prompt: { message: "Extension type" },
    },
    wordpress: {
      type: { kind: "string", pattern: "^(latest|[0-9]+(?:\\.[0-9]+){0,2})$" },
      default: "latest",
      prompt: { message: "WordPress version" },
    },
    php: phpOption,
    webserver: {
      type: { kind: "enum", values: ["apache", "nginx"] },
      default: "apache",
      prompt: { message: "Web server" },
    },
    database: wordpressPluginDatabase,
    composer: composerOption,
  },
  config: {
    runtime: 4,
    primary: "appserver",
    // Every start, restart, and rebuild brings the site in line; an unchanged one costs no WP-CLI call.
    events: { "post-start": [{ task: "wordpress-plugin-sync" }] },
    services: {
      appserver: pluginAppserver,
      database: { type: "{{ recipe.database }}" },
    },
    tooling: {
      wp: {
        service: "appserver",
        description: "Run WP-CLI for the WordPress site in /app.",
        cmds: ["wp"],
        wrapper: true,
        ...pluginToolingDir,
      },
      composer: {
        ...composerTool,
        description: "Run Composer from your current directory so the plugin's composer.json applies.",
      },
      "wordpress-plugin-sync": {
        service: "appserver",
        description:
          "Build or update the WordPress site in /app to match .lando.yml and the plugin or theme checkout.",
        arguments: false,
        cmd: wordpressPluginSyncArgv,
        ...pluginToolingDir,
      },
      phpunit: {
        service: "appserver",
        description: "Run PHPUnit from your current directory so the plugin's phpunit.xml.dist applies.",
        cmd: [":php-local", "phpunit"],
        wrapper: true,
      },
    },
  },
  variants: [...wordpressPluginWebVariants],
  postInit: [
    {
      type: "message",
      text: "Run 'lando start' from the plugin root. The first start downloads WordPress around your plugin, which takes a few minutes. The generated admin password is printed in the wordpress-plugin-sync output when WordPress is installed.",
    },
  ],
} as const satisfies RecipeSource;
