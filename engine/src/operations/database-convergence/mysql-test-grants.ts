import { quoteMysqlIdentifier } from "@lando/sdk/database-creds";

const DATABASE_MAX_BYTES = 64;
const TEST_DATABASE_SUFFIX = "_test";
const TEST_DATABASE_PREFIX = "test_";
const DEVELOPMENT_DATABASE_SUFFIX = "_development";

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).length;
const escapeLikeWildcard = (value: string): string => value.replaceAll("_", "\\_");

export interface MysqlTestSchemaGrant {
  /** Raw grant pattern as stored in `mysql.db.Db` (without backticks or `.*`). */
  readonly pattern: string;
  /** Quoted `GRANT ALL PRIVILEGES ON <scope>` target, e.g. `` `app\_test%`.* ``. */
  readonly scope: string;
  /** Equivalent `SHOW GRANTS` scope targets that satisfy this grant. */
  readonly acceptedScopes: readonly string[];
}

const isAlreadyTestDatabase = (database: string): boolean => {
  const lower = database.toLowerCase();
  return lower.endsWith(TEST_DATABASE_SUFFIX) || lower.startsWith(TEST_DATABASE_PREFIX);
};

const suffixGrant = (base: string, partialRevokes: boolean): MysqlTestSchemaGrant | undefined => {
  if (partialRevokes) {
    const exact = `${base}${TEST_DATABASE_SUFFIX}`;
    if (utf8ByteLength(exact) > DATABASE_MAX_BYTES) return undefined;
    const scope = `${quoteMysqlIdentifier(exact)}.*`;
    return { pattern: exact, scope, acceptedScopes: [scope, `${exact}.*`] };
  }
  const escaped = escapeLikeWildcard(base);
  const wildcard = `${escaped}\\_test%`;
  if (utf8ByteLength(wildcard) <= DATABASE_MAX_BYTES) {
    const scope = `${quoteMysqlIdentifier(wildcard)}.*`;
    return { pattern: wildcard, scope, acceptedScopes: [scope] };
  }
  const exact = `${escaped}\\_test`;
  if (utf8ByteLength(exact) <= DATABASE_MAX_BYTES) {
    const scope = `${quoteMysqlIdentifier(exact)}.*`;
    return { pattern: exact, scope, acceptedScopes: [scope] };
  }
  return undefined;
};

const prefixGrant = (base: string, partialRevokes: boolean): MysqlTestSchemaGrant | undefined => {
  if (partialRevokes) {
    const exact = `${TEST_DATABASE_PREFIX}${base}`;
    if (utf8ByteLength(exact) > DATABASE_MAX_BYTES) return undefined;
    const scope = `${quoteMysqlIdentifier(exact)}.*`;
    return { pattern: exact, scope, acceptedScopes: [scope, `${exact}.*`] };
  }
  const escaped = escapeLikeWildcard(base);
  const wildcard = `test\\_${escaped}%`;
  if (utf8ByteLength(wildcard) <= DATABASE_MAX_BYTES) {
    const scope = `${quoteMysqlIdentifier(wildcard)}.*`;
    return { pattern: wildcard, scope, acceptedScopes: [scope] };
  }
  const exact = `test\\_${escaped}`;
  if (utf8ByteLength(exact) <= DATABASE_MAX_BYTES) {
    const scope = `${quoteMysqlIdentifier(exact)}.*`;
    return { pattern: exact, scope, acceptedScopes: [scope] };
  }
  return undefined;
};

/**
 * Deterministic, scoped test-schema grants derived from a MySQL/MariaDB primary
 * database name:
 * - Suffix `<db>_test%` (Symfony, Laravel, ParaTest, PHPUnit parallel workers)
 * - Rails stem `<stem>_test%` when `<db>` ends with `_development`
 * - Prefix `test_<db>%` (Django `manage.py test`, `pytest-django`, parallel workers)
 *
 * Databases already named as test schemas (`*_test` or `test_*`, case-insensitively)
 * receive no extra grants. Patterns that exceed MySQL's 64-byte `mysql.db.Db` limit
 * fall back to the exact non-wildcard form or are skipped. Under `partial_revokes=ON`,
 * database grants are literals without wildcards, so each grant uses the exact schema name.
 */
export const mysqlTestSchemaGrants = (
  database: string,
  partialRevokes: boolean,
): readonly MysqlTestSchemaGrant[] => {
  if (
    database.length === 0 ||
    database.includes("%") ||
    database.includes("\\") ||
    isAlreadyTestDatabase(database)
  ) {
    return [];
  }

  const grants: MysqlTestSchemaGrant[] = [];
  const seen = new Set<string>();
  const add = (grant: MysqlTestSchemaGrant | undefined): void => {
    if (grant === undefined || seen.has(grant.pattern)) return;
    seen.add(grant.pattern);
    grants.push(grant);
  };

  add(suffixGrant(database, partialRevokes));
  if (database.toLowerCase().endsWith(DEVELOPMENT_DATABASE_SUFFIX)) {
    const stem = database.slice(0, -DEVELOPMENT_DATABASE_SUFFIX.length);
    if (stem.length > 0 && !isAlreadyTestDatabase(stem)) {
      add(suffixGrant(stem, partialRevokes));
    }
  }
  add(prefixGrant(database, partialRevokes));

  return grants;
};
