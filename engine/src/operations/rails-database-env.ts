import { join } from "node:path";
import {
  type AppPlanBase,
  ConfigLintRule,
  type ConfigLintViolation,
  type LandoCommandWarning,
  type ServiceName,
} from "@lando/sdk/schema";
import type { FileStat, FileSystem } from "@lando/sdk/services";
import { type Context, Effect, Predicate, Result } from "effect";
import {
  type ServiceConfigOwner,
  serviceConfigOwnerName,
  serviceConfigOwners,
} from "./service-config-owners.ts";

const RAILS_DATABASE_RELATIVE_PATH = ["config", "database.yml"] as const;
const RUBY_EXTENSION_KEY = "lando-service-ruby";
/** A config/database.yml larger than this is not inspected. */
const MAX_DATABASE_YML_BYTES = 1_048_576;
const POSTGRES_IDENTIFIER_MAX_BYTES = 63;
const ERB_SENTINEL = "__LANDO_ERB_DYNAMIC__";

type RailsDatabaseWarning = Extract<LandoCommandWarning, { code: "LANDO_RAILS_DATABASE_CONFIG" }>;

export type RailsDatabaseIssueKind =
  | "database-url-shadows-test"
  | "rails-env-shadows-test"
  | "same-test-database"
  | "postgres-name-truncation"
  | "dev-database-mismatch";

export interface RailsEnvironmentDatabaseEntry {
  readonly adapter: string | undefined;
  readonly database: string | undefined;
  readonly hasUrl: boolean;
}

export interface RailsDatabaseConfig {
  readonly file: string;
  readonly hasTestSection: boolean;
  readonly development: RailsEnvironmentDatabaseEntry | undefined;
  readonly test: RailsEnvironmentDatabaseEntry | undefined;
}

interface RailsDatabaseFinding {
  readonly service: ServiceName;
  readonly issue: RailsDatabaseIssueKind;
  readonly name: string;
  readonly file: string;
  readonly path: ReadonlyArray<string>;
  readonly message: string;
  readonly remediation: string;
}

const isRailsService = (service: ServiceConfigOwner): boolean => {
  if (!service.type.startsWith("ruby:")) return false;
  const extension = service.extensions[RUBY_EXTENSION_KEY];
  return Predicate.isObject(extension) && !Array.isArray(extension) && extension.framework === "rails";
};

const isPostgresService = (
  service: ServiceConfigOwner,
): service is ServiceConfigOwner & { readonly connection: NonNullable<ServiceConfigOwner["connection"]> } =>
  service.connection?.family === "postgres";

const isPostgresAdapter = (adapter: string | undefined): boolean =>
  adapter === "postgresql" || adapter === "postgis";

export const planHasRailsService = (plan: Pick<AppPlanBase, "services">): boolean =>
  serviceConfigOwners(plan.services).some(isRailsService);

/**
 * Truncates an identifier at UTF-8 code-point boundaries to PostgreSQL's 63-byte
 * `NAMEDATALEN - 1` limit, matching `truncate_identifier` / `pg_mbcliplen`.
 */
export const truncatePostgresIdentifier = (value: string): string => {
  if (Buffer.byteLength(value, "utf8") <= POSTGRES_IDENTIFIER_MAX_BYTES) return value;
  let bytes = 0;
  let out = "";
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > POSTGRES_IDENTIFIER_MAX_BYTES) break;
    bytes += charBytes;
    out += char;
  }
  return out;
};

/**
 * Replaces ERB output (`<%= ... %>`) and comment (`<%# ... %>`) tags with YAML-safe
 * sentinels so `Bun.YAML.parse` can read stock Rails `config/database.yml` files
 * (which use YAML anchors, merge keys, and ERB expressions). Returns `undefined`
 * when Ruby control-flow ERB (`<% if ... %>`) or unclosed tags appear so Lando
 * never guesses conditional YAML structure.
 */
const maskErbForYaml = (source: string): string | undefined => {
  let out = "";
  let index = 0;
  let quote: "'" | '"' | undefined;
  let inComment = false;

  while (index < source.length) {
    const char = source[index];
    if (char === undefined) break;

    if (inComment) {
      out += char;
      if (char === "\n") inComment = false;
      index += 1;
      continue;
    }

    if (char === "<" && source[index + 1] === "%") {
      const close = source.indexOf("%>", index + 2);
      if (close === -1) return undefined;
      const bodyStart = index + 2;
      const afterOpen = source[bodyStart];
      const isComment = afterOpen === "#";
      const isExpression = afterOpen === "=" || (afterOpen === "-" && source[bodyStart + 1] === "=");
      if (isComment) {
        // Strip ERB comments without disturbing line structure.
        const tag = source.slice(index, close + 2);
        out += tag.replace(/[^\n]/gu, "");
      } else if (isExpression) {
        out += ERB_SENTINEL;
      } else {
        return undefined;
      }
      index = close + 2;
      continue;
    }

    if (quote === undefined) {
      if ((char === "'" || char === '"') && (index === 0 || /[\s:,[\]{-]/u.test(source[index - 1] ?? ""))) {
        quote = char;
      } else if (char === "#" && (index === 0 || /\s/u.test(source[index - 1] ?? ""))) {
        inComment = true;
      }
    } else if (quote === "'" && char === "'") {
      if (source[index + 1] === "'") {
        out += "''";
        index += 2;
        continue;
      }
      quote = undefined;
    } else if (quote === '"') {
      if (char === "\\") {
        out += source.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (char === '"') quote = undefined;
    }

    out += char;
    index += 1;
  }

  return out;
};

const literalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && !value.includes(ERB_SENTINEL) ? value : undefined;

const extractDatabaseEntry = (section: unknown): RailsEnvironmentDatabaseEntry | undefined => {
  if (!Predicate.isObject(section) || Array.isArray(section)) return undefined;
  const target =
    "adapter" in section || "database" in section || "url" in section
      ? section
      : Predicate.isObject(section.primary) && !Array.isArray(section.primary)
        ? section.primary
        : undefined;
  if (target === undefined) return undefined;
  return {
    adapter: literalString(target.adapter),
    database: literalString(target.database),
    hasUrl: typeof target.url === "string" && target.url.length > 0,
  };
};

export const parseRailsDatabaseYaml = (file: string, text: string): RailsDatabaseConfig | undefined => {
  const masked = maskErbForYaml(text);
  if (masked === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(masked);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) return undefined;
  const hasDevSection = Predicate.isObject(parsed.development) && !Array.isArray(parsed.development);
  const hasTestSection = Predicate.isObject(parsed.test) && !Array.isArray(parsed.test);
  if (!hasDevSection && !hasTestSection) return undefined;
  return {
    file,
    hasTestSection,
    development: extractDatabaseEntry(parsed.development),
    test: extractDatabaseEntry(parsed.test),
  };
};

const readSelectedDatabaseFile = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  file: string,
  stat: FileStat,
) {
  if (!stat.isFile || stat.size > MAX_DATABASE_YML_BYTES) return undefined;
  const text = yield* fileSystem.readText(file).pipe(Effect.result);
  if (Result.isFailure(text)) return undefined;
  return parseRailsDatabaseYaml(file, text.success);
});

/**
 * Reads `config/database.yml` from `appRoot`, or returns `undefined` when missing,
 * unreadable, larger than 1 MiB, or not parseable without executing ERB control flow.
 */
export const readRailsDatabaseConfig = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  appRoot: string,
) {
  const file = join(appRoot, ...RAILS_DATABASE_RELATIVE_PATH);
  const stat = yield* fileSystem.stat(file).pipe(Effect.result);
  if (Result.isFailure(stat)) return undefined;
  return yield* readSelectedDatabaseFile(fileSystem, file, stat.success);
});

const selectRailsDatabaseFindings = (
  plan: Pick<AppPlanBase, "services" | "primaryService">,
  config: RailsDatabaseConfig,
): ReadonlyArray<RailsDatabaseFinding> => {
  const owners = serviceConfigOwners(plan.services);
  const railsServices = owners.filter(isRailsService);
  if (railsServices.length === 0) return [];
  const postgresServices = owners.filter(isPostgresService);
  const effectiveTestAdapter = config.test?.adapter ?? config.development?.adapter;
  const usesPostgres = isPostgresAdapter(effectiveTestAdapter) || postgresServices.length > 0;
  const findings: RailsDatabaseFinding[] = [];

  for (const service of railsServices) {
    if (
      config.hasTestSection &&
      config.test?.hasUrl !== true &&
      Object.hasOwn(service.environment, "DATABASE_URL") &&
      service.environment.DATABASE_URL !== undefined
    ) {
      findings.push({
        service: service.name,
        issue: "database-url-shadows-test",
        name: "DATABASE_URL",
        file: config.file,
        path: ["services", service.name, "environment", "DATABASE_URL"],
        message: `config/database.yml configures a test database, but services.${service.name} sets DATABASE_URL in the container environment, which Active Record merges into every environment including test.`,
        remediation: usesPostgres
          ? `Remove DATABASE_URL from services.${service.name}.environment and pass PGHOST, PGPORT, PGUSER, and PGPASSWORD instead so Active Record keeps development and test databases separate.`
          : `Remove DATABASE_URL from services.${service.name}.environment so Active Record uses config/database.yml per environment.`,
      });
    }

    if (Object.hasOwn(service.environment, "RAILS_ENV") && service.environment.RAILS_ENV === "development") {
      findings.push({
        service: service.name,
        issue: "rails-env-shadows-test",
        name: "RAILS_ENV",
        file: config.file,
        path: ["services", service.name, "environment", "RAILS_ENV"],
        message: `services.${service.name} exports RAILS_ENV=development in the container environment, which prevents test/test_helper.rb and RSpec's rails_helper.rb (ENV["RAILS_ENV"] ||= "test") from selecting test on direct test boots.`,
        remediation: `Remove RAILS_ENV from services.${service.name}.environment; Rails defaults to development when RAILS_ENV is unset.`,
      });
    }
  }

  const primary = plan.primaryService === undefined ? undefined : plan.services[plan.primaryService];
  const primaryOwner = primary === undefined ? undefined : serviceConfigOwnerName(primary);
  const anchorRailsService =
    railsServices.find((service) => service.name === primaryOwner) ?? railsServices[0];
  const devDb = config.development?.database;
  const testDb = config.test?.database;

  if (anchorRailsService !== undefined && devDb !== undefined && testDb !== undefined) {
    if (devDb === testDb) {
      findings.push({
        service: anchorRailsService.name,
        issue: "same-test-database",
        name: testDb,
        file: config.file,
        path: ["services", anchorRailsService.name],
        message: `config/database.yml configures both development and test to use the same database (${devDb}), so running tests can overwrite development data.`,
        remediation: "Configure distinct development and test database names in config/database.yml.",
      });
    } else if (isPostgresAdapter(effectiveTestAdapter)) {
      const truncDev = truncatePostgresIdentifier(devDb);
      const truncTest = truncatePostgresIdentifier(testDb);
      if (truncDev === truncTest) {
        findings.push({
          service: anchorRailsService.name,
          issue: "postgres-name-truncation",
          name: testDb,
          file: config.file,
          path: ["services", anchorRailsService.name],
          message: `config/database.yml configures PostgreSQL databases ${devDb} and ${testDb}, which both truncate to the same 63-byte PostgreSQL name (${truncDev}), so tests connect to the development database.`,
          remediation:
            "Shorten the development and test database names in config/database.yml so both fit within 63 UTF-8 bytes and remain distinct.",
        });
      }
    }
  }

  const singlePostgresService = postgresServices.length === 1 ? postgresServices[0] : undefined;
  if (
    singlePostgresService !== undefined &&
    isPostgresAdapter(config.development?.adapter) &&
    devDb !== undefined
  ) {
    const pgService = singlePostgresService;
    const pgDb = pgService.connection.creds.database;
    if (pgDb.length > 0 && truncatePostgresIdentifier(devDb) !== truncatePostgresIdentifier(pgDb)) {
      findings.push({
        service: pgService.name,
        issue: "dev-database-mismatch",
        name: devDb,
        file: config.file,
        path: ["services", pgService.name, "creds", "database"],
        message: `config/database.yml uses PostgreSQL database ${devDb} for development, while services.${pgService.name} defaults to ${pgDb}, so lando psql and lando db:* will target ${pgDb} instead.`,
        remediation: `Set services.${pgService.name}.creds.database to ${devDb} (or update config/database.yml) so Lando database commands target your Rails development database.`,
      });
    }
  }

  return findings;
};

export const selectRailsDatabaseWarnings = (
  plan: Pick<AppPlanBase, "services" | "primaryService">,
  config: RailsDatabaseConfig,
): ReadonlyArray<RailsDatabaseWarning> =>
  selectRailsDatabaseFindings(plan, config).map((finding) => ({
    code: "LANDO_RAILS_DATABASE_CONFIG",
    message: finding.message,
    remediation: finding.remediation,
    context: {
      service: finding.service,
      issue: finding.issue,
      name: finding.name,
      file: finding.file,
    },
  }));

export const selectRailsDatabaseLintViolations = (
  plan: Pick<AppPlanBase, "services" | "primaryService">,
  config: RailsDatabaseConfig,
): ReadonlyArray<ConfigLintViolation> =>
  selectRailsDatabaseFindings(plan, config).map((finding) => ({
    rule: ConfigLintRule.ServiceRailsDatabase,
    severity: "warning",
    path: finding.path,
    message: finding.message,
    suggestion: finding.remediation,
    scopes: ["effective"],
  }));
