import type { RecipeMessage } from "@lando/sdk/schema";
import policy from "../../../container-helper/drupal-majors.json";
import { drupalOptions } from "./source-php.ts";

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
const below = (version: string, minimum: string) => Number(version) < Number(minimum);
const postgresChoices = drupalOptions.database.type.values.flatMap((choice) =>
  choice.startsWith("postgres:") ? [choice] : [],
);

/** Init notices for a PHP or PostgreSQL choice that the selected Drupal major does not support. */
export const drupalVersionMessages: readonly RecipeMessage[] = supported.flatMap(
  ({ major, php, postgres }) => {
    const oldPostgres = postgresChoices.filter((choice) => below(choice.slice("postgres:".length), postgres));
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
