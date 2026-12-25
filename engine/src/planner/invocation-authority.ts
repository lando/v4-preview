import {
  InvocationProgram,
  type InvocationSite,
  authoredInvocationSites,
  compileInvocationSites,
  compileShownSites,
  compiledValueError,
  sitesUnder,
} from "@lando/landofile/compiled-sites";
import { provenanceOf } from "@lando/landofile/provenance";
import { serviceUrlReads } from "@lando/sdk/landofile/execution-sites";
import type {
  AppPlanBase,
  EventsPlan,
  HostEvents,
  LandofileShape,
  LandofileSourceValue,
  ServiceScopedLandofile,
} from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";
import {
  connectionClientsForPlan,
  effectiveToolingForPlan,
  resolveEffectiveTooling,
  toolingSourceResolverForPlan,
  toolingSourceResolverForResolution,
} from "./effective-tooling.ts";
import { serviceCredsScopeForPlan, serviceScopeContext } from "./landofile-scopes.ts";

const KEY = "@lando/core/invocation-authority";
const Authority = Schema.Struct({
  sites: InvocationProgram,
  /** From `environmentSitesOf`. A persisted plan leaves it out. */
  environmentSites: Schema.optionalKey(InvocationProgram),
});
export const invocationAuthorityForPlan = (plan: AppPlanBase) => {
  const value = plan.extensions[KEY];
  return value === undefined ? undefined : Schema.decodeUnknownSync(Authority)(value);
};
/**
 * The sites that a person reading this plan's host code gets to see. Nothing evaluates them. The first site
 * of a path is the one shown, and `environmentSites` leave out what the others would show of the user's.
 */
export const shownSitesForPlan = (plan: AppPlanBase): InvocationProgram => {
  const authority = invocationAuthorityForPlan(plan);
  return [...(authority?.environmentSites ?? []), ...(authority?.sites ?? [])];
};
/** The sites of one project event step, relative to it, for its approval. */
export const eventStepSites = (plan: AppPlanBase, event: string, index: number) => ({
  sites: sitesUnder(invocationAuthorityForPlan(plan)?.sites ?? [], ["events", event, index]),
  shownSites: sitesUnder(shownSitesForPlan(plan), ["events", event, index]),
});
export const attachInvocationAuthority = <Plan extends AppPlanBase>(
  plan: Plan,
  authority: typeof Authority.Type,
): Plan => ({
  ...plan,
  extensions: { ...plan.extensions, [KEY]: Authority.make(authority) },
});

export const compilePlanInvocationSites = Effect.fnUntraced(function* (input: {
  readonly sites: InvocationProgram;
  readonly hostEvents: HostEvents | undefined;
  readonly env: Readonly<Record<string, string>>;
}) {
  // Host step sites name the real `config.yml hostEvents.<event>[i]` they were authored at.
  const configFile =
    Option.getOrUndefined(yield* Effect.serviceOption(PathsService))?.configFile ?? "config.yml";
  const authored =
    input.hostEvents === undefined
      ? []
      : yield* Effect.try({
          try: () =>
            authoredInvocationSites(input.hostEvents, configFile, {
              layer: "config-file",
              pathPrefix: ["hostEvents"],
            }),
          catch: (cause) => compiledValueError(cause, { filePath: configFile, pendingSites: [] }),
        });
  const hostSites = yield* compileInvocationSites(
    authored,
    { env: input.env },
    { hostEvents: input.hostEvents },
  );
  return [...input.sites, ...hostSites];
});

export const attachCompiledInvocationPlan = <Plan extends AppPlanBase>(
  plan: Plan,
  authority: typeof Authority.Type,
  events: EventsPlan,
): Plan => attachInvocationAuthority({ ...plan, events }, authority);

export const effectiveInvocationSites = (input: {
  readonly landofile: Pick<LandofileShape, "tooling" | "toolingDefaults">;
  readonly taskNames: readonly string[];
  readonly tasksBeforeDefaults?: Readonly<NonNullable<LandofileShape["tooling"]>>;
  readonly sites: InvocationProgram;
}): InvocationProgram => {
  const sites: InvocationSite[] = input.sites.filter((site) => site.path[0] === "events");
  for (const name of input.taskNames) {
    sites.push(
      ...sitesUnder(input.sites, ["tooling", name]).map((site) => ({
        ...site,
        path: ["tooling", name, ...site.path],
      })),
    );
    const task = (input.tasksBeforeDefaults ?? input.landofile.tooling)?.[name];
    for (const site of sitesUnder(input.sites, ["toolingDefaults"])) {
      const [field, key] = site.path;
      const winner =
        field === "env" || field === "vars"
          ? key !== undefined && Object.hasOwn(task?.[field] ?? {}, key)
          : field !== undefined && Object.hasOwn(task ?? {}, field);
      if (!winner) sites.push({ ...site, path: ["tooling", name, ...site.path] });
    }
  }
  return sites;
};

const routeCaptureKey = (service: string) => JSON.stringify(["route", service]);

/**
 * A run reads a service's public address from the applied routes, so a site keeps no value for it. It
 * still records the routes the project asks for, because an approval covers what the text will read. The
 * public port and the default hostname stay out: Lando picks those, not the project.
 */
export const withRouteCaptures = (
  sites: InvocationProgram,
  routesOf: (service: string) => LandofileSourceValue,
): InvocationProgram =>
  sites.map((site) => ({
    ...site,
    captures: {
      ...site.captures,
      ...Object.fromEntries(
        [...serviceUrlReads(site.template).services.keys()].map((service) => [
          routeCaptureKey(service),
          routesOf(service),
        ]),
      ),
    },
  }));

export const invocationToolingForPlan = Effect.fnUntraced(function* (
  compiled: ServiceScopedLandofile,
  plan: AppPlanBase,
  defaultDomain: string,
) {
  const landofile = compiled.document;
  const resolution = resolveEffectiveTooling({
    landofile,
    provenance: provenanceOf(compiled),
    primary: plan.primaryService,
    services: Object.values(plan.services).map((service) => ({ name: service.name })),
  });
  const authored = resolution.tasks;
  const authoredSource = toolingSourceResolverForResolution(resolution, plan.metadata.source);
  const planSource = toolingSourceResolverForPlan(plan);
  const names = new Set(Object.keys(authored));
  const refreshed = new Set([...names, ...Object.keys(connectionClientsForPlan(plan))]);
  const planned = invocationAuthorityForPlan(plan)?.sites ?? [];
  const captured = new Map(planned.flatMap(({ captures }) => Object.entries(captures)));
  const context = serviceScopeContext({
    landofile,
    context: compiled.context,
    appSlug: plan.slug,
    defaultDomain,
    services: serviceCredsScopeForPlan(plan),
  });
  const effective = (declared: InvocationProgram) =>
    effectiveInvocationSites({ landofile, taskNames: [...refreshed], sites: declared });
  const sites = effective(
    withRouteCaptures(
      yield* compileInvocationSites(compiled.pendingSites, context, landofile),
      (service) => captured.get(routeCaptureKey(service)) ?? null,
    ),
  );
  return {
    toolingSource: (name: string) => (names.has(name) ? authoredSource(name) : planSource(name)),
    tooling: { ...effectiveToolingForPlan(plan), ...authored },
    sites: [
      ...planned.filter((site) => site.path[0] === "tooling" && !refreshed.has(String(site.path[1]))),
      ...sites,
    ],
    environmentSites: effective(compileShownSites(provenanceOf(compiled)?.environmentSites ?? [], context)),
  };
});
