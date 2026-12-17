import type { RecipeSource } from "@lando/sdk/schema";
import { drupalSitePhpunitMessage, drupalVersionMessages, selectableDrupalMajors } from "../drupal-majors.ts";
import { drupalSiteTestingVariants } from "../drupal-testing.ts";
import { siteDr, siteDrush, siteQualityTooling } from "../drupal-tooling.ts";
import {
  composerTool,
  drupalCronVariant,
  drupalSiteOptions,
  drupalWebVariants,
  phpAppserver,
} from "../source-php.ts";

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
      type: { kind: "enum", values: selectableDrupalMajors },
      default: "11",
      prompt: {
        message: "Drupal major version",
        validationMessage: `Choose a supported Drupal major: ${selectableDrupalMajors.join(" or ")}.`,
      },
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
    ...drupalVersionMessages,
    drupalSitePhpunitMessage,
  ],
} as const satisfies RecipeSource;
