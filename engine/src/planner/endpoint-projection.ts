import type { LandofileProvenance } from "@lando/landofile/provenance";
import type { NormalizedRoute } from "@lando/landofile/route-normalize";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  ConfigLintRule,
  type LandofileShape,
  type PluginManifest,
  type ProviderId,
  ServiceName,
  type ValidationIssue,
} from "@lando/sdk/schema";
import type { PluginRegistry, ServiceTypeHostFacts } from "@lando/sdk/services";
import { type Context, Effect, Result } from "effect";
import { endpointValidationError, normalizeEndpointFacts } from "../services/endpoint-normalizer.ts";
import {
  declarePreparedServiceEndpoints,
  prepareServiceComposition,
} from "../services/feature-preparation.ts";
import { declareAppEndpoints } from "./app-endpoint-projection.ts";
import { type ServiceEndpointProjection, unavailable } from "./endpoint-availability.ts";
import { bindRoute, endpointsForRoutes } from "./endpoint-routes.ts";
import { type PlannerIssue, attributePlannerIssue } from "./resolved-validation.ts";
import { plannerSeededFeatureIds } from "./seed-validation.ts";
import { declaredServiceFeatures, loadServiceFeatures } from "./service-feature-input.ts";
import type { ResolvedServiceSeed } from "./service-seeds.ts";
import { servicePlanError } from "./service-types.ts";

export const projectEndpoints = Effect.fnUntraced(function* (input: {
  readonly services: readonly ResolvedServiceSeed[];
  readonly primaryService: ServiceName | undefined;
  readonly unavailable: ReadonlyMap<string, readonly PlannerIssue[]>;
  readonly landofile: LandofileShape;
  readonly provenance?: LandofileProvenance | undefined;
  readonly manifests: readonly PluginManifest[];
  readonly pluginRegistry: Context.Service.Shape<typeof PluginRegistry>;
  readonly appName: string;
  readonly dataName?: string;
  readonly appSlug: string;
  readonly appRoot: string;
  readonly provider: ProviderId;
  readonly host: ServiceTypeHostFacts | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly gpgForward: boolean;
  readonly routes: ReadonlyMap<string, readonly NormalizedRoute[] | undefined>;
}) {
  const rows = new Map<string, ServiceEndpointProjection>();
  const issues: PlannerIssue[] = [];
  const record = (error: LandofileValidationError) => {
    const reasons = error.issues.map((issue) =>
      attributePlannerIssue(input.provenance, { ...issue, rule: ConfigLintRule.LandofileService }),
    );
    issues.push(...reasons);
    return reasons;
  };
  for (const [name, reasons] of input.unavailable) {
    const failure = unavailable(reasons);
    rows.set(name, { preparation: failure, contributions: { ...failure, value: [] }, endpoints: failure });
  }
  for (const seed of input.services) {
    const { resolution, name, serviceType } = seed;
    const loaded = yield* loadServiceFeatures(input.pluginRegistry, {
      ...declaredServiceFeatures(resolution, input.gpgForward),
      serviceTypeId: serviceType.id,
    }).pipe(
      mapFailures((error) => servicePlanError({ appRoot: input.appRoot, serviceName: name, cause: error })),
      Effect.result,
    );
    if (Result.isFailure(loaded)) {
      const failure = unavailable(record(loaded.failure));
      rows.set(name, { preparation: failure, contributions: { ...failure, value: [] }, endpoints: failure });
      continue;
    }
    const prepared = prepareServiceComposition({
      features: loaded.success,
      base: {
        name: ServiceName.make(name),
        type: resolution.normalizedConfig.type ?? serviceType.id,
        serviceTypeId: serviceType.id,
        provider: input.provider,
        primary: name === input.primaryService,
        defaultFeatures: [],
        ...(resolution.connection === undefined ? {} : { connection: resolution.connection }),
        ...(resolution.nonSqlCreds === undefined ? {} : { nonSqlCreds: resolution.nonSqlCreds }),
        ...(resolution.normalizedConfig.environment === undefined
          ? {}
          : { environment: resolution.normalizedConfig.environment }),
      },
      baseKind: resolution.base,
      appName: input.appName,
      dataName: input.dataName,
      appSlug: input.appSlug,
      appRoot: input.appRoot,
      host: input.host,
      normalizedConfig: resolution.normalizedConfig,
      resolutionMetadata: resolution.metadata,
    });
    const declared = yield* declarePreparedServiceEndpoints(prepared);
    if (declared.errors.length > 0) {
      const failure = unavailable(
        declared.errors.flatMap((error) =>
          record(servicePlanError({ appRoot: input.appRoot, serviceName: name, cause: error })),
        ),
      );
      rows.set(name, {
        preparation: { _tag: "Available", value: declared.prepared },
        contributions: { ...failure, value: declared.contributions },
        endpoints: failure,
      });
    } else {
      const substituted = plannerSeededFeatureIds(resolution.base);
      const claims = new Set(
        declared.prepared.features
          .filter((feature) => !substituted.has(feature.id))
          .flatMap((feature) => feature.validation?.handledServiceFields ?? []),
      );
      const family = resolution.connection?.family;
      for (const field of [
        "webroot",
        "consolePort",
        "uploadDirs",
        "bucket",
        "creds",
        "ini",
        "cnf",
        "conf",
        "extensions",
        "xhprof",
        "allowOverride",
        "framework",
      ] as const) {
        if (seed.authoredService[field] === undefined || claims.has(field)) continue;
        if (field === "uploadDirs" && seed.authoredService.uploadDirs?.length === 0) continue;
        if (
          (field === "ini" || field === "cnf" || field === "conf") &&
          Object.keys(seed.authoredService[field] ?? {}).length === 0
        )
          continue;
        if (field === "extensions" && seed.authoredService.extensions?.length === 0) continue;
        if (field === "xhprof" && seed.authoredService.xhprof === false) continue;
        const { message, remediation } = {
          webroot: {
            message: `Service ${name} sets webroot, but nothing in this service uses it.`,
            remediation:
              "Remove webroot from this service, or set it on the service that serves your app's files.",
          },
          consolePort: {
            message: `Service ${name} sets consolePort, but nothing in this service uses it.`,
            remediation:
              "Remove consolePort. Only services with a separate console listener, such as MinIO, use it.",
          },
          uploadDirs: {
            message: `Service ${name} lists uploadDirs, but Lando can't keep PHP out of them on this service.`,
            remediation:
              "Set uploadDirs on the service that serves PHP: an nginx service with a PHP-FPM backend, or a php service using via: apache, with Lando's generated server configuration. Otherwise remove it or set uploadDirs: [], and block PHP in those directories in your own server configuration.",
          },
          bucket: {
            message: `Service ${name} sets bucket, but nothing in this service uses it.`,
            remediation: "Remove bucket. Only object-storage services such as MinIO create a bucket from it.",
          },
          creds: {
            message: `Service ${name} sets creds, but nothing in this service uses them.`,
            remediation:
              "Remove creds. Database services, Redis, and phpMyAdmin read them; other services take credentials through their own environment variables.",
          },
          ini: {
            message: `Service ${name} sets ini, but its type does not render INI settings.`,
            remediation: "Remove ini, or mount your own file with mounts:.",
          },
          cnf:
            family === "postgres"
              ? {
                  message: `Service ${name} sets cnf, but cnf holds MySQL and MariaDB server options and this service runs PostgreSQL.`,
                  remediation: "Set PostgreSQL settings under conf instead.",
                }
              : {
                  message: `Service ${name} sets cnf, but its type does not render MySQL or MariaDB server options.`,
                  remediation:
                    "Set cnf on a mysql or mariadb service. Otherwise remove it, or mount your own file with mounts:.",
                },
          conf:
            family === "mysql" || family === "mariadb"
              ? {
                  message: `Service ${name} sets conf, but conf holds PostgreSQL settings and this service runs ${family === "mysql" ? "MySQL" : "MariaDB"}.`,
                  remediation: "Set server options under cnf instead.",
                }
              : {
                  message: `Service ${name} sets conf, but its type does not take PostgreSQL settings.`,
                  remediation:
                    "Set conf on a postgres service. Otherwise remove it, or mount your own file with mounts:.",
                },
          extensions: {
            message: `Service ${name} lists extensions, but its type does not install PHP extensions.`,
            remediation:
              "List extensions on a php service. Otherwise remove them, and install what this service needs with build: steps.",
          },
          xhprof: {
            message: `Service ${name} sets xhprof, but its type does not profile PHP.`,
            remediation: "Set xhprof: on the php service you want to profile, or remove it.",
          },
          allowOverride: {
            message: `Service ${name} sets allowOverride, but Lando cannot configure Apache overrides on this service.`,
            remediation:
              "Use allowOverride only on apache or php (via: apache) services using Lando's generated Apache configuration. Otherwise remove allowOverride and configure AllowOverride in your own server configuration.",
          },
          framework: {
            message: `Service ${name} sets framework, but its type has no framework presets.`,
            remediation:
              "Remove framework from this service. Only types with built-in presets (php, python, and ruby) use it.",
          },
        }[field];
        record(
          new LandofileValidationError({
            file: input.appRoot,
            message,
            remediation,
            issues: [{ path: ["services", name, field], message, suggestion: remediation }],
          }),
        );
      }
      for (const slot of ["server", "dir", "php"] as const) {
        if (seed.authoredService.configFiles?.[slot] === undefined || claims.has(`configFiles.${slot}`))
          continue;
        const users = {
          server: "MySQL, MariaDB, PostgreSQL, and MongoDB services read",
          dir: "Solr services read",
          php: "PHP services read",
        }[slot];
        const message = `Service ${name} sets configFiles.${slot}, but its type does not use it.`;
        const remediation = `Remove configFiles.${slot}, or mount your own file with mounts:. Only ${users} it.`;
        record(
          new LandofileValidationError({
            file: input.appRoot,
            message,
            remediation,
            issues: [{ path: ["services", name, "configFiles", slot], message, suggestion: remediation }],
          }),
        );
      }
      rows.set(name, {
        preparation: { _tag: "Available", value: declared.prepared },
        contributions: { _tag: "Available", value: declared.contributions },
        endpoints: { _tag: "Available", value: [] },
      });
    }
  }
  const app = yield* declareAppEndpoints({ ...input, rows });
  issues.push(...app.issues);
  const conflicts = new Map<NormalizedRoute, ValidationIssue>();
  for (const [name, row] of rows) {
    const config = input.landofile.services?.[ServiceName.make(name)];
    if (config === undefined) continue;
    const normalizedConfig =
      row.preparation._tag === "Available" ? row.preparation.value.facts.normalizedConfig : config;
    const routes = input.routes.get(name);
    const normalized = normalizeEndpointFacts(
      row.contributions.value,
      normalizedConfig,
      routes === undefined
        ? undefined
        : { service: name, routes, allowImplication: row.contributions._tag === "Available" },
    );
    const incomplete =
      normalizedConfig.endpoints === undefined && row.contributions._tag === "Unavailable"
        ? unavailable(row.contributions.reasons)
        : undefined;
    const error =
      incomplete === undefined
        ? endpointValidationError(normalized.endpoints, { appRoot: input.appRoot, serviceName: name })
        : undefined;
    if (error === undefined) {
      for (const [route, issue] of normalized.conflicts ?? []) conflicts.set(route, issue);
    }
    rows.set(name, {
      ...row,
      endpoints:
        incomplete ??
        (error === undefined
          ? { _tag: "Available", value: normalized.endpoints }
          : unavailable(record(error))),
    });
  }
  // Bind exactly as planning will: only a service holding a generated certificate
  // can prefer its HTTPS listener, because only then can the router verify it.
  const generatedCertificates = new Set(
    input.services
      .filter((seed) => seed.resolution.normalizedConfig.tls?.cert === true)
      .map((seed) => seed.name),
  );
  const reported = new Set<ValidationIssue>();
  for (const [name, routes] of input.routes) {
    const row = rows.get(name);
    if (row === undefined) continue;
    const endpoints = row.endpoints._tag === "Available" ? row.endpoints.value : [];
    const facetsFor = endpointsForRoutes(endpoints);
    for (const route of routes ?? []) {
      const conflict = conflicts.get(route);
      const numericFacets = facetsFor(route);
      if (
        conflict === undefined &&
        (row.endpoints._tag === "Unavailable" ||
          (row.contributions._tag === "Unavailable" && numericFacets?.length === 0))
      )
        continue;
      const binding = bindRoute(name, endpoints, route, generatedCertificates.has(name), {
        conflict,
        numericFacets,
      });
      if (Result.isFailure(binding) && !reported.has(binding.failure)) {
        reported.add(binding.failure);
        issues.push(
          attributePlannerIssue(input.provenance, {
            ...binding.failure,
            rule: ConfigLintRule.LandofileRoute,
          }),
        );
      }
    }
  }
  return { services: rows, preparedApp: app.prepared, issues };
});
