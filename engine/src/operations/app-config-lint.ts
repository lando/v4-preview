import { dirname } from "node:path";
import {
  type LintLandofileOptions,
  attributeEffectiveLintIssue,
  attributeLintIssue,
  mergeLintFindings,
  overlapsUnavailable,
  unavailableEntrySkips,
} from "@lando/landofile/lint";
import { normalizeHostPlatform } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import type {
  AppDataIdentityError,
  LandofileFormConflictError,
  LandofileNotFoundError,
  LandofileValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import {
  CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT,
  type ConfigLintResult,
  type ConfigLintSkip,
  type ConfigLintViolation,
  LandofileLayer,
  type ProviderId,
  type ValidationIssue,
} from "@lando/sdk/schema";
import { ConfigService, FileSystem, PathsService, PluginRegistry } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { effectiveCommandAliasPolicy } from "../commands/global-alias-policy.ts";
import { routerEnabledFrom } from "../config/router-config.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { planResolvedApp } from "../planner/assemble.ts";
import { declaredCapabilitiesFrom } from "../planner/capability-source.ts";
import { providerAlternatives } from "../planner/compose-capabilities.ts";
import { readAppDataIdentity } from "../planner/data-identity.ts";
import { invalidServiceDnsNameReason } from "../planner/dns-name-validation.ts";
import { eventContainerAvailabilityIssues } from "../planner/event-availability-issues.ts";
import { invocationSitesOf, resolveLandofileForLint } from "../planner/event-set.ts";
import { attributePlanningFailure } from "../planner/failure-attribution.ts";
import { hostShellIssues } from "../planner/host-shell-issues.ts";
import { lintCapabilityIssues } from "../planner/lint-capabilities.ts";
import { planningLintFindings } from "../planner/lint-planning.ts";
import { expressionPlannerIssue } from "../planner/resolved-validation.ts";
import { routerTlsTerminationIssues } from "../planner/router-tls-lint.ts";
import { contributionId, unsupportedServiceType } from "../planner/service-types.ts";
import { serviceUrlLintFacts, serviceUrlLintIssues } from "../planner/service-url-lint.ts";
import { toolingDeclarationIssues } from "../planner/tooling-declaration-issues.ts";
import { toolingDynamicIssues } from "../planner/tooling-dynamic-issues.ts";
import { toolingAndEventIssues } from "../planner/tooling-event-issues.ts";
import { toolingNameShadowIssues } from "../planner/tooling-name-shadows.ts";
import { FileSyncPolicy, fileSyncMetadata, makeFileSyncPolicy } from "../plugins/file-sync-policy.ts";
import { lintProjectHostAccess } from "../project-approval/exposure.ts";
import { lintLandofileSnapshot } from "../services/landofile-live.ts";
import { lintBunShellScripts } from "./app-config-lint-scripts.ts";
import { lintEnvFiles, snapshotLintFileSystem } from "./config-lint-env-files.ts";
import {
  planMayHaveFrameworkEnvShadow,
  readFrameworkEnvConfig,
  selectFrameworkEnvLintViolations,
} from "./framework-env-shadow.ts";
import { phpEolWarnings } from "./php-eol.ts";
import { planHasPhpService, readPhpunitEnv, selectPhpunitEnvLintViolations } from "./phpunit-env-shadow.ts";
import { projectUserLintFindings } from "./project-user-lint.ts";
import {
  planHasRailsService,
  readRailsDatabaseConfig,
  selectRailsDatabaseLintViolations,
} from "./rails-database-env.ts";
import { systemDatabaseLintFindings } from "./system-database-lint.ts";

export type AppConfigLintOptions = LintLandofileOptions;

const sourceFile = (source: ValidationIssue["source"]): string | undefined =>
  source !== undefined && "file" in source ? source.file : undefined;

const resolveSkipSource = (source: ValidationIssue["source"]): ConfigLintSkip["source"] =>
  source !== undefined && "file" in source && Schema.is(LandofileLayer)(source.layer)
    ? { file: source.file, layer: source.layer, path: source.path }
    : undefined;

const planningSkip = (
  reason: "diagnostic-document" | "earlier-errors" | "capabilities-undeclared",
): ConfigLintSkip => ({
  stage: "planning",
  reason,
  message: {
    "diagnostic-document": "Final planning did not run on a diagnostic Landofile.",
    "earlier-errors": "Final planning did not run because earlier checks reported errors.",
    "capabilities-undeclared":
      "Final planning did not run because the provider has no offline capability declaration.",
  }[reason],
});

/**
 * Config lint shared by `app:config:lint` and doctor: the load snapshot's
 * findings, resolved checks, and final planning using declared capabilities.
 * Validation planning never accesses the plan cache or issues certificates.
 */
export const appConfigLint = Effect.fn("AppOperation.configLint")(function* (
  options: AppConfigLintOptions = {},
): Effect.fn.Return<
  ConfigLintResult,
  | LandofileNotFoundError
  | LandofileFormConflictError
  | LandofileValidationError
  | NotImplementedError
  | AppDataIdentityError,
  PluginRegistry
> {
  const snapshot = yield* lintLandofileSnapshot(options);
  const diagnostic = snapshot.diagnostic;
  const landofile = snapshot.resolved ?? diagnostic?.landofile;
  const scriptFindings = yield* lintBunShellScripts(snapshot.landofilePath, landofile);
  const approvalFindings =
    snapshot.resolved === undefined
      ? []
      : yield* lintProjectHostAccess(snapshot.resolved, snapshot.landofilePath);
  const survivingTypeFindings: ConfigLintViolation[] = [];
  if (snapshot.survivingServiceTypes?.length) {
    const registry = yield* PluginRegistry;
    const manifests = yield* registry.list.pipe(Effect.result);
    if (Result.isSuccess(manifests)) {
      const ids = manifests.success.flatMap((manifest) =>
        (manifest.contributes?.serviceTypes ?? []).map(contributionId),
      );
      for (const { name, type, document } of snapshot.survivingServiceTypes) {
        if (ids.includes(type)) continue;
        for (const issue of unsupportedServiceType(dirname(snapshot.landofilePath), name, type, ids).issues)
          survivingTypeFindings.push(
            attributeLintIssue(
              {
                ...issue,
                rule: "landofile.service",
                source: { file: document.file, layer: document.layer, path: issue.path },
              },
              "effective",
              [document],
            ),
          );
      }
    }
  }
  const violations = mergeLintFindings([
    ...snapshot.result.violations,
    ...scriptFindings,
    ...approvalFindings,
    ...survivingTypeFindings,
  ]);
  const result = {
    ...snapshot.result,
    violations,
    valid: !violations.some((issue) => issue.severity === "error"),
  };
  if (landofile === undefined) {
    return result.skipped?.some((skip) => skip.reason === "load-failure")
      ? result
      : { ...result, skipped: [...(result.skipped ?? []), planningSkip("earlier-errors")] };
  }
  const unavailable = diagnostic?.unavailable ?? [];
  const pluginRegistry = yield* PluginRegistry;
  const configService = Option.getOrUndefined(yield* Effect.serviceOption(ConfigService));
  const fileSystem = yield* snapshotLintFileSystem(
    Option.getOrUndefined(yield* Effect.serviceOption(FileSystem)),
  );
  const pathsService = Option.getOrUndefined(yield* Effect.serviceOption(PathsService));
  const identity = yield* resolveAppIdentity(dirname(snapshot.landofilePath));
  const record = yield* readAppDataIdentity(identity);
  const dataName = record?.name ?? landofile.document.name ?? "app";
  const declared = declaredCapabilitiesFrom(
    pluginRegistry,
    pathsService?.platform ?? normalizeHostPlatform(),
  );
  const resolved = yield* resolveLandofileForLint({
    dataName,
    landofile,
    pluginRegistry,
    configService,
    fileSystem,
    pathsService,
    placement: (provider: ProviderId) => {
      const capabilities = declared(provider);
      return Effect.succeed(capabilities === undefined ? undefined : { provider, capabilities });
    },
    file: snapshot.landofilePath,
    appRoot: dirname(snapshot.landofilePath),
    unavailableSites: unavailable,
  }).pipe(
    mapFailures((error) => attributePlanningFailure(error, { landofile, file: snapshot.landofilePath })),
    Effect.catchTag("ConfigExpressionError", (error) =>
      Effect.succeed({ _tag: "ExpressionAborted" as const, error, issues: [], dependentSkips: [] }),
    ),
  );
  const envFindings = yield* lintEnvFiles(
    resolved._tag === "ExpressionAborted" ? landofile : resolved.resolution.compiled,
    snapshot.landofilePath,
    fileSystem,
    landofile.document,
    unavailable,
  );
  const unavailableSkips = unavailableEntrySkips(
    [
      ...unavailable,
      ...resolved.dependentSkips.map(({ path, cause }) => ({
        path,
        source: resolveSkipSource(cause.source),
      })),
    ],
    CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT - (resolved._tag === "ExpressionAborted" ? 1 : 0),
  );
  const priorSkips = unavailableSkips.length === 0 ? (result.skipped ?? []) : unavailableSkips;
  if (resolved._tag === "ExpressionAborted") {
    const error = attributePlanningFailure(resolved.error, { landofile, file: snapshot.landofilePath });
    const { path, filePath } = error;
    const source = resolveSkipSource(error.source);
    const pathUnavailable = overlapsUnavailable(path, unavailable);
    return {
      ...result,
      file: pathUnavailable ? result.file : filePath,
      valid: false,
      skipped: [
        ...priorSkips,
        {
          stage: "resolve",
          reason: "earlier-errors",
          path,
          ...(source === undefined ? {} : { source }),
          message: "Remaining resolve checks did not run because a configuration expression failed.",
        },
        planningSkip(diagnostic === undefined ? "earlier-errors" : "diagnostic-document"),
      ],
      violations: mergeLintFindings([
        ...result.violations,
        ...envFindings,
        ...resolved.issues
          .filter((issue) => !overlapsUnavailable(issue.path, unavailable))
          .map((issue) => attributeEffectiveLintIssue(landofile, issue)),
        ...(pathUnavailable
          ? []
          : [
              {
                ...expressionPlannerIssue(error),
                severity: "error",
                scopes: ["effective"],
              } satisfies ConfigLintViolation,
            ]),
      ]),
    };
  }
  const resolution = resolved.resolution;
  // If invocation sites fail to compile, treat every pending site as unresolved so its command is not scanned.
  const invocationSites = yield* invocationSitesOf(resolution).pipe(
    Effect.orElseSucceed(() => resolution.pendingSites),
  );
  const aliasPolicy = yield* effectiveCommandAliasPolicy(resolution.landofile.commandAliases);
  const issues = [
    ...(resolved._tag === "Invalid" ? resolved.issues : []),
    ...toolingAndEventIssues(resolution),
    ...eventContainerAvailabilityIssues(resolution),
    ...toolingNameShadowIssues(resolution, aliasPolicy),
    ...toolingDeclarationIssues(resolution),
    ...toolingDynamicIssues(resolution, invocationSites),
    ...hostShellIssues(resolution, invocationSites),
    ...serviceUrlLintIssues({
      sites: invocationSites,
      services: serviceUrlLintFacts(resolution),
      routes: resolution.routes,
      routerEnabled: routerEnabledFrom(resolution.globalConfig?.router, resolution.landofile.router),
    }),
    ...(yield* lintCapabilityIssues(
      resolution,
      providerAlternatives(
        pluginRegistry,
        resolution.manifests,
        pathsService?.platform ?? normalizeHostPlatform(),
      ),
    )),
    ...routerTlsTerminationIssues({
      services: resolution.services,
      routes: resolution.routes,
      routerEnabled: routerEnabledFrom(resolution.globalConfig?.router, resolution.landofile.router),
    }),
  ];
  const evaluated = issues
    .filter(
      (issue) =>
        ((issue.rule === "landofile.dns-name" && issue.reason === invalidServiceDnsNameReason) ||
          !overlapsUnavailable(issue.path, unavailable)) &&
        !envFindings.some(
          (finding) =>
            finding.severity === "error" && JSON.stringify(finding.path) === JSON.stringify(issue.path),
        ),
    )
    .map((issue) => attributeEffectiveLintIssue(landofile, issue));
  const earlier = [...result.violations, ...envFindings, ...evaluated];
  const planningFindings: ConfigLintViolation[] = [];
  let skip: ConfigLintSkip | undefined;
  const { placement } = resolution;
  if (
    diagnostic === undefined &&
    !earlier.some((issue) => issue.severity === "error") &&
    placement !== undefined
  ) {
    const policy = makeFileSyncPolicy({
      candidates: fileSyncMetadata(resolution.manifests),
      platform: pathsService?.platform ?? normalizeHostPlatform(),
    });
    const planning = planResolvedApp({
      dataName,
      kind: "user",
      identity: { ...identity, dataName },
      landofile,
      appRoot: resolution.appRoot,
      resolution: { ...resolution, placement },
      mode: "validate",
    }).pipe(Effect.provideService(FileSyncPolicy, policy));
    const planned = yield* (
      fileSystem === undefined ? planning : planning.pipe(Effect.provideService(FileSystem, fileSystem))
    ).pipe(Effect.result);
    if (Result.isFailure(planned))
      planningFindings.push(...planningLintFindings(resolution, planned.failure));
    else {
      planningFindings.push(
        ...projectUserLintFindings(planned.success),
        ...systemDatabaseLintFindings(planned.success),
      );
      for (const warning of yield* phpEolWarnings(planned.success)) {
        planningFindings.push({
          rule: "service.php-eol",
          severity: "warning",
          path: ["services", warning.context.service, "type"],
          message: warning.message,
          suggestion: warning.remediation,
          scopes: ["effective"],
        });
      }
      if (fileSystem !== undefined && planHasPhpService(planned.success)) {
        const phpunit = yield* readPhpunitEnv(fileSystem, resolution.appRoot);
        if (phpunit !== undefined)
          planningFindings.push(...selectPhpunitEnvLintViolations(planned.success, phpunit));
      }
      if (fileSystem !== undefined && planHasRailsService(planned.success)) {
        const railsDatabase = yield* readRailsDatabaseConfig(fileSystem, resolution.appRoot);
        if (railsDatabase !== undefined)
          planningFindings.push(...selectRailsDatabaseLintViolations(planned.success, railsDatabase));
      }
      if (planMayHaveFrameworkEnvShadow(planned.success)) {
        const frameworkEnv = yield* readFrameworkEnvConfig(fileSystem, resolution.appRoot, planned.success);
        planningFindings.push(...selectFrameworkEnvLintViolations(planned.success, frameworkEnv));
      }
    }
  } else {
    skip = planningSkip(
      diagnostic !== undefined
        ? "diagnostic-document"
        : earlier.some((issue) => issue.severity === "error")
          ? "earlier-errors"
          : "capabilities-undeclared",
    );
  }
  const finalViolations = mergeLintFindings([...earlier, ...planningFindings]);
  return {
    ...result,
    file:
      sourceFile(finalViolations.find((issue) => issue.source?.layer !== "script")?.source) ?? result.file,
    valid: !finalViolations.some((issue) => issue.severity === "error"),
    violations: finalViolations,
    ...(skip === undefined ? {} : { skipped: [...priorSkips, skip] }),
  };
});
