import type { MysqlFamily } from "@lando/sdk/database-creds";
import { SqlDumpIncompatibleError } from "@lando/sdk/errors";
import { type MysqlServer, isKnownCollation, judgeCollation } from "./mysql-collations.ts";
import { type MysqlRelease, isDroppableSqlMode, isKnownSqlMode } from "./mysql-sql-modes.ts";

/** What a dump can need that its target lacks. */
type DumpFeature = SqlDumpIncompatibleError["feature"];

/** The service types a refusal can point to, each with the product it runs. */
const SUGGESTIONS = [
  { type: "mariadb:11.4", product: "MariaDB 11.4", dialect: "mariadb", version: 110_400 },
  { type: "mysql:8.4", product: "MySQL 8.4", dialect: "mysql", version: 80_400 },
] as const;

/** How each feature reads in a message, what it is for, and which releases are known to have one. */
const FEATURES: Record<
  DumpFeature,
  {
    readonly unsupported: (name: string, service: string) => string;
    readonly rejected: (name: string) => string;
    readonly has: (release: MysqlRelease, name: string) => boolean;
  }
> = {
  collation: {
    unsupported: (name, service) =>
      `This dump sorts text with ${name}, a collation (a set of rules for sorting and comparing text) that the ${service} database doesn't have, and Lando knows no close match.`,
    rejected: (name) => `${name}, a collation (a set of rules for sorting and comparing text) the dump uses`,
    has: ({ dialect }, name) => isKnownCollation(dialect, name),
  },
  "sql-mode": {
    unsupported: (name, service) =>
      `This dump was written for ${name}, a SQL mode (a setting that changes how the database reads SQL) that the ${service} database doesn't have. Loading it without that mode could change what its SQL does.`,
    rejected: (name) =>
      `${name}, a SQL mode (a setting that changes how the database reads SQL) the dump turns on`,
    has: isKnownSqlMode,
  },
};

/** What to do about it: a service type that has the feature, of the target's own family if it can be. */
const wayForward = (service: string, family: MysqlFamily, feature: DumpFeature, name: string): string => {
  if (feature === "sql-mode" && isDroppableSqlMode(family, name) === true)
    return `The database doesn't need it. Take ${name} out of each sql_mode setting in the dump, and load it again.`;
  const [suggestion] = SUGGESTIONS.filter((release) => FEATURES[feature].has(release, name)).toSorted(
    (left, right) => Number(right.dialect === family) - Number(left.dialect === family),
  );
  if (suggestion === undefined)
    return "Load the dump into a service with the same database type and version it came from.";
  const { type, product, dialect } = suggestion;
  // Every type Lando ships has what its product has, so this server runs from an image of its own, which
  // another type would not change.
  if (dialect === family)
    return `${product} has it. Add a second service with type ${type}, run \`lando start\`, and load the dump there with \`--service\`.`;
  return `${product} has it. Run \`lando app:config:set services.${service}.type ${type}\`, remove \`image:\` from ${service} if it sets one, run \`lando start\`, and load the dump again. ${service} then starts with an empty database; its current data stays in a separate volume and comes back when you undo these changes.`;
};

/** Refuses a dump before anything loads, because the target lacks something the dump names. */
export const unsupportedDumpError = (
  service: string,
  family: MysqlFamily,
  feature: DumpFeature,
  name: string,
): SqlDumpIncompatibleError =>
  new SqlDumpIncompatibleError({
    message: `${FEATURES[feature].unsupported(name, service)} Nothing was imported, and the database is unchanged.`,
    service,
    feature,
    missing: name,
    reason: "unsupported",
    remediation: wayForward(service, family, feature, name),
  });

const WHERE = String.raw`(?: at line \d+)?(?: in file: '[^']*')?`;
const REJECTIONS: ReadonlyArray<readonly [DumpFeature, RegExp]> = [
  [
    "collation",
    new RegExp(`^ERROR 1273 \\(HY000\\)${WHERE}: Unknown collation: '([A-Za-z0-9_]{1,64})'$`, "u"),
  ],
  [
    "sql-mode",
    new RegExp(
      `^ERROR 1231 \\(42000\\)${WHERE}: Variable 'sql_mode' can't be set to the value of '([A-Za-z0-9_]{1,64})'$`,
      "u",
    ),
  ],
];

/**
 * Names what the server lacked when that ended a client's load: the client exited with a failure, and
 * that error is the only one it printed and the last thing it said.
 */
export const rejectedDumpError = (
  service: string,
  family: MysqlFamily,
  failure: { readonly exitCode?: number | undefined; readonly stderrTail?: string | undefined },
  server?: MysqlServer,
): SqlDumpIncompatibleError | undefined => {
  const { exitCode, stderrTail } = failure;
  if (exitCode === undefined || exitCode === 0 || stderrTail === undefined) return undefined;
  const lines = stderrTail.trimEnd().split(/\r?\n/u);
  if (lines.filter((line) => line.startsWith("ERROR ")).length !== 1) return undefined;
  for (const [feature, rejection] of REJECTIONS) {
    const text = rejection.exec(lines.at(-1) ?? "")?.[1];
    if (text === undefined) continue;
    const name = feature === "collation" ? text.toLowerCase() : text.toUpperCase();
    // The server prints whatever it was given, such as `NULL` or a number.
    if (feature === "sql-mode" && isDroppableSqlMode(family, name) === undefined) continue;
    const verdict =
      feature === "collation" && server !== undefined ? judgeCollation(server, name, undefined) : undefined;
    return new SqlDumpIncompatibleError({
      message: `The ${service} database stopped loading the dump because it doesn't have ${FEATURES[feature].rejected(name)}. Statements before that point may already have run.`,
      service,
      feature,
      missing: name,
      reason: "server-rejected",
      exitCode,
      stderrTail,
      remediation:
        verdict?._tag === "replace"
          ? `Write ${verdict.name} instead of ${name} at that place in the dump, and load it again.`
          : wayForward(service, family, feature, name),
    });
  }
  return undefined;
};
