import type { RecipeSource } from "@lando/sdk/schema";
import { drupalSiteTestingVariants } from "../drupal-testing.ts";
import { siteDr, siteDrush, siteQualityTooling } from "../drupal-tooling.ts";
import {
  composerTool,
  drupalCronVariant,
  drupalSiteOptions,
  drupalWebVariants,
  phpAppserver,
} from "../source-php.ts";

const majors = ["11", "10", "12"] as const;
const defaultMajor = "11";

const scaffold = (testing: boolean) => ({
  services: {
    appserver: {
      build: {
        app: [
          {
            run: `lando-drupal-scaffold {{ recipe.drupal }} "$LANDO_WEBROOT" --testing=${testing}`,
          },
        ],
      },
    },
  },
});

export const source = {
  id: "drupal",
  title: "Drupal",
  description: "Drupal with PHP, a database, and project-local Drush.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["drupal", "php", "mariadb"],
  options: {
    drupal: {
      type: { kind: "enum", values: majors },
      default: defaultMajor,
      prompt: { message: "Drupal major version" },
    },
    ...drupalSiteOptions,
  },
  config: {
    runtime: 4,
    primary: "appserver",
    services: {
      appserver: {
        ...phpAppserver(),
        ...scaffold(false).services.appserver,
      },
      database: { type: "{{ recipe.database }}" },
    },
    tooling: {
      drush: siteDrush,
      dr: siteDr,
      composer: composerTool,
      ...siteQualityTooling,
    },
  },
  variants: [
    ...drupalWebVariants,
    drupalCronVariant,
    {
      when: "{{ options.testing }}",
      config: scaffold(true),
    },
    ...drupalSiteTestingVariants,
  ],
  messages: [
    {
      text: "Run 'lando start' to start the stack and scaffold Drupal with project-local Drush.",
    },
    {
      text: "Drupal 10 reached end of life on 2026-12-09. Prefer a supported Drupal major for new projects.",
      when: '{{ eq(options.drupal, "10") }}',
    },
    {
      text: "Drupal 12 requires PHP 8.5 or newer. Set recipe.options.php to 8.5 or 8.6 in .lando.yml.",
      when: '{{ and(eq(options.drupal, "12"), lt(options.php, "8.5")) }}',
    },
    {
      text: "Drupal 12 requires PostgreSQL 18 or newer. Set database to postgres:18.",
      when: '{{ and(eq(options.drupal, "12"), eq(options.database, "postgres:16")) }}',
    },
  ],
} as const satisfies RecipeSource;
