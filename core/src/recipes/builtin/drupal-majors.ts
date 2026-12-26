import type { RecipeMessage } from "@lando/sdk/schema";
import policy from "../../../container-helper/drupal-majors.json";
import { mariaDatabases, mysqlDatabases, postgresDatabases } from "./source-database.ts";

const supported = Object.entries(policy).flatMap(([major, row]) =>
  "endOfLife" in row ? [] : [{ major, ...row }],
);

const [firstMajor, ...remainingMajors] = supported.map(({ major }) => major);
if (firstMajor === undefined) throw new Error("Drupal policy must include at least one selectable major.");
export const selectableDrupalMajors = [firstMajor, ...remainingMajors] as const;

const anyOf = (conditions: readonly string[]) =>
  conditions.length === 1 ? conditions[0] : `or(${conditions.join(", ")})`;
const isMajor = (major: string) =>
  anyOf([`eq(options.drupal, "${major}")`, `startsWith(options.drupal, "${major}.")`]);
const postgresBelow = (choice: string, minimum: string) =>
  Number(choice.slice("postgres:".length)) < Number(minimum);

/** The major every Drupal recipe installs unless the user picks another; `drupal/cms` requires core 11. */
export const defaultDrupalMajor = "11" satisfies keyof typeof policy;
const drupalPostgres = postgresDatabases.filter(
  (choice) => !postgresBelow(choice, policy[defaultDrupalMajor].postgres),
);

/**
 * The reviewed choices the default Drupal major accepts. Every reviewed MariaDB and MySQL version
 * meets the minimums of Drupal 11 (10.6 and 8.0) and Drupal 12 (10.11 and 8.0).
 */
export const drupalDatabases = [...mariaDatabases, ...mysqlDatabases, ...drupalPostgres] as const;

/** Init notices for a PHP or PostgreSQL choice that the selected Drupal major does not support. */
export const drupalVersionMessages: readonly RecipeMessage[] = supported.flatMap(
  ({ major, php, postgres }) => {
    const oldPostgres = drupalPostgres.filter((choice) => postgresBelow(choice, postgres));
    return [
      {
        text: `Drupal ${major} needs PHP ${php} or newer. Set recipe.options.php to ${php} or newer in .lando.yml before lando start.`,
        when: `{{ and(${isMajor(major)}, semver.satisfies(join([options.php, "0"], "."), "<${php}.0")) }}`,
      },
      ...(oldPostgres.length === 0
        ? []
        : [
            {
              text: `Drupal ${major} needs PostgreSQL ${postgres} or newer. Set recipe.options.database to postgres:${postgres} in .lando.yml before lando start.`,
              when: `{{ and(${isMajor(major)}, ${anyOf(oldPostgres.map((choice) => `eq(options.database, "${choice}")`))}) }}`,
            },
          ]),
    ];
  },
);

const drupalPhpunitNotice =
  "lando phpunit cannot run on Drupal 12 yet: Drupal 12 release packages leave out core/tests. Follow https://github.com/lando/v4-preview/issues/3596.";

export const drupalContribPhpunitMessage = {
  text: drupalPhpunitNotice,
  when: `{{ ${isMajor("12")} }}`,
} satisfies RecipeMessage;

export const drupalSitePhpunitMessage = {
  text: drupalPhpunitNotice,
  when: `{{ and(${isMajor("12")}, options.testing) }}`,
} satisfies RecipeMessage;
