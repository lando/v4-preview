import { compiledValueError, consumeSites, siteExpression } from "@lando/landofile/compiled-sites";
import { provenanceOf } from "@lando/landofile/provenance";
import {
  PLAN_IDENTITY_EXPRESSION_SCOPES,
  PLAN_SERVICE_EXPRESSION_SCOPES,
  recipeOptionScope,
} from "@lando/landofile/recipe-expressions";
import { pathHasPrefix, pathsOverlap } from "@lando/landofile/validation";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigExpressionError } from "@lando/sdk/errors";
import { type ExpressionContext, expressionScopeMemberPaths } from "@lando/sdk/expressions";
import {
  executableExpressionPath,
  isPublicRouteFact,
  isServiceUrlInvocationPath,
  serviceUrlReads,
} from "@lando/sdk/landofile/execution-sites";
import {
  type AppPlanBase,
  type CompilationContext,
  type GlobalConfig,
  IdentityScopedLandofile,
  type LandofileShape,
  type LoadScopedLandofile,
  NamedLandofile,
  type ParsedPendingSite,
  type PortNumber,
  ServiceName,
  ServiceScopedLandofile,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import type { PluginRegistry } from "@lando/sdk/services";
import { type Context, Effect, Result, Schema } from "effect";
import { readRouterDefaultDomain } from "../config/router-default-domain.ts";
import {
  dormantEventCandidates,
  dormantEventNames,
  isEventSite,
  withoutDormantEvents,
} from "./dormant-events.ts";
import { effectiveToolingForPlan } from "./effective-tooling.ts";
import { normalizeAppSlug } from "./naming.ts";
import { ownPortReplacement } from "./self-read-hint.ts";
import { type ServiceExpressionFacts, serviceExpressionFacts } from "./service-credential-facts.ts";

export interface MaterializeLandofileScopesInput {
  readonly landofile: LoadScopedLandofile;
  readonly appRoot: string;
  readonly landofilePath: string;
  readonly globalConfig: Readonly<{ readonly router?: GlobalConfig["router"] }> | undefined;
  readonly deferredEvents?: ReadonlyMap<string, string> | undefined;
}

export type DeferredExpressionSites = readonly ParsedPendingSite[];
export type ServiceCredsScope = Readonly<Record<string, ServiceExpressionFacts>>;
export const pathIsBlocked = (
  blocked: readonly ValidationIssuePath[] | undefined,
  path: ValidationIssuePath,
): boolean => blocked?.some((site) => pathsOverlap(site, path)) ?? false;
export const configExpressionIssuePath = (error: ConfigExpressionError): ValidationIssuePath => error.path;

const decodeDocument = (document: unknown, filePath: string, pendingSites: readonly ParsedPendingSite[]) =>
  Schema.decodeUnknownEffect(NamedLandofile)(document, { onExcessProperty: "error" }).pipe(
    mapFailures((cause) => compiledValueError(cause, { filePath, value: document, pendingSites })),
  );

export const materializeLandofileScopes = Effect.fn("Landofile.identityScope")(function* (
  input: MaterializeLandofileScopesInput,
) {
  const compiled = input.landofile;
  const appSlug = normalizeAppSlug(compiled.document.name, compiled.context.appRoot);
  const defaultDomain = readRouterDefaultDomain(input.globalConfig ?? {});
  const { deferredEvents } = input;
  // Wait for service-contributed task names before evaluating any candidate step in the planner.
  const deferred =
    deferredEvents === undefined
      ? []
      : compiled.pendingSites.filter((site) => isEventSite(site, deferredEvents));
  const result = yield* Effect.fromResult(
    consumeSites({
      document: compiled.document,
      pendingSites:
        deferredEvents === undefined
          ? compiled.pendingSites
          : compiled.pendingSites.filter((site) => !isEventSite(site, deferredEvents)),
      scopes: PLAN_IDENTITY_EXPRESSION_SCOPES,
      renderText: true,
      context: {
        app: { name: appSlug, slug: appSlug },
        router: { defaultDomain },
        env: compiled.context.env,
        recipe: recipeOptionScope(compiled.document),
      },
    }),
  );
  const document = yield* decodeDocument(result.document, input.landofilePath, compiled.pendingSites);
  const provenance = provenanceOf(compiled);
  const carrier = IdentityScopedLandofile.make({
    ...result,
    document,
    pendingSites: deferred.length === 0 ? result.pendingSites : [...result.pendingSites, ...deferred],
    stage: "identity-scoped",
    context: compiled.context,
    provenance,
  });
  return {
    landofile: document,
    provenance,
    compiled: carrier,
    context: carrier.context,
    pendingSites: carrier.pendingSites,
    deferredSites: carrier.pendingSites,
    appSlug,
    defaultDomain,
  };
});

export const serviceScopeContext = (input: {
  readonly landofile: LandofileShape;
  readonly context: CompilationContext;
  readonly appSlug: string;
  readonly defaultDomain: string;
  readonly services: ServiceCredsScope;
}): ExpressionContext => ({
  app: { name: input.appSlug, slug: input.appSlug },
  router: { defaultDomain: input.defaultDomain },
  env: input.context.env,
  recipe: recipeOptionScope(input.landofile),
  services: input.services,
});

/** What a loaded Landofile knows by itself, or with its plan, for text that nothing evaluates again. */
export const loadedScopeContext = (
  { document, context }: LoadScopedLandofile,
  known: {
    readonly plan?: AppPlanBase;
    readonly services?: ServiceCredsScope;
    readonly globalConfig?: GlobalConfig;
  } = {},
): ExpressionContext => {
  const { router, ...scopes } = serviceScopeContext({
    landofile: document,
    context,
    appSlug: known.plan?.slug ?? normalizeAppSlug(document.name ?? "app", context.appRoot),
    defaultDomain: readRouterDefaultDomain(known.globalConfig ?? {}),
    services: known.services ?? (known.plan === undefined ? {} : serviceCredsScopeForPlan(known.plan)),
  });
  // Without the user's config, nobody knows whether the default domain is the usual one.
  return known.globalConfig === undefined ? scopes : { ...scopes, router };
};

export const materializeServiceScopeSites = Effect.fn("Landofile.serviceSites")(function* (input: {
  readonly value: unknown;
  readonly landofilePath: string;
  readonly pathPrefix: ValidationIssuePath;
  readonly deferredSites: DeferredExpressionSites;
  readonly context: ExpressionContext;
  readonly selfPort?: PortNumber;
}) {
  const { selfPort, context } = input;
  const hasSelfPort = selfPort !== undefined;
  const sites = input.deferredSites.filter((site) => pathHasPrefix(site.path, input.pathPrefix));
  const result = yield* Effect.fromResult(
    consumeSites({
      document: input.value,
      pendingSites: sites,
      context: hasSelfPort ? { ...context, service: { port: selfPort } } : context,
      scopes: hasSelfPort ? [...PLAN_SERVICE_EXPRESSION_SCOPES, "service"] : PLAN_SERVICE_EXPRESSION_SCOPES,
      renderText: true,
      pathPrefix: input.pathPrefix,
    }),
  );
  return result;
});

export const serviceCredsScopeForPlan = (plan: AppPlanBase): ServiceCredsScope =>
  Object.fromEntries(
    Object.values(plan.services).map((service) => [
      service.name,
      serviceExpressionFacts(service.name, service, service.plannedPort),
    ]),
  );

/** Replay non-service declarations for tooling, which gets service facts from the plan. */
export const materializeLandofileScopesForPlan = Effect.fn("Landofile.planScopes")(function* (
  input: MaterializeLandofileScopesInput,
  plan: AppPlanBase,
) {
  const { landofile } = input;
  const candidates = dormantEventCandidates(
    landofile.document.events,
    provenanceOf(landofile)?.skippedTooling,
  );
  const identity = yield* materializeLandofileScopes(
    candidates === undefined
      ? input
      : {
          ...input,
          landofile: withoutDormantEvents(
            landofile,
            dormantEventNames(candidates, effectiveToolingForPlan(plan) ?? {}),
          ),
        },
  );
  const { services: _services, ...nonServiceDocument } = identity.landofile;
  const result = yield* materializeServiceScopeSites({
    value: nonServiceDocument,
    landofilePath: input.landofilePath,
    pathPrefix: [],
    deferredSites: identity.pendingSites.filter((site) => site.path[0] !== "services"),
    context: serviceScopeContext({ ...identity, services: serviceCredsScopeForPlan(plan) }),
  });
  const document = yield* decodeDocument(result.document, input.landofilePath, identity.pendingSites);
  return ServiceScopedLandofile.make({
    ...result,
    document,
    stage: "service-scoped",
    context: identity.context,
    provenance: identity.provenance,
  });
});

export const referencedServices = (
  pathPrefix: ValidationIssuePath,
  sites: DeferredExpressionSites,
  filePath: string,
): Result.Result<ReadonlyMap<string, ParsedPendingSite>, ConfigExpressionError> => {
  const references = new Map<string, ParsedPendingSite>();
  for (const site of sites) {
    if (!pathHasPrefix(site.path, pathPrefix)) continue;
    const members = expressionScopeMemberPaths(site.template, "services");
    const [root] = site.path;
    const invocation =
      root === "hostEvents"
        ? isServiceUrlInvocationPath(site.path)
        : (root === "tooling" || root === "toolingDefaults" || root === "events") &&
          executableExpressionPath(site.path);
    if (!members.analyzable && !(invocation && serviceUrlReads(site.template).refusal === undefined))
      return Result.fail(
        new ConfigExpressionError({
          message: "A services.<name> reference must name the service literally.",
          path: site.path,
          expression: siteExpression(site),
          source: site.source,
          filePath: "file" in site.source ? site.source.file : filePath,
          remediation: "Write the service name directly, for example services.database.creds.user.",
        }),
      );
    // Route facts are descriptors available before any service resolves, including self reads.
    for (const [name, member] of members.paths)
      if (!isPublicRouteFact(member) && !references.has(name)) references.set(name, site);
  }
  return Result.succeed(references);
};

export const orderServicesByCredsReferences = Effect.fnUntraced(function* (input: {
  readonly landofile: LandofileShape;
  readonly deferredSites: DeferredExpressionSites;
  readonly landofilePath: string;
  readonly pluginRegistry: Context.Service.Shape<typeof PluginRegistry>;
  readonly registeredServiceTypeIds: ReadonlyArray<string>;
}) {
  const names = Object.keys(input.landofile.services ?? {});
  const declared = new Set(names);
  const pending = new Map<string, ReadonlyMap<string, ParsedPendingSite>>();
  for (const name of names) {
    const references = yield* Effect.fromResult(
      referencedServices(["services", name], input.deferredSites, input.landofilePath),
    );
    const self = references.get(name);
    if (self !== undefined) {
      const replacement = yield* ownPortReplacement({ ...input, name, site: self });
      return yield* Effect.fail(
        new ConfigExpressionError({
          message: `Service ${name} cannot read its own published facts.`,
          path: self.path,
          source: self.source,
          expression: siteExpression(self, input.landofile.services?.[ServiceName.make(name)], 2),
          filePath: "file" in self.source ? self.source.file : input.landofilePath,
          remediation: replacement
            ? "Use {{ service.port }} for the planned listen port."
            : "Remove the self-reference; a service's published facts are only available after it resolves.",
        }),
      );
    }
    pending.set(name, new Map([...references].filter(([reference]) => declared.has(reference))));
  }
  const order: string[] = [];
  const resolved = new Set<string>();
  while (order.length < names.length) {
    const next = names.find(
      (name) =>
        !resolved.has(name) &&
        [...(pending.get(name)?.keys() ?? [])].every((reference) => resolved.has(reference)),
    );
    if (next === undefined) {
      const chain = new Map<string, ParsedPendingSite>();
      let current = names.find((name) => !resolved.has(name));
      while (current !== undefined && !chain.has(current)) {
        const edge = [...(pending.get(current) ?? [])].find(([reference]) => !resolved.has(reference));
        if (edge === undefined) break;
        chain.set(current, edge[1]);
        current = edge[0];
      }
      const members = [...chain.keys()];
      const first = current === undefined ? undefined : chain.get(current);
      const cycle = current === undefined ? members : members.slice(members.indexOf(current));
      return yield* Effect.fail(
        new ConfigExpressionError({
          message: `Service connection reference cycle involving ${cycle.join(", ")}.`,
          path: first?.path ?? ["services"],
          expression: first === undefined ? "services" : siteExpression(first, input.landofile),
          filePath: first !== undefined && "file" in first.source ? first.source.file : input.landofilePath,
          ...(first === undefined ? {} : { source: first.source }),
          remediation: "Break the service connection reference cycle.",
        }),
      );
    }
    order.push(next);
    resolved.add(next);
  }
  return { order, references: pending };
});
