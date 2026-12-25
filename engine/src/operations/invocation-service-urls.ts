import type { InvocationProgram, InvocationSite } from "@lando/landofile/compiled-sites";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppliedStateVersionError, ToolingCompileError } from "@lando/sdk/errors";
import { serviceUrlReads } from "@lando/sdk/landofile/execution-sites";
import {
  type AppPlanBase,
  ConfigLintRule,
  type LandofileEventName,
  type PublicRouteFact,
  type ValidationIssue,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { authorizedRouteFacts } from "../lifecycle/route-url-bindings.ts";
import { readOwnAppliedPlan } from "../planner/connection-client-task.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import { type ServiceUrlFailureReason, markInvocationRefusal } from "../tooling/event-errors.ts";
import { type RouteFacts, primaryConcreteRoute } from "./connection-url.ts";
import { activeEventNames } from "./event-invocation.ts";
import { publishRouteFactDrift } from "./route-fact-drift.ts";

/** Lifecycle points that run before start publishes routes and acquires router ports. */
const UNPUBLISHED = ["pre-init", "post-init", "pre-start"] as const satisfies readonly LandofileEventName[];
const UNPUBLISHED_EVENTS: ReadonlySet<string> = new Set(UNPUBLISHED);

/**
 * Lifecycle points with no route to read: init and `pre-start` run before start publishes routes,
 * and `post-stop` and `post-destroy` run once the app is no longer serving.
 */
export const SERVICE_URL_REFUSED_EVENTS: ReadonlySet<string> = new Set<LandofileEventName>([
  ...UNPUBLISHED,
  "post-stop",
  "post-destroy",
]);

/**
 * The message and suggestion for a refused route-fact read. `fact` names the fact the site reads
 * (`url`, `hostname`, `origin`, `publicPort`, or `scheme`) so the message names what the author wrote.
 */
export const serviceUrlFailureText = (
  reason: ServiceUrlFailureReason,
  read: { readonly service: string; readonly fact: PublicRouteFact },
  details: { readonly event?: string | undefined; readonly cause?: unknown } = {},
): { readonly message: string; readonly suggestion: string } => {
  const { service, fact } = read;
  const { event, cause } = details;
  const expression = `services.${service}.${fact}`;
  switch (reason) {
    case "event-phase":
      return {
        message: `${expression} is unavailable: during ${event}, ${
          event !== undefined && UNPUBLISHED_EVENTS.has(event)
            ? "the app has not published its routes yet"
            : "the app is no longer serving"
        }.`,
        suggestion:
          "Read the route in a post-start, post-restart, or post-rebuild step, or in pre-stop, pre-restart, pre-rebuild, or pre-destroy for the address the app is leaving.",
      };
    case "unknown-service":
      return {
        message: `${expression} is unavailable: no service in this app has that name.`,
        suggestion: "Name a service declared in the Landofile.",
      };
    case "app-not-started":
      return {
        message: `${expression} is unavailable: the app has not been started.`,
        suggestion: "Run `lando start`, then run this command again.",
      };
    case "applied-state-unreadable":
      return {
        message: `${expression} is unavailable: Lando could not read the app's applied state.`,
        suggestion: causeRemediation(cause) ?? "Restore readable applied state before retrying.",
      };
    case "runtime-unavailable":
      return {
        message: `${expression} is unavailable: the runtime provider registry is not available.`,
        suggestion: "Run the command with the app bootstrap layer and a configured runtime provider.",
      };
    case "applied-state-newer":
      return {
        message: `${expression} is unavailable: a newer Lando wrote the app's applied state.`,
        suggestion:
          cause instanceof AppliedStateVersionError
            ? cause.remediation
            : "Use the Lando build that wrote the applied state or upgrade Lando.",
      };
    case "no-applied-route":
      return {
        message: `${expression} is unavailable: the service has no applied route with a concrete hostname.`,
        suggestion:
          "Run `lando start` to apply the app's routes; the service needs a route whose hostname has no wildcard.",
      };
    case "routing-disabled":
      return {
        message: `${expression} is unavailable: the router is disabled for this app.`,
        suggestion: "Enable the router for this app and run `lando start`.",
      };
    case "router-unsupported":
      return {
        message: `${expression} is unavailable: the selected router cannot report the service's route address.`,
        suggestion:
          "Run `lando setup` to install a router that reports its route addresses, then `lando start`.",
      };
    case "authority-unavailable":
      return {
        message: `${expression} is unavailable: Lando could not get a recorded router authority for the route.`,
        suggestion: "Run `lando start` so the router records its ports, then retry.",
      };
    default:
      return reason satisfies never;
  }
};

/**
 * Resolve every public route fact these invocation sites read: the address Lando last applied for
 * each service's primary concrete route, at the port the router recorded for it, projected into
 * its `url`, `hostname`, `origin`, `publicPort`, and `scheme`. Fact-free sites read neither applied
 * state nor the router.
 * A failure is a `ToolingCompileError` whose issues locate every site the failure affects: every
 * reading site for an app-wide failure, and the sites of each affected service otherwise. The
 * caller drops sites that will not run, and `effectivePath` maps a site to its effective
 * declaration path.
 */
export const resolveInvocationServiceUrls = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly tool: string;
  readonly sites: InvocationProgram;
  readonly effectivePath: (site: InvocationSite) => ValidationIssuePath;
}) {
  const reads = new Map<string, { readonly site: InvocationSite; readonly fact: PublicRouteFact }[]>();
  for (const site of input.sites)
    for (const [service, facts] of serviceUrlReads(site.template).services)
      for (const fact of facts) reads.set(service, [...(reads.get(service) ?? []), { site, fact }]);
  const all = [...reads.keys()];
  if (all.length === 0) return undefined;
  const fail = (
    reason: ServiceUrlFailureReason,
    services: readonly string[],
    extra: { readonly event?: string; readonly cause?: unknown } = {},
  ) => {
    const issues: ValidationIssue[] = [];
    const located = new Set<InvocationSite>();
    for (const service of services) {
      for (const { site, fact } of reads.get(service) ?? []) {
        if (located.has(site)) continue;
        located.add(site);
        const text = serviceUrlFailureText(reason, { service, fact }, extra);
        issues.push({
          rule: ConfigLintRule.LandofileTooling,
          reason,
          path: input.effectivePath(site),
          source: site.source,
          message: text.message,
          suggestion: text.suggestion,
        });
      }
    }
    const [first] = issues;
    const service = services[0] ?? all[0] ?? "";
    const text = serviceUrlFailureText(
      reason,
      { service, fact: reads.get(service)?.[0]?.fact ?? "url" },
      extra,
    );
    return markInvocationRefusal(
      new ToolingCompileError({
        tool: input.tool,
        message:
          first === undefined ? text.message : `${formatValidationIssuePath(first.path)}: ${first.message}`,
        remediation: text.suggestion,
        issues,
        ...(extra.cause === undefined ? {} : { cause: extra.cause }),
      }),
    );
  };
  const event = (yield* activeEventNames).find((name) => SERVICE_URL_REFUSED_EVENTS.has(name));
  if (event !== undefined) return yield* fail("event-phase", all, { event });
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  if (Option.isNone(registry)) return yield* fail("runtime-unavailable", all);
  const applied = yield* readOwnAppliedPlan(registry.value, input.plan, (cause) => cause).pipe(
    mapFailures((cause) =>
      fail(
        cause instanceof AppliedStateVersionError ? "applied-state-newer" : "applied-state-unreadable",
        all,
        {
          cause,
        },
      ),
    ),
  );
  if (applied === undefined) {
    const unknown = all.filter((service) => !Object.hasOwn(input.plan.services, service));
    return yield* unknown.length > 0 ? fail("unknown-service", unknown) : fail("app-not-started", all);
  }
  // The applied plan decides membership: a service removed since the last start keeps its address
  // until the app leaves it, and one added since has no route until the next start.
  const unknown = all.filter(
    (service) => !Object.hasOwn(applied.services, service) && !Object.hasOwn(input.plan.services, service),
  );
  if (unknown.length > 0) return yield* fail("unknown-service", unknown);
  if (!routerEnabled(applied)) return yield* fail("routing-disabled", all);
  const routes = new Map(
    all.map((service) => [
      service,
      Object.hasOwn(applied.services, service) ? primaryConcreteRoute(applied.routes, service) : undefined,
    ]),
  );
  const unrouted = all.filter((service) => routes.get(service) === undefined);
  if (unrouted.length > 0) return yield* fail("no-applied-route", unrouted);
  const router = Option.getOrUndefined(yield* Effect.serviceOption(RouterService));
  if (
    router === undefined ||
    unavailableRouterReason(router) !== undefined ||
    router.routeAuthorities === undefined
  )
    return yield* fail("router-unsupported", all);
  // The router answers for the full applied route table; each service then reads its own route.
  const authorities = yield* router
    .routeAuthorities(applied.routes)
    .pipe(mapFailures((cause) => fail("authority-unavailable", all, { cause })));
  const services: Record<string, RouteFacts> = {};
  const unrecorded: string[] = [];
  for (const [service, route] of routes) {
    const authorized = route === undefined ? undefined : authorizedRouteFacts(route, authorities);
    if (authorized === undefined) unrecorded.push(service);
    else services[service] = authorized.facts;
  }
  if (unrecorded.length > 0) return yield* fail("authority-unavailable", unrecorded);
  // The applied plan already in hand tells whether a consumer was started with an older value.
  yield* publishRouteFactDrift(applied, services);
  return services;
});
