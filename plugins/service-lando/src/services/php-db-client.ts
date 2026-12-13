import type { AppFeatureContext, AppFeatureDefinition, AppFeatureServiceView } from "@lando/sdk/services";
import { Effect } from "effect";

import { DATABASE_CLIENT_VERSION_KEY, officialImageSeries } from "./_data-version.ts";
import { ServiceConfigIssue } from "./_feature-helpers.ts";
import { MARIADB_VERSIONS } from "./mariadb.ts";
import { mongodbServiceType } from "./mongodb.ts";
import { MYSQL_VERSIONS } from "./mysql.ts";
import { phpDbClientBuildStepsForSources } from "./php-db-client-sources.ts";
import { POSTGRES_VERSIONS } from "./postgres.ts";

export { PHP_MONGOSH_RELEASE } from "./php-db-client-sources.ts";

import { readPhpRuntimePolicy } from "./php-runtime-policy.ts";

const PHP_FEATURE_ID = "service-lando.php";

export const PHP_DB_CLIENT_FEATURE_ID = "service-lando.php.db-client" as const;
export const PHP_DB_CLIENT_FAMILIES = ["mariadb", "mongodb", "mysql", "postgres"] as const;
export type PhpDbClientFamily = (typeof PHP_DB_CLIENT_FAMILIES)[number];

const uniqueVersions = (versions: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(versions)];

export const PHP_DB_CLIENT_VERSIONS = {
  mysql: [...MYSQL_VERSIONS],
  mariadb: uniqueVersions(["10.6", ...MARIADB_VERSIONS]),
  postgres: uniqueVersions(["14", ...POSTGRES_VERSIONS]),
  mongodb: uniqueVersions(["6", ...(mongodbServiceType.versions ?? ["7"]), "8"]),
} as const;

export const PHP_DB_CLIENT_DEFAULTS = {
  mysql: "8.0",
  mariadb: "11.4",
  postgres: "16",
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

type ClientDetection =
  | { readonly kind: "known"; readonly install: ClientInstall }
  | { readonly kind: "unknown-mysql"; readonly serviceName: string };

const resolvedVersionFor = (family: PhpDbClientFamily, view: AppFeatureServiceView): string | undefined => {
  const recorded = view.resolutionMetadata?.[DATABASE_CLIENT_VERSION_KEY];
  if (typeof recorded === "string") {
    return versionsFor(family).includes(recorded) ? recorded : undefined;
  }
  const image = view.normalizedConfig.image;
  const build = view.normalizedConfig.build;
  if (image === undefined || (build !== undefined && "context" in build)) return undefined;
  const repository = family === "mongodb" ? "mongo" : family;
  const depth = family === "mariadb" || family === "mysql" ? 2 : 1;
  const candidate = officialImageSeries(image, repository, depth);
  return candidate !== undefined && versionsFor(family).includes(candidate) ? candidate : undefined;
};

const familyFromService = (view: AppFeatureServiceView): ClientDetection | undefined => {
  const serviceType = view.serviceType;
  const separator = serviceType.indexOf(":");
  const family = separator <= 0 ? serviceType : serviceType.slice(0, separator);
  if (!isFamily(family)) return undefined;
  if (family === "mysql" && separator <= 0 && view.normalizedConfig.image !== undefined) {
    return { kind: "unknown-mysql", serviceName: view.serviceName };
  }
  const requested =
    separator <= 0
      ? (resolvedVersionFor(family, view) ?? PHP_DB_CLIENT_DEFAULTS[family])
      : serviceType.slice(separator + 1);
  return versionsFor(family).includes(requested)
    ? { kind: "known", install: { family, version: requested } }
    : undefined;
};

export const detectPhpDbClients = (
  views: ReadonlyArray<AppFeatureServiceView>,
): ReadonlyArray<ClientInstall> => {
  const highest = new Map<PhpDbClientFamily, string>();
  for (const view of views) {
    const detection = familyFromService(view);
    if (detection?.kind === "unknown-mysql") {
      throw new ServiceConfigIssue(
        ["dbClient"],
        `Service ${detection.serviceName} has unknown MySQL client compatibility.`,
        "Set an explicit dbClient supported by that custom image, or set dbClient: false.",
      );
    }
    const detected = detection?.install;
    if (detected === undefined) continue;
    const current = highest.get(detected.family);
    if (detected.family === "mysql" && current !== undefined && current !== detected.version) {
      throw new ServiceConfigIssue(
        ["dbClient"],
        `Cannot select dbClient: auto for mixed MySQL series ${current} and ${detected.version}.`,
        "Set an explicit dbClient or set dbClient: false.",
      );
    }
    if (current === undefined || compareVersions(detected.version, current) > 0) {
      highest.set(detected.family, detected.version);
    }
  }
  return PHP_DB_CLIENT_FAMILIES.flatMap((family) => {
    const version = highest.get(family);
    return version === undefined ? [] : [{ family, version }];
  });
};

export const phpDbClientBuildSteps = (installs: ReadonlyArray<ClientInstall>) =>
  phpDbClientBuildStepsForSources(installs);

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

const applyPhpDbClient = Effect.fn("PhpDbClient.apply")(function* (ctx: AppFeatureContext) {
  const selections = new Map<string, PhpDbClientSelection>();
  for (const service of ctx.selected) {
    if (!service.featureIds.includes(PHP_FEATURE_ID)) continue;
    const policy = yield* readPhpRuntimePolicy(service, ctx.featureId);
    if (policy.artifactSource === "stock")
      selections.set(service.serviceName, resolvePhpDbClient(service.normalizedConfig.dbClient));
  }
  const detected = [...selections.values()].some((selection) => selection.mode === "auto")
    ? detectPhpDbClients(ctx.selected)
    : [];
  ctx.forEachSelected((mutator) => {
    const selection = selections.get(mutator.service.serviceName);
    if (selection === undefined) return;
    for (const step of phpDbClientBuildSteps(installsFor(selection, detected))) {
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
    types: [
      "mariadb",
      "mongodb",
      "mysql",
      ...MYSQL_VERSIONS.map((version) => `mysql:${version}`),
      "postgres",
    ],
  },
  apply: applyPhpDbClient,
};
