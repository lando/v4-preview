import { dirname } from "node:path";
import { reservedLandofileNameError } from "@lando/landofile/app-resolution";
import { inspectBunShellScripts } from "@lando/landofile/bun-sh-discovery";
import {
  type LandofileReplacement,
  type LintLandofileOptions,
  type UnavailableSkipFact,
  attributeEffectiveLintIssue,
  attributeLintIssue,
  mergeLintFindings,
  overlapsUnavailable,
  primaryLintFile,
  refusedPathKey,
  renderSkips,
  unavailableEntryFacts,
  unavailableEntryPath,
} from "@lando/landofile/lint";
import { getLandofileValueSource } from "@lando/landofile/validation";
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
  AbsolutePath,
  type AppPlanBase,
  type ConfigLintResult,
  type ConfigLintSkip,
  type ConfigLintViolation,
  LandofileLayer,
  type ProviderId,
  type ValidationIssue,
  type ValidationIssuePath,
  appIdentityKey,
} from "@lando/sdk/schema";
import { ConfigService, FileSystem, PathsService, PluginRegistry, StateStore } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { effectiveCommandAliasPolicy } from "../commands/global-alias-policy.ts";
import { routerEnabledFrom } from "../config/router-config.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { planResolvedApp } from "../planner/assemble.ts";
import { declaredCapabilitiesFrom } from "../planner/capability-source.ts";
import { providerAlternatives } from "../planner/compose-capabilities.ts";
import { planningStateStore, readAppDataIdentity } from "../planner/data-identity.ts";
import { invalidServiceDnsNameReason } from "../planner/dns-name-validation.ts";
import { withEnvFilesReadOnce } from "../planner/env-file-reader.ts";
import { eventContainerAvailabilityIssues } from "../planner/event-availability-issues.ts";
import { readEventCommandInputs } from "../planner/event-command-inputs.ts";
import { eventHostChoiceIssues } from "../planner/event-host-choices.ts";
import { type ResolvedLandofile, invocationSitesOf, resolveLandofileForLint } from "../planner/event-set.ts";
import { pathNeverRuns } from "../planner/event-step-reach.ts";
import { attributePlanningFailure } from "../planner/failure-attribution.ts";
import { hostShellIssues } from "../planner/host-shell-issues.ts";
import { PlanningInputs } from "../planner/input-availability.ts";
import { lintCapabilityIssues } from "../planner/lint-capabilities.ts";
import { planningLintFindings } from "../planner/lint-planning.ts";
import { plannedHostCode } from "../planner/planned-host-code.ts";
import { expressionPlannerIssue } from "../planner/resolved-validation.ts";
import { routerTlsTerminationIssues } from "../planner/router-tls-lint.ts";
import { secretCommandIssues } from "../planner/secret-command-issues.ts";
import { serviceSettingsWarnings } from "../planner/service-settings-lint.ts";
import { contributionId, unsupportedServiceType } from "../planner/service-types.ts";
import { serviceUrlLintFacts, serviceUrlLintIssues } from "../planner/service-url-lint.ts";
import { targetIssues } from "../planner/target-issues.ts";
import { toolingDeclarationIssues } from "../planner/tooling-declaration-issues.ts";
import { toolingDynamicIssues } from "../planner/tooling-dynamic-issues.ts";
import { toolingAndEventIssues } from "../planner/tooling-event-issues.ts";
import { toolingNameShadowIssues } from "../planner/tooling-name-shadows.ts";
import { wildcardRouteTieIssues } from "../planner/wildcard-route-ties.ts";
import { FileSyncPolicy, fileSyncMetadata, makeFileSyncPolicy } from "../plugins/file-sync-policy.ts";
import { lintProjectHostAccess, lintProjectInputs } from "../project-approval/exposure.ts";
import { lintProjectHostCode } from "../project-approval/host-code-lint.ts";
import { lintLandofileSnapshot } from "../services/landofile-live.ts";
import { workspaceRestrictionsAt } from "../workspaces/root-record.ts";
import { lintBunShellScripts } from "./app-config-lint-scripts.ts";
import { makeCandidateReads } from "./candidate-file-system.ts";
import { lintBuildInputs } from "./config-lint-build-inputs.ts";
import { lintEnvFiles } from "./config-lint-env-files.ts";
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
import { recipeOptionFindings } from "./recipe-options.ts";
import { systemDatabaseLintFindings } from "./system-database-lint.ts";

/** Lint candidate bytes in memory as the app a recipe would initialize, not as an installed app. */
export interface AppConfigLintCandidate {
  /** Canonical Landofile bytes; its `appRoot` is a root from `mountCandidateFiles`. */
  readonly landofile: LandofileReplacement;
  /** Canonical directory the candidate would be initialized into. */
  readonly destination: string;
  /** Data name the initialized app would use. */
  readonly dataName: string;
}

export type AppConfigLintOptions = Omit<LintLandofileOptions, "candidate"> & {
  readonly candidate?: AppConfigLintCandidate;
};

const resolveSkipSource = (source: ValidationIssue["source"]): ConfigLintSkip["source"] =>
  source !== undefined && "file" in source && Schema.is(LandofileLayer)(source.layer)
    ? { file: source.file, layer: source.layer, path: source.path }
    : undefined;

/**
 * Why final planning did not run: the one place its reason is chosen. A candidate input that was
 * not read, and nothing else, is `unavailable` even beside a diagnostic document. Otherwise a load
 * whose own effective-stage skip says nothing after loading ran gets no planning skip, and the
 * rest follows the document, the findings, and unavailable entries, in that order.
 */
const planningSkipFor = (known: {
  /** A candidate input was refused or not read: an unread include, `load()`, or file. */
  readonly unread: boolean;
  /** The snapshot's trailing skip is an effective-stage load failure. */
  readonly loadStopped: boolean;
  readonly diagnostic: boolean;
  readonly errors: boolean;
  /** Some entry is unavailable, whatever made it so. */
  readonly unavailable: boolean;
  readonly otherwise: "earlier-errors" | "capabilities-undeclared";
}): ConfigLintSkip | undefined => {
  if (known.unread && !known.loadStopped && !known.errors) return planningSkip("unavailable");
  if (known.loadStopped) return undefined;
  if (known.diagnostic) return planningSkip("diagnostic-document");
  if (known.errors) return planningSkip("earlier-errors");
  return planningSkip(known.unavailable ? "unavailable" : known.otherwise);
};

const planningSkip = (
  reason: "diagnostic-document" | "earlier-errors" | "capabilities-undeclared" | "unavailable",
): ConfigLintSkip => ({
  stage: "planning",
  reason,
  message: {
    "diagnostic-document": "Final planning did not run on a diagnostic Landofile.",
    unavailable: "Final planning did not run because entries it needs are unavailable.",
    "earlier-errors": "Final planning did not run because earlier checks reported errors.",
    "capabilities-undeclared":
      "Final planning did not run because the provider has no offline capability declaration.",
  }[reason],
});

/**
 * Config lint shared by `app:config:lint` and doctor: the load snapshot's
 * findings, resolved checks, and final planning using declared capabilities.
 * Validation planning never accesses the plan cache or issues certificates.
 * A candidate is linted from mounted bytes as the app it would initialize: no installed app
 * record is read and every file below its root comes from the mount.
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
  const { candidate, ...lintOptions } = options;
  if (candidate === undefined) return yield* withEnvFilesReadOnce(lintConfig(lintOptions, undefined));
  const reads = makeCandidateReads();
  return yield* withEnvFilesReadOnce(
    lintConfig({ ...lintOptions, candidate: candidate.landofile }, candidate, reads),
  ).pipe(
    Effect.provideService(FileSystem, reads.fileSystem),
    Effect.provideService(PlanningInputs, reads.inputs),
  );
});

type CandidateReads = ReturnType<typeof makeCandidateReads>;

const refusedReadFacts = (
  reads: CandidateReads | undefined,
  sourceAt: (path: ValidationIssuePath) => ConfigLintSkip["source"],
): readonly UnavailableSkipFact[] =>
  (reads?.refusals() ?? []).map(({ path, stage, entry }) => {
    const source = entry === undefined ? undefined : sourceAt(entry);
    return {
      key: refusedPathKey(path),
      skip: {
        stage,
        reason: "unavailable",
        ...(entry === undefined ? {} : { path: unavailableEntryPath(entry) }),
        ...(source === undefined ? {} : { source }),
        message: `Checks that need ${path} did not run: candidate lint does not read files outside the candidate.`,
      },
    };
  });

const lintConfig = Effect.fnUntraced(function* (
  options: LintLandofileOptions,
  candidate: AppConfigLintCandidate | undefined,
  reads?: CandidateReads,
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
  const scripts = yield* inspectBunShellScripts({ appRoot: dirname(snapshot.landofilePath) });
  const scriptFindings = yield* lintBunShellScripts(scripts, landofile);
  const approvalFindings =
    snapshot.resolved === undefined
      ? []
      : yield* lintProjectHostAccess(snapshot.resolved, snapshot.landofilePath);
  const hostCodeFindings = (planned?: ReturnType<typeof plannedHostCode>) =>
    snapshot.resolved === undefined
      ? Effect.succeed([])
      : lintProjectHostCode(snapshot.resolved, snapshot.landofilePath, planned);
  const inputFindings = (settled?: ResolvedLandofile) =>
    snapshot.resolved === undefined
      ? Effect.succeed([])
      : lintProjectInputs(
          settled === undefined
            ? { landofile: snapshot.resolved }
            : {
                landofile: {
                  ...snapshot.resolved,
                  document: settled.landofile,
                  provenance: settled.provenance,
                },
                tasks: settled.toolingResolution.tasks,
                unfilled: settled.compiled.pendingSites.map(({ path }) => path),
              },
          snapshot.landofilePath,
        );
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
  const reservedName =
    candidate !== undefined || landofile === undefined ? undefined : reservedLandofileNameError(landofile);
  const violations = mergeLintFindings([
    ...snapshot.result.violations,
    ...(landofile === undefined || reservedName === undefined
      ? []
      : [
          attributeEffectiveLintIssue(landofile, {
            rule: "landofile.validation",
            path: ["name"],
            message: reservedName.message,
            suggestion: reservedName.remediation,
          }),
        ]),
    ...(yield* recipeOptionFindings(snapshot.recipe, snapshot.documents)).map(({ issue }) => issue),
    ...scriptFindings,
    ...approvalFindings,
    ...survivingTypeFindings,
  ]);
  const result = {
    ...snapshot.result,
    file: primaryLintFile(violations, snapshot.landofilePath),
    landofile: snapshot.landofilePath,
    violations,
    valid: !violations.some((issue) => issue.severity === "error"),
  };
  const loadFacts = snapshot.skipFacts.entries;
  if (landofile === undefined) {
    const entries = [...loadFacts, ...refusedReadFacts(reads, () => undefined)];
    const { trailing } = snapshot.skipFacts;
    const planning = planningSkipFor({
      unread: reads !== undefined && entries.length > 0,
      loadStopped: trailing.some(({ stage }) => stage === "effective"),
      diagnostic: false,
      errors: result.violations.some(({ severity }) => severity === "error"),
      unavailable: entries.length > 0,
      otherwise: "earlier-errors",
    });
    const skipped = renderSkips(entries, [...trailing, ...(planning === undefined ? [] : [planning])]);
    return { ...result, ...(skipped === undefined ? {} : { skipped }) };
  }
  const loadUnavailable = diagnostic?.unavailable ?? [];
  const pluginRegistry = yield* PluginRegistry;
  const configService = Option.getOrUndefined(yield* Effect.serviceOption(ConfigService));
  const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem));
  const pathsService = Option.getOrUndefined(yield* Effect.serviceOption(PathsService));
  const identity =
    candidate === undefined
      ? yield* resolveAppIdentity(dirname(snapshot.landofilePath))
      : {
          appRoot: AbsolutePath.make(candidate.destination),
          ownerKey: appIdentityKey("owner", candidate.destination),
        };
  const dataName =
    candidate?.dataName ?? (yield* readAppDataIdentity(identity))?.name ?? landofile.document.name;
  // A candidate is linted without installed records.
  const restrictions =
    candidate === undefined
      ? yield* workspaceRestrictionsAt(identity.appRoot).pipe(
          Effect.provideServiceEffect(StateStore, planningStateStore()),
          Effect.result,
        )
      : Result.succeed(undefined);
  const workspace = Result.getOrUndefined(restrictions);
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
    appRoot: AbsolutePath.make(dirname(snapshot.landofilePath)),
    unavailableSites: loadUnavailable,
    ...(workspace === undefined ? {} : { workspace }),
  }).pipe(
    mapFailures((error) => attributePlanningFailure(error, { landofile, file: snapshot.landofilePath })),
    Effect.catchTag("ConfigExpressionError", (error) =>
      Effect.succeed({
        _tag: "ExpressionAborted" as const,
        error,
        issues: [],
        dependentSkips: [],
        unavailableInputs: [],
      }),
    ),
  );
  const envDocument = resolved._tag === "ExpressionAborted" ? landofile : resolved.resolution.compiled;
  // Reads the inputs did not offer were refused where they happened, at their materialized paths.
  const unavailable = [
    ...loadUnavailable,
    ...resolved.unavailableInputs.map(({ path, source, failure }) => ({
      path,
      failure,
      source: resolveSkipSource(source) ?? {
        file: snapshot.landofilePath,
        layer: "canonical" as const,
        path,
      },
    })),
  ];
  const provenance = resolved._tag === "ExpressionAborted" ? undefined : resolved.resolution.provenance;
  const sourceAt = (path: ValidationIssuePath) =>
    resolveSkipSource(getLandofileValueSource(provenance, path));
  const envFindings = yield* lintEnvFiles(
    envDocument,
    snapshot.landofilePath,
    landofile.document,
    unavailable,
  );
  const buildFindings = yield* lintBuildInputs(envDocument, snapshot.landofilePath, unavailable);
  const unreadFiles = () =>
    new Set([...snapshot.skipFacts.refused, ...(reads?.refusals() ?? []).map(({ path }) => path)]);
  const entryFacts = [
    ...loadFacts,
    ...unavailableEntryFacts(
      [
        ...unavailable,
        ...resolved.dependentSkips.map(({ path, cause }) => ({
          path,
          source: resolveSkipSource(cause.source),
        })),
      ],
      unreadFiles(),
    ),
  ];
  const renderWith = (trailing: readonly ConfigLintSkip[]) =>
    renderSkips([...entryFacts, ...refusedReadFacts(reads, sourceAt)], trailing);
  // Every way planning can end short of a plan picks its reason here, from what is known then.
  const planningSkips = ({ errors }: { readonly errors: boolean }): ConfigLintSkip[] => {
    const skip = planningSkipFor({
      unread: reads !== undefined && (unreadFiles().size > 0 || entryFacts.length > 0),
      loadStopped: snapshot.skipFacts.trailing.some(({ stage }) => stage === "effective"),
      diagnostic: diagnostic !== undefined,
      errors,
      unavailable: entryFacts.length > 0 || unavailable.length > 0,
      otherwise: "capabilities-undeclared",
    });
    return skip === undefined ? [] : [skip];
  };
  if (resolved._tag === "ExpressionAborted") {
    const error = attributePlanningFailure(resolved.error, { landofile, file: snapshot.landofilePath });
    const { path, filePath } = error;
    const source = resolveSkipSource(error.source);
    const pathUnavailable = overlapsUnavailable(path, unavailable);
    const abortedViolations = mergeLintFindings([
      ...result.violations,
      ...(yield* hostCodeFindings()),
      ...(yield* inputFindings()),
      ...envFindings,
      ...buildFindings,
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
    ]);
    return {
      ...result,
      file: primaryLintFile(abortedViolations, pathUnavailable ? snapshot.landofilePath : filePath),
      landofile: snapshot.landofilePath,
      valid: false,
      skipped:
        renderWith([
          ...snapshot.skipFacts.trailing,
          {
            stage: "resolve",
            reason: "earlier-errors",
            path,
            ...(source === undefined ? {} : { source }),
            message: "Remaining resolve checks did not run because a configuration expression failed.",
          },
          ...planningSkips({ errors: true }),
        ]) ?? [],
      violations: abortedViolations,
    };
  }
  const resolution = resolved.resolution;
  // If invocation sites fail to compile, treat every pending site as unresolved so its command is not scanned.
  const compiledSites = yield* Effect.option(invocationSitesOf(resolution));
  const invocationSites = Option.getOrElse(compiledSites, () => resolution.pendingSites);
  const aliasPolicy = yield* effectiveCommandAliasPolicy(resolution.landofile.commandAliases);
  const issues = [
    ...(resolved._tag === "Invalid" ? resolved.issues : []),
    ...toolingAndEventIssues(resolution),
    ...eventContainerAvailabilityIssues(resolution),
    ...toolingNameShadowIssues(resolution, aliasPolicy),
    ...toolingDeclarationIssues(resolution),
    ...toolingDynamicIssues(resolution, invocationSites),
    ...hostShellIssues(resolution, invocationSites),
    ...eventHostChoiceIssues(
      resolution,
      Option.getOrElse(compiledSites, () => []),
    ),
    ...secretCommandIssues(resolution, invocationSites),
    ...serviceUrlLintIssues({
      sites: invocationSites.filter(({ path }) => !pathNeverRuns(resolution, path)),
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
    ...serviceSettingsWarnings(resolution.endpointProjection.services),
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
  const hostCode = yield* hostCodeFindings(
    plannedHostCode(
      resolution,
      Option.getOrElse(compiledSites, () => []),
    ),
  );
  const earlier = [
    ...result.violations,
    ...(Result.isFailure(restrictions) ? planningLintFindings(resolution, restrictions.failure) : []),
    ...hostCode,
    ...(yield* inputFindings(resolution)),
    ...envFindings,
    ...evaluated,
  ];
  const planningFindings: ConfigLintViolation[] = [];
  let skip: ConfigLintSkip | undefined;
  let plan: AppPlanBase | undefined;
  const { placement } = resolution;
  if (
    diagnostic === undefined &&
    unavailable.length === 0 &&
    !earlier.some((issue) => issue.severity === "error") &&
    placement !== undefined
  ) {
    const policy = makeFileSyncPolicy({
      candidates: fileSyncMetadata(resolution.manifests),
      platform: pathsService?.platform ?? normalizeHostPlatform(),
    });
    reads?.enterPlanning();
    const planning = planResolvedApp({
      dataName,
      kind: "user",
      purpose: "create",
      identity: { ...identity, dataName },
      landofile,
      appRoot: resolution.appRoot,
      resolution: { ...resolution, placement },
      mode: "validate",
    }).pipe(Effect.provideService(FileSyncPolicy, policy));
    const planned = yield* planning.pipe(Effect.result);
    if (Result.isFailure(planned)) {
      const { failure } = planned;
      if (failure._tag === "PlanningInputUnavailableError") [skip] = planningSkips({ errors: false });
      else planningFindings.push(...planningLintFindings(resolution, failure));
    } else {
      plan = planned.success;
      planningFindings.push(
        ...wildcardRouteTieIssues(planned.success, resolution.routes).map((issue) =>
          attributeEffectiveLintIssue(landofile, issue),
        ),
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
    [skip] = planningSkips({ errors: earlier.some((issue) => issue.severity === "error") });
  }
  // Check remaining targets after planning, when services added by plugins are known.
  const inputs = yield* readEventCommandInputs(
    Object.values(resolution.landofile.events ?? {}).flatMap((steps) => steps ?? []),
  );
  const targetFindings = targetIssues(resolution, { plan, scripts, sites: invocationSites, inputs })
    .filter(
      ({ path }) =>
        !overlapsUnavailable(path, unavailable) &&
        !earlier.some(
          (finding) => finding.severity === "error" && JSON.stringify(finding.path) === JSON.stringify(path),
        ),
    )
    .map(({ target: _target, ...issue }) => attributeEffectiveLintIssue(landofile, issue));
  const finalViolations = mergeLintFindings([
    ...earlier,
    ...targetFindings,
    ...planningFindings,
    ...buildFindings,
  ]);
  const { skipped: _loadSkips, ...unskipped } = result;
  const skipped = renderWith([...snapshot.skipFacts.trailing, ...(skip === undefined ? [] : [skip])]);
  return {
    ...unskipped,
    file: primaryLintFile(finalViolations, snapshot.landofilePath),
    landofile: snapshot.landofilePath,
    valid: !finalViolations.some((issue) => issue.severity === "error"),
    violations: finalViolations,
    ...(skipped === undefined ? {} : { skipped }),
  };
});
