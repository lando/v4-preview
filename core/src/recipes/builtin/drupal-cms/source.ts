import type { RecipeSource } from "@lando/sdk/schema";
import { drupalDatabaseUrl, drupalSiteTestingVariants } from "../drupal-testing.ts";
import { drupalComposer, siteDr, siteDrush, siteQualityTooling } from "../drupal-tooling.ts";
import { drupalCronVariant, drupalSiteOptions, drupalWebVariants, phpAppserver } from "../source-php.ts";
import { DRUPAL_CMS_GIT_ARTIFACT, drupalCmsInstallCommand } from "./commands.ts";

export const source = {
  id: "drupal-cms",
  title: "Drupal CMS",
  description: "Drupal CMS with PHP, a database, and project-local Drush.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["drupal", "drupal-cms", "php", "mariadb"],
  options: drupalSiteOptions,
  config: {
    lando: "^4",
    primary: "appserver",
    pages: { admin: "user/login" },
    services: {
      appserver: {
        ...phpAppserver(),
        environment: { LANDO_DRUPAL_CMS_DB_URL: drupalDatabaseUrl },
        build: {
          artifact: [DRUPAL_CMS_GIT_ARTIFACT],
          app: [{ run: 'lando-drupal-cms-scaffold "$LANDO_WEBROOT" --testing={{ recipe.testing }}' }],
        },
      },
      database: { type: "{{ recipe.database }}" },
    },
    tooling: {
      drush: siteDrush,
      dr: siteDr,
      composer: drupalComposer,
      ...siteQualityTooling,
      "drupal-cms-install": {
        service: "appserver",
        dir: "/app",
        description:
          "Install Drupal CMS 2 with the drupal_cms_starter recipe, replacing any existing site database.",
        destructive: true,
        arguments: false,
        cmd: drupalCmsInstallCommand,
      },
    },
  },
  variants: [...drupalWebVariants, drupalCronVariant, ...drupalSiteTestingVariants],
  messages: [
    {
      text: "Run 'lando start' to scaffold Drupal CMS, then install with 'lando drupal-cms-install'.",
    },
  ],
} as const satisfies RecipeSource;
