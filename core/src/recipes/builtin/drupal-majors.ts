import type { PromptChoiceConstraint, RecipeMessage } from "@lando/sdk/schema";
import policy from "../../../container-helper/drupal-majors.json";
import { drupalOptions, phpOption } from "./source-php.ts";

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
const phpBelow = (version: string, minimum: string): boolean => {
  const [major, minor] = version.split(".").map(Number);
  const [reqMajor, reqMinor] = minimum.split(".").map(Number);
  return (major ?? 0) < (reqMajor ?? 0) || (major === reqMajor && (minor ?? 0) < (reqMinor ?? 0));
};
const postgresChoices = drupalOptions.database.type.values.flatMap((choice) =>
  choice.startsWith("postgres:") ? [choice] : [],
);

const drupalPhpConstraints: readonly PromptChoiceConstraint[] = supported.flatMap(({ major, php }) => {
  const [first, ...rest] = phpOption.type.values.filter((version) => phpBelow(version, php));
  return first === undefined
    ? []
    : [
        {
          when: `{{ ${isMajor(major)} }}`,
          exclude: [first, ...rest],
          message: `Drupal ${major} needs PHP ${php} or newer.`,
        },
      ];
});

const drupalDatabaseConstraints: readonly PromptChoiceConstraint[] = supported.flatMap(
  ({ major, postgres }) => {
    const [first, ...rest] = postgresChoices.filter((choice) =>
      below(choice.slice("postgres:".length), postgres),
    );
    return first === undefined
      ? []
      : [
          {
            when: `{{ ${isMajor(major)} }}`,
            exclude: [first, ...rest],
            message: `Drupal ${major} needs PostgreSQL ${postgres} or newer.`,
          },
        ];
  },
);

/** Apply supported Drupal major PHP and PostgreSQL constraints to shared Drupal recipe options. */
export const withDrupalVersionConstraints = <
  T extends { readonly php: typeof drupalOptions.php; readonly database: typeof drupalOptions.database },
>(
  options: T,
) => ({
  ...options,
  php: { ...options.php, constraints: drupalPhpConstraints },
  database: { ...options.database, constraints: drupalDatabaseConstraints },
});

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
