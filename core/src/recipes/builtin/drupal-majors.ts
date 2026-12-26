import type { PromptChoiceConstraint, RecipeMessage, RecipeSourceOption } from "@lando/sdk/schema";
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
const phpBelow = (version: string, minimum: string): boolean => {
  const [major, minor] = version.split(".").map(Number);
  const [reqMajor, reqMinor] = minimum.split(".").map(Number);
  return (major ?? 0) < (reqMajor ?? 0) || (major === reqMajor && (minor ?? 0) < (reqMinor ?? 0));
};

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

const drupalPhpConstraints = (phpVersions: readonly string[]): readonly PromptChoiceConstraint[] =>
  supported.flatMap(({ major, php }) => {
    const [first, ...rest] = phpVersions.filter((version) => phpBelow(version, php));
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
    const [first, ...rest] = drupalPostgres.filter((choice) => postgresBelow(choice, postgres));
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

type EnumOption = RecipeSourceOption & {
  readonly type: { readonly kind: "enum"; readonly values: readonly string[] };
};

/** Apply supported Drupal major PHP and PostgreSQL constraints to shared Drupal recipe options. */
export const withDrupalVersionConstraints = <
  T extends { readonly php: EnumOption; readonly database: RecipeSourceOption },
>(
  options: T,
) => ({
  ...options,
  php: { ...options.php, constraints: drupalPhpConstraints(options.php.type.values) },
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
