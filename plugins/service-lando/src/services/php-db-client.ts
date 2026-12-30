import { ServiceFeatureError } from "@lando/sdk/errors";
import type { AppFeatureContext, AppFeatureDefinition, AppFeatureServiceView } from "@lando/sdk/services";
import { Effect } from "effect";

import { DATABASE_CLIENT_VERSION_KEY, officialImageSeries } from "./_data-version.ts";
import { ServiceConfigIssue } from "./_feature-helpers.ts";
import { MARIADB_VERSIONS } from "./mariadb.ts";
import { mongodbServiceType } from "./mongodb.ts";
import { MYSQL_VERSIONS } from "./mysql.ts";
import { phpDbClientBuildStepsForSources } from "./php-db-client-sources.ts";
import { type PhpBaseFamily, readPhpRuntimePolicy } from "./php-runtime-policy.ts";
import { POSTGRES_DEFAULT_VERSION, POSTGRES_VERSIONS } from "./postgres.ts";

export { PHP_MONGOSH_RELEASE } from "./php-db-client-sources.ts";

const PHP_FEATURE_ID = "service-lando.php";

export const PHP_DB_CLIENT_FEATURE_ID = "service-lando.php.db-client" as const;
export const PHP_DB_CLIENT_FAMILIES = ["mariadb", "mongodb", "mysql", "postgres"] as const;
export type PhpDbClientFamily = (typeof PHP_DB_CLIENT_FAMILIES)[number];

const uniqueVersions = (versions: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(versions)];

export const PHP_DB_CLIENT_VERSIONS = {
  mysql: [...MYSQL_VERSIONS],
  mariadb: [...MARIADB_VERSIONS],
  postgres: uniqueVersions(["14", ...POSTGRES_VERSIONS]),
  mongodb: uniqueVersions(["6", ...(mongodbServiceType.versions ?? ["7"]), "8"]),
} as const;

export const PHP_DB_CLIENT_DEFAULTS = {
  mysql: "8.0",
  mariadb: "11.4",
  postgres: POSTGRES_DEFAULT_VERSION,
  mongodb: "7",
} as const;

export type PhpDbClientSelection =
  | { readonly mode: "auto" }
  | { readonly mode: "disabled" }
  | { readonly mode: "explicit"; readonly family: PhpDbClientFamily; readonly version: string };

type ClientInstall = { readonly family: PhpDbClientFamily; readonly version: string };

const isFamily = (value: string): value is PhpDbClientFamily =>
  (PHP_DB_CLIENT_FAMILIES as ReadonlyArray<string>).includes(value);

const versionsFor = (family: PhpDbClientFamily): ReadonlyArray<string> => PHP_DB_CLIENT_VERSIONS[family];

export const PHP_DB_CLIENT_REMEDIATION = `Set dbClient: auto, dbClient: false, or a supported explicit client such as dbClient: "mariadb:11.4". Supported values: dbClient: auto, dbClient: false, ${PHP_DB_CLIENT_FAMILIES.flatMap(
  (family) => versionsFor(family).map((version) => `dbClient: "${family}:${version}"`),
).join(", ")}.`;

export const resolvePhpDbClient = (value: unknown): PhpDbClientSelection => {
  if (value === undefined || value === "auto") return { mode: "auto" };
  if (value === false) return { mode: "disabled" };
  if (typeof value === "string" && value.length > 0) {
    const separator = value.indexOf(":");
    const family = separator <= 0 ? "" : value.slice(0, separator);
    const version = separator <= 0 ? "" : value.slice(separator + 1);
    if (isFamily(family) && versionsFor(family).includes(version)) {
      return { mode: "explicit", family, version };
    }
  }
  throw new ServiceConfigIssue(
    ["dbClient"],
    `Unsupported database client ${JSON.stringify(value)}.`,
    PHP_DB_CLIENT_REMEDIATION,
  );
};

const compareVersions = (left: string, right: string): number =>
  left.localeCompare(right, undefined, { numeric: true });

type DatabaseVersion = { readonly serviceName: string; readonly version: string };

const VERSIONED_CLIENT_PRODUCTS = { mariadb: "MariaDB", mysql: "MySQL" } as const;

type UnresolvedDatabase =
  | ({
      readonly kind: "unsupported-version";
      readonly family: keyof typeof VERSIONED_CLIENT_PRODUCTS;
    } & DatabaseVersion)
  | { readonly kind: "unknown-mysql"; readonly serviceName: string };

/** Databases in the app for which no single client is the right automatic choice. */
type UndecidedClient =
  | UnresolvedDatabase
  | { readonly kind: "mixed-mysql"; readonly databases: ReadonlyArray<DatabaseVersion> };

type ClientDetection = UnresolvedDatabase | { readonly kind: "known"; readonly install: ClientInstall };

const resolvedVersionFor = (family: PhpDbClientFamily, view: AppFeatureServiceView): string | undefined => {
  const recorded = view.resolutionMetadata?.[DATABASE_CLIENT_VERSION_KEY];
  if (typeof recorded === "string") return recorded;
  const image = view.normalizedConfig.image;
  const build = view.normalizedConfig.build;
  if (image === undefined || (build !== undefined && "context" in build)) return undefined;
  const repository = family === "mongodb" ? "mongo" : family;
  const depth = family === "mariadb" || family === "mysql" ? 2 : 1;
  return officialImageSeries(image, repository, depth);
};

const familyFromService = (view: AppFeatureServiceView): ClientDetection | undefined => {
  const family = view.serviceType;
  if (!isFamily(family)) return undefined;
  const version = resolvedVersionFor(family, view);
  if (version !== undefined && versionsFor(family).includes(version)) {
    return { kind: "known", install: { family, version } };
  }
  if ((family === "mariadb" || family === "mysql") && version !== undefined) {
    return { kind: "unsupported-version", family, serviceName: view.serviceName, version };
  }
  if (family === "mysql" && view.normalizedConfig.image !== undefined) {
    return { kind: "unknown-mysql", serviceName: view.serviceName };
  }
  return { kind: "known", install: { family, version: PHP_DB_CLIENT_DEFAULTS[family] } };
};

export const detectPhpDbClients = (
  views: ReadonlyArray<AppFeatureServiceView>,
): ReadonlyArray<ClientInstall> | UndecidedClient => {
  const highest = new Map<PhpDbClientFamily, string>();
  const mysql: DatabaseVersion[] = [];
  for (const view of views) {
    const detection = familyFromService(view);
    if (detection === undefined) continue;
    if (detection.kind !== "known") return detection;
    const { family, version } = detection.install;
    if (family === "mysql") mysql.push({ serviceName: view.serviceName, version });
    const current = highest.get(family);
    if (current === undefined || compareVersions(version, current) > 0) highest.set(family, version);
  }
  if (new Set(mysql.map(({ version }) => version)).size > 1) return { kind: "mixed-mysql", databases: mysql };
  return PHP_DB_CLIENT_FAMILIES.flatMap((family) => {
    const version = highest.get(family);
    return version === undefined ? [] : [{ family, version }];
  });
};

export const phpDbClientBuildSteps = (
  installs: ReadonlyArray<ClientInstall>,
  family: PhpBaseFamily = "debian-bookworm",
) => phpDbClientBuildStepsForSources(installs, family);

const installsFor = (selection: PhpDbClientSelection, detected: ReadonlyArray<ClientInstall>) => {
  switch (selection.mode) {
    case "disabled":
      return [];
    case "explicit":
      return [{ family: selection.family, version: selection.version }];
    case "auto":
      return detected;
    default:
      return selection satisfies never;
  }
};

/** An unsupported `dbClient` is the app's mistake, not Lando's. */
const selectionFor = (feature: string, { serviceName, normalizedConfig }: AppFeatureServiceView) =>
  Effect.try({
    try: () => resolvePhpDbClient(normalizedConfig.dbClient),
    catch: (cause) => {
      if (!(cause instanceof ServiceConfigIssue)) throw cause;
      const { message, suggestion = PHP_DB_CLIENT_REMEDIATION } = cause;
      return new ServiceFeatureError({
        feature,
        service: serviceName,
        message,
        remediation: suggestion,
        issues: [{ path: ["services", serviceName, ...cause.path], message }],
      });
    },
  });

const list = (type: "conjunction" | "disjunction", values: ReadonlyArray<string>) =>
  new Intl.ListFormat("en", { type }).format(values);

const clientChoices = (family: PhpDbClientFamily, versions: ReadonlyArray<string>) =>
  list(
    "disjunction",
    versions.map((version) => `${family}:${version}`),
  );

/** What stopped automatic selection, and how to set `dbClient` instead. */
const describeUndecidedClient = (
  undecided: UndecidedClient,
): { readonly failure: string; readonly fix: (target: string) => string } => {
  switch (undecided.kind) {
    case "unsupported-version":
      return {
        failure: `for database service "${undecided.serviceName}" running ${VERSIONED_CLIENT_PRODUCTS[undecided.family]} ${undecided.version}`,
        fix: () =>
          `Set dbClient: false on the PHP service or check compatibility before choosing one of ${versionsFor(
            undecided.family,
          )
            .map((version) => `${undecided.family}:${version}`)
            .join(", ")}.`,
      };
    case "unknown-mysql":
      return {
        failure: `because Lando can't tell which MySQL version ${undecided.serviceName}'s image runs`,
        fix: (target) =>
          `Set ${target} to the version ${undecided.serviceName} runs (${clientChoices("mysql", versionsFor("mysql"))}), or false to install no client.`,
      };
    case "mixed-mysql": {
      const running = undecided.databases.map(
        ({ serviceName, version }) => `${serviceName} runs MySQL ${version}`,
      );
      const versions = uniqueVersions(undecided.databases.map(({ version }) => version));
      return {
        failure: `because ${list("conjunction", running)}`,
        fix: (target) =>
          `Set ${target} to ${clientChoices("mysql", versions)}, or false to install no client.`,
      };
    }
    default:
      return undecided satisfies never;
  }
};

const applyPhpDbClient = Effect.fn("PhpDbClient.apply")(function* (ctx: AppFeatureContext) {
  const selections = new Map<string, { selection: PhpDbClientSelection; family: PhpBaseFamily }>();
  for (const service of ctx.selected) {
    if (!service.featureIds.includes(PHP_FEATURE_ID)) continue;
    const policy = yield* readPhpRuntimePolicy(service, ctx.featureId);
    if (policy.artifactSource === "stock")
      selections.set(service.serviceName, {
        selection: yield* selectionFor(ctx.featureId, service),
        family: policy.baseFamily.kind === "known" ? policy.baseFamily.family : "debian-bookworm",
      });
  }
  const automatic = [...selections]
    .filter(([, choice]) => choice.selection.mode === "auto")
    .map(([name]) => name);
  const detected = automatic.length > 0 ? detectPhpDbClients(ctx.selected) : [];
  if ("kind" in detected) {
    const { failure, fix } = describeUndecidedClient(detected);
    const message = `Automatic client selection on ${automatic.join(", ")} failed ${failure}.`;
    const issues = automatic.map((name) => ({
      path: ["services", name, "dbClient"],
      message,
      suggestion: fix(`services.${name}.dbClient`),
    }));
    return yield* new ServiceFeatureError({
      feature: ctx.featureId,
      ...(automatic.length === 1 ? { service: automatic[0] } : {}),
      message,
      remediation: fix(
        automatic.length === 1
          ? `services.${automatic[0]}.dbClient`
          : `dbClient on ${list("conjunction", automatic)}`,
      ),
      issues,
    });
  }
  ctx.forEachMutable((mutator) => {
    const choice = selections.get(mutator.service.serviceName);
    if (choice === undefined) return;
    for (const step of phpDbClientBuildSteps(installsFor(choice.selection, detected), choice.family)) {
      mutator.addBuildStep(step);
    }
  });
});

export const phpDbClientFeature: AppFeatureDefinition = {
  id: PHP_DB_CLIENT_FEATURE_ID,
  priority: 100,
  activatedBy: { services: { hasFeature: PHP_FEATURE_ID } },
  selectors: {
    hasFeature: [PHP_FEATURE_ID],
    types: [...PHP_DB_CLIENT_FAMILIES],
  },
  mutates: { hasFeature: [PHP_FEATURE_ID] },
  apply: applyPhpDbClient,
};
