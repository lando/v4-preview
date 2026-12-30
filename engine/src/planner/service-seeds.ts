import {
  type CapabilityError,
  type LandofileLoadFailure,
  LandofileLoadOutsideRootError,
  LandofileValidationError,
} from "@lando/sdk/errors";
import {
  type LogSource,
  type PortNumber,
  ServiceName,
  type ValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { resolveForkEnvFiles, resolveForkServiceInputs } from "../scratch-app/fork-inputs.ts";
import { configSource } from "./config-definition.ts";
import { resolveDerivedServiceConfig } from "./derived-service-config.ts";
import { loadTopLevelEnvFiles } from "./env-files.ts";
import { normalizeBuildScripts } from "./extensions.ts";
import type { PlanningInputUnavailableError } from "./input-availability.ts";
import {
  type ServiceCredsScope,
  orderServicesByCredsReferences,
  serviceScopeContext,
} from "./landofile-scopes.ts";
import { normalizeAppSlug } from "./naming.ts";
import { type PlannerIssue, attributePlannerIssue, expressionPlannerIssue } from "./resolved-validation.ts";
import { validateServiceSeed } from "./seed-validation.ts";
import { plannedPortFor } from "./self-read-hint.ts";
import { serviceExpressionFacts } from "./service-credential-facts.ts";
import { type ResolvedServiceSeed, type ServiceSeedInput, resolveSeed } from "./service-seed.ts";

export type { ResolvedServiceSeed };

/** A service type's capability refusal, typed for planning and as the issue it adds to an aggregate. */
export interface CapabilityRefusal {
  readonly error: CapabilityError;
  readonly issue: PlannerIssue;
}

export interface PlanningUnavailableSite {
  readonly path: ValidationIssuePath;
  readonly failure: LandofileLoadFailure;
}

/** A planning read refused because the caller's inputs do not offer its path. */
export interface PlanningUnavailableInput extends PlanningUnavailableSite {
  readonly source?: PlannerIssue["source"];
}

export const resolveServiceSeeds = Effect.fn("AppPlanner.resolveServices")(function* (
  input: ServiceSeedInput,
) {
  const { landofile, appRoot } = input;
  const appSlug = input.nativeDataSlug ?? normalizeAppSlug(input.dataName ?? landofile.name, appRoot);
  const issues: PlannerIssue[] = [];
  // A service type's capability refusal stays typed for planning, so a caller holding a stricter
  // capability set can ask a provider that may have the capability. Its issue joins the aggregate
  // when planning fails for another reason too.
  const capabilityRefusals = new Map<string, CapabilityRefusal>();
  const record = (error: LandofileValidationError) => {
    const attributed = error.issues.map((issue) =>
      attributePlannerIssue(input.provenance, { ...issue, rule: "landofile.service" }),
    );
    issues.push(...attributed);
    return attributed;
  };
  // A read the caller's inputs do not offer is recorded where it happened, with the path it
  // materialized to: what needs it is unchecked, not wrong.
  const unavailableInputs: PlanningUnavailableInput[] = [];
  const unavailableRead = (error: PlanningInputUnavailableError): readonly PlannerIssue[] => {
    const issue = attributePlannerIssue(input.provenance, {
      path: error.path,
      rule: "landofile.load",
      message: error.message,
      suggestion: error.remediation,
    });
    unavailableInputs.push({
      path: error.path,
      ...(issue.source === undefined ? {} : { source: issue.source }),
      failure: new LandofileLoadOutsideRootError({
        path: error.path,
        message: error.message,
        sourcePath: input.landofilePath,
        authoredPath: error.authoredPath,
        resolvedPath: error.resolvedPath,
        appRoot,
        remediation: error.remediation,
      }),
    });
    return [issue];
  };
  const loadedTopLevelEnvFiles = yield* loadTopLevelEnvFiles({
    appRoot,
    envFiles: yield* resolveForkEnvFiles(landofile.serviceDefaults?.env_file ?? [], {
      appRoot,
      file: input.landofilePath,
      entry: ["serviceDefaults", "env_file"],
    }),
  }).pipe(Effect.result);
  // Every service's environment includes the shared env files.
  const topLevelUnavailable =
    Result.isFailure(loadedTopLevelEnvFiles) &&
    loadedTopLevelEnvFiles.failure._tag === "PlanningInputUnavailableError"
      ? unavailableRead(loadedTopLevelEnvFiles.failure)
      : undefined;
  if (
    Result.isFailure(loadedTopLevelEnvFiles) &&
    loadedTopLevelEnvFiles.failure._tag === "LandofileValidationError"
  )
    record(loadedTopLevelEnvFiles.failure);
  const topLevelEnvFiles = Result.isSuccess(loadedTopLevelEnvFiles)
    ? loadedTopLevelEnvFiles.success
    : { environment: {}, inputs: [] };
  const granted = new Set(
    Object.values(landofile.services ?? {}).flatMap(({ configs = [] }) =>
      configs.map(({ source }) => source),
    ),
  );
  // A granted definition is checked with its grant, which names the service it breaks.
  for (const [name, definition] of Object.entries(landofile.configs ?? {})) {
    if (granted.has(name)) continue;
    const source = configSource(name, definition);
    if (source.kind === "invalid")
      record(
        new LandofileValidationError({
          message: source.message,
          remediation: source.remediation,
          file: input.landofilePath,
          issues: [{ ...validationIssue(source.path, source.message), suggestion: source.remediation }],
        }),
      );
  }
  // URL descriptors exist independently of service resolution; credentials do not.
  const serviceCredsScope: Record<string, ServiceCredsScope[string]> = Object.fromEntries(
    Object.keys(landofile.services ?? {}).map((name) => [name, serviceExpressionFacts(name)]),
  );
  let pendingSites = input.deferredSites;
  const documents = { ...landofile.services };
  const resolvedByName = new Map<
    string,
    ResolvedServiceSeed & {
      readonly logSources: readonly LogSource[];
      readonly plannedPort: PortNumber | undefined;
    }
  >();
  const unavailable = new Map<string, readonly PlannerIssue[]>();
  const skippedServices = new Map<string, PlannerIssue>();
  for (const site of input.unavailableSites ?? []) {
    const [section, name] = site.path;
    if (section !== "services" || typeof name !== "string") continue;
    if (landofile.services?.[ServiceName.make(name)] === undefined) continue;
    const reason: PlannerIssue = {
      path: site.path,
      rule: "landofile.load",
      message: site.failure.message,
      suggestion: site.failure.remediation,
    };
    unavailable.set(name, [...(unavailable.get(name) ?? []), reason]);
  }
  if (topLevelUnavailable !== undefined)
    for (const name of Object.keys(landofile.services ?? {}))
      unavailable.set(name, [...(unavailable.get(name) ?? []), ...topLevelUnavailable]);
  const order = yield* orderServicesByCredsReferences({
    landofile,
    deferredSites: input.deferredSites.filter(
      ({ path }) => path[0] !== "services" || typeof path[1] !== "string" || !unavailable.has(path[1]),
    ),
    landofilePath: input.landofilePath,
    pluginRegistry: input.pluginRegistry,
    registeredServiceTypeIds: input.registeredServiceTypeIds,
  });
  for (const name of order.order) {
    if (unavailable.has(name)) continue;
    const causes = [
      ...new Set(
        [...(order.references.get(name)?.keys() ?? [])].flatMap((ref) => unavailable.get(ref) ?? []),
      ),
    ];
    if (causes.length > 0) {
      unavailable.set(name, causes);
      const expression = causes.find(({ rule }) => rule === "landofile.expression");
      if (expression !== undefined) skippedServices.set(name, expression);
      continue;
    }
    const key = ServiceName.make(name);
    const service = landofile.services?.[key];
    if (service === undefined || service.from !== undefined) continue;
    const context = serviceScopeContext({ ...input, services: serviceCredsScope });
    const resolved = yield* resolveSeed(input, topLevelEnvFiles, {
      name,
      service,
      sites: pendingSites,
      context,
    }).pipe(
      Effect.map((seed) => ({ _tag: "Resolved" as const, seed })),
      Effect.catchTag(
        [
          "LandofileValidationError",
          "CapabilityError",
          "ConfigExpressionError",
          "PlanningInputUnavailableError",
        ],
        (error) =>
          error._tag !== "ConfigExpressionError" || input.mode === "diagnostic"
            ? Effect.succeed({ _tag: "Unavailable" as const, error })
            : Effect.fail(error),
      ),
    );
    if (resolved._tag === "Unavailable") {
      switch (resolved.error._tag) {
        case "ConfigExpressionError": {
          const issue = attributePlannerIssue(input.provenance, expressionPlannerIssue(resolved.error));
          issues.push(issue);
          unavailable.set(name, [issue]);
          break;
        }
        case "LandofileValidationError":
          unavailable.set(name, record(resolved.error));
          break;
        case "PlanningInputUnavailableError":
          unavailable.set(name, unavailableRead(resolved.error));
          break;
        case "CapabilityError": {
          const { key, message, remediation } = resolved.error;
          const issue = attributePlannerIssue(input.provenance, {
            path: ["services", name, ...(key === undefined ? [] : key.split("."))],
            rule: "landofile.capability",
            message,
            suggestion: remediation,
          });
          if (input.mode === "diagnostic") issues.push(issue);
          else capabilityRefusals.set(name, { error: resolved.error, issue });
          unavailable.set(name, [issue]);
          break;
        }
      }
      continue;
    }
    const { seed } = resolved;
    const checked = yield* validateServiceSeed({
      seed,
      context: { appRoot, appSlug, serviceName: name, configs: landofile.configs },
      landofilePath: input.landofilePath,
      secrets: landofile.secrets,
      includeHostProxy: input.includeHostProxy,
    });
    for (const error of checked.errors) record(error);
    documents[key] = seed.authoredService;
    pendingSites = pendingSites.filter(({ path }) => path[0] !== "services" || path[1] !== name);
    const plannedPort = plannedPortFor(seed.serviceType.plannedPort, seed.service);
    serviceCredsScope[name] = serviceExpressionFacts(name, seed.resolution, plannedPort);
    resolvedByName.set(name, { ...seed, logSources: checked.logSources, plannedPort });
  }
  for (const [name, service] of Object.entries(landofile.services ?? {})) {
    const { from } = service;
    if (from === undefined || unavailable.has(name)) continue;
    const parent = resolvedByName.get(from);
    if (parent === undefined) {
      const reasons = unavailable.get(from);
      if (reasons !== undefined) unavailable.set(name, reasons);
      else
        issues.push(
          attributePlannerIssue(input.provenance, {
            rule: "landofile.service",
            reason: "derived-service.missing-parent",
            path: ["services", name, "from"],
            message: "The derived service has no ordinary parent.",
            suggestion: "Set from to an existing service that does not itself derive from another service.",
          }),
        );
      continue;
    }
    if (normalizeBuildScripts(parent.service.build?.prepare).length > 0)
      issues.push(
        attributePlannerIssue(input.provenance, {
          rule: "landofile.service",
          reason: "derived-service.build-prepare",
          path: ["services", name, "from"],
          message: "The parent uses build.prepare, which cannot prepare this derived service independently.",
          suggestion: "Move image setup to the parent's build.artifact or give this service its own build.",
        }),
      );
    const resolved = yield* resolveDerivedServiceConfig({
      name,
      config: service,
      parent,
      sites: pendingSites,
      context: serviceScopeContext({ ...input, services: serviceCredsScope }),
      file: input.landofilePath,
    }).pipe(
      Effect.flatMap((service) =>
        resolveForkServiceInputs(service, {
          appRoot,
          file: input.landofilePath,
          entry: ["services", name],
        }),
      ),
      Effect.map(Result.succeed),
      Effect.catchTag("ConfigExpressionError", (error) =>
        input.mode === "diagnostic" ? Effect.succeed(Result.fail(error)) : Effect.fail(error),
      ),
    );
    pendingSites = pendingSites.filter(({ path }) => path[0] !== "services" || path[1] !== name);
    if (Result.isSuccess(resolved)) documents[ServiceName.make(name)] = resolved.success;
    else {
      const issue = attributePlannerIssue(input.provenance, expressionPlannerIssue(resolved.failure));
      issues.push(issue);
      unavailable.set(name, [issue]);
    }
  }
  const services = Object.keys(landofile.services ?? {}).flatMap((name) => {
    const seed = resolvedByName.get(name);
    return seed === undefined ? [] : [seed];
  });
  return {
    services,
    topLevelEnvFiles,
    serviceCredsScope,
    issues,
    capabilityRefusals: Object.keys(landofile.services ?? {}).flatMap((name) => {
      const refusal = capabilityRefusals.get(name);
      return refusal === undefined ? [] : [refusal];
    }),
    unavailable,
    unavailableInputs,
    skippedServices,
    document: { ...landofile, services: documents },
    pendingSites,
    context: input.context,
  };
});
