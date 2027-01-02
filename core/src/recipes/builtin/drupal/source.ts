import type { RecipeSource } from "@lando/sdk/schema";
import {
  defaultDrupalMajor,
  drupalSitePhpunitMessage,
  selectableDrupalMajors,
  withDrupalVersionConstraints,
} from "../drupal-majors.ts";
import { drupalSiteTestingVariants } from "../drupal-testing.ts";
import { drupalComposer, siteDr, siteDrush, siteQualityTooling } from "../drupal-tooling.ts";
import { drupalCronVariant, drupalSiteOptions, drupalWebVariants, phpAppserver } from "../source-php.ts";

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
      default: defaultDrupalMajor,
      prompt: {
        message: "Drupal major version",
        validationMessage: `Choose a supported Drupal major: ${selectableDrupalMajors.join(" or ")}.`,
      },
    },
    ...withDrupalVersionConstraints(drupalSiteOptions),
  },
  config: {
    lando: "^4",
    primary: "appserver",
    pages: { admin: "user/login" },
    services: {
      appserver: {
        ...phpAppserver(),
        build: {
          app: [
            {
              run: 'lando-drupal-scaffold {{ recipe.drupal }} "$LANDO_WEBROOT" --testing={{ recipe.testing }}',
            },
          ],
        },
      },
      database: { type: "{{ recipe.database }}" },
    },
    tooling: {
      drush: siteDrush,
      dr: siteDr,
      composer: drupalComposer,
      ...siteQualityTooling,
    },
  },
  variants: [...drupalWebVariants, drupalCronVariant, ...drupalSiteTestingVariants],
  messages: [
    {
      text: "Run 'lando start' to start the stack and scaffold Drupal with project-local Drush.",
    },
    drupalSitePhpunitMessage,
  ],
} as const satisfies RecipeSource;
