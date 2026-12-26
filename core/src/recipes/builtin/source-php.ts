import type { RecipeConfigLayer, RecipeSourceOption } from "@lando/sdk/schema";
import { drupalDatabases } from "./drupal-majors.ts";
import { defaultRoutes } from "./source-web.ts";

export const SUPPORTED_RECIPE_PHP_VERSIONS = ["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"] as const;
type SupportedRecipePhpVersion = (typeof SUPPORTED_RECIPE_PHP_VERSIONS)[number];
export const DEFAULT_PHP_VERSION: SupportedRecipePhpVersion = "8.5";

export const phpOptionFrom = (min: SupportedRecipePhpVersion): RecipeSourceOption => {
  const start = SUPPORTED_RECIPE_PHP_VERSIONS.indexOf(min);
  const [first, ...rest] = SUPPORTED_RECIPE_PHP_VERSIONS.slice(start);
  if (first === undefined) throw new Error(`Unsupported minimum PHP version: ${min}`);
  return {
    type: { kind: "enum", values: [first, ...rest] },
    default: DEFAULT_PHP_VERSION,
    prompt: { message: "PHP version" },
  };
};

export const phpOption = {
  type: { kind: "enum", values: SUPPORTED_RECIPE_PHP_VERSIONS },
  default: DEFAULT_PHP_VERSION,
  prompt: { message: "PHP version" },
} as const satisfies RecipeSourceOption;

export const composerOption = {
  type: { kind: "enum", values: ["2", "2.7.7"] },
  default: "2",
  constraints: [
    {
      when: '{{ semver.satisfies(join([options.php, "0"], "."), ">=8.5.0") }}',
      exclude: ["2.7.7"],
      message:
        'Composer "2.7.7" cannot run on PHP {{ options.php }}. Set composer: "2" (2.10.2) or a newer exact pin.',
    },
  ],
  prompt: { message: "Composer version" },
} as const satisfies RecipeSourceOption;

export const webrootOption = (webroot: string) =>
  ({
    type: { kind: "string", pattern: "^[A-Za-z0-9._/-]+$" },
    default: webroot,
    prompt: {
      message: "PHP webroot",
      validationMessage:
        "Webroot must be a path relative to the app root, such as web, or an absolute container path.",
    },
  }) as const satisfies RecipeSourceOption;

/**
 * Creates a Composer project in the mounted app root. The PHP image installs
 * `lando-create-project` whenever Composer is enabled, so the recipe only names
 * the task; tooling appends the declared arguments to the program.
 */
export const createProjectTool = {
  service: "appserver",
  description: "Create a Composer project in the mounted app root.",
  flags: {
    "no-scripts": {
      boolean: true,
      description: "Skip the project's Composer hooks and install scripts.",
    },
  },
  args: {
    package: { required: true, description: "Composer package to create, for example laravel/laravel." },
    version: { description: "Optional Composer version or constraint." },
  },
  cmd: "lando-create-project",
} as const;

export const phpTool = {
  service: "appserver",
  description: "Run the PHP CLI inside the appserver service.",
  cmds: ["php"],
  wrapper: true,
} as const;

export const phpAppserver = (framework?: "wordpress" | "symfony") => ({
  type: "php:{{ recipe.php }}",
  ...(framework === undefined ? {} : { framework }),
  webroot: "{{ recipe.webroot }}",
  composer: "{{ recipe.composer }}",
  depends_on: ["database"],
});

/** What a PHP service needs to use the `cache` service `redisOption` adds. */
export const phpRedisClient = { extensions: ["redis"], depends_on: ["cache"] } as const;

export const drupalOptions = {
  php: phpOption,
  webserver: {
    type: { kind: "enum", values: ["apache", "nginx"] },
    default: "apache",
    prompt: { message: "Web server" },
  },
  database: {
    type: { kind: "enum", values: drupalDatabases },
    default: "mariadb:11.4",
    prompt: { message: "Database" },
  },
  composer: composerOption,
} as const satisfies Readonly<Record<string, RecipeSourceOption>>;

const defaultDrupalWebroot = webrootOption("web");
export const drupalSiteOptions = {
  ...drupalOptions,
  webroot: {
    ...defaultDrupalWebroot,
    prompt: {
      ...defaultDrupalWebroot.prompt,
      message: "PHP webroot (for a new scaffold, use a directory name such as web or docroot)",
      validationMessage:
        "Enter a PHP webroot path. For a new scaffold, use one directory name such as web or docroot.",
    },
  },
  testing: {
    type: { kind: "boolean" },
    default: false,
    prompt: { message: "Add PHPUnit and browser testing?" },
  },
  cron: {
    type: { kind: "boolean" },
    default: false,
    prompt: { message: "Run Drupal cron every hour?" },
  },
} as const satisfies Readonly<Record<string, RecipeSourceOption>>;

export const drupalCronVariant = {
  when: "{{ recipe.cron }}",
  config: {
    services: {
      appserver: {
        environment: {
          DRUSH_OPTIONS_URI:
            '{{ eq(recipe.webserver, "nginx") ? services.edge.url : services.appserver.url }}',
        },
        schedule: [
          {
            name: "drupal-cron",
            every: "@hourly",
            run: "cd /app && exec vendor/bin/drush cron",
            user: "www-data",
          },
        ],
      },
    },
  },
} as const satisfies RecipeConfigLayer;

/** Separate additions avoid deleting Apache fields in the FPM branch. */
export const phpWebVariantsFor = (options: {
  readonly webroot: string;
  readonly uploadDirs: readonly string[];
  readonly fpmAppserver?: Readonly<Record<string, unknown>>;
  readonly edge?: Readonly<Record<string, unknown>>;
}) =>
  [
    {
      when: '{{ eq(recipe.webserver, "apache") }}',
      config: {
        services: {
          appserver: { allowOverride: true, port: 80, routes: defaultRoutes, uploadDirs: options.uploadDirs },
        },
      },
    },
    {
      when: '{{ eq(recipe.webserver, "nginx") }}',
      config: {
        services: {
          appserver: { via: "fpm", ...options.fpmAppserver },
          edge: {
            type: "nginx",
            backend: "appserver",
            webroot: options.webroot,
            uploadDirs: options.uploadDirs,
            routes: defaultRoutes,
            ...options.edge,
          },
        },
      },
    },
  ] as const satisfies readonly RecipeConfigLayer[];

export const drupalWebVariantsFor = (webroot: string, edge: Readonly<Record<string, unknown>> = {}) =>
  phpWebVariantsFor({ webroot, uploadDirs: ["sites/*/files"], edge });

export const drupalWebVariants = drupalWebVariantsFor("{{ recipe.webroot }}");
