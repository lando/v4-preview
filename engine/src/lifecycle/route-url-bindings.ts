import { isRouteText, lowerRouteText } from "@lando/container-runtime/recorded-route-urls";
import { RouteUrlBindingError } from "@lando/sdk/errors";
import type {
  AppPlanBase,
  EnvironmentValue,
  ProxyAuthority,
  RoutePlan,
  ServicePlan,
} from "@lando/sdk/schema";
import type { RouterServiceShape } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import {
  type RouteFacts,
  primaryConcreteRoute,
  routeAddress,
  routeFacts,
  routeUrlScheme,
} from "../operations/connection-url.ts";
import { routeUrlConsumers } from "../planner/route-url-validation.ts";
import { partitionServableRetainedRoutes } from "./route-withdrawal.ts";

const preparedRouteUrls = Symbol("PreparedRouteUrls");
export interface PreparedRouteUrls {
  readonly [preparedRouteUrls]: true;
  readonly routes: readonly RoutePlan[];
  readonly authorities: ReadonlyMap<string, ProxyAuthority>;
  /** Each target service's public route facts, projected from its route and prepared authority. */
  readonly facts: ReadonlyMap<string, RouteFacts>;
}

export const routeUrlRouterError = (plan: AppPlanBase, router: RouterServiceShape | undefined) => {
  const reference = routeUrlConsumers(plan)[0];
  return reference !== undefined && router?.routeAuthorities === undefined
    ? unsupported(reference.service)
    : undefined;
};

const noRoute = (service: string) =>
  new RouteUrlBindingError({
    reason: "no-route",
    service,
    message: `No concrete published route for ${service}.`,
    remediation:
      "Add a route with a concrete hostname or run `lando start` to publish the app's desired routes.",
  });

const unsupported = (service: string) =>
  new RouteUrlBindingError({
    reason: "router-unsupported",
    service,
    message: `No router authority was prepared for ${service}.`,
    remediation: "Select a router that reports its published authorities and run `lando start`.",
  });

/** The facts a router authority gives an exact route, if it reports an authority for it. */
export const authorizedRouteFacts = (
  route: RoutePlan,
  authorities: readonly ProxyAuthority[],
): { readonly authority: ProxyAuthority; readonly facts: RouteFacts } | undefined => {
  const scheme = routeUrlScheme(route);
  const authority = authorities.find(
    (candidate) =>
      candidate.scheme === scheme && candidate.hostname.toLowerCase() === route.hostname.toLowerCase(),
  );
  if (authority === undefined) return undefined;
  const address = routeAddress(route, scheme, authority.port);
  return address.hostMatch === "exact" ? { authority, facts: routeFacts(address) } : undefined;
};

export const prepareRouteUrlBindings = Effect.fn("Activation.prepareRouteUrlBindings")(function* (input: {
  readonly plan: AppPlanBase;
  readonly routes: readonly RoutePlan[];
  readonly router?: RouterServiceShape | undefined;
  /** A preview must use the same authorities that its live observation proved. */
  readonly observedAuthorities?: readonly ProxyAuthority[];
  readonly retainedTargets?: ReadonlySet<string>;
  readonly appliedPlan?: AppPlanBase | undefined;
}) {
  const targets = [
    ...new Set([
      ...routeUrlConsumers(input.plan).map(({ service }) => service),
      ...(input.retainedTargets ?? []),
    ]),
  ];
  const first = targets[0];
  if (first === undefined) return undefined;
  const { servable: routes } = partitionServableRetainedRoutes(
    input.routes,
    new Set(Object.keys(input.plan.services)),
  );
  let available = input.observedAuthorities;
  if (available === undefined) {
    if (input.router?.routeAuthorities === undefined) return yield* unsupported(first);
    available = yield* input.router.routeAuthorities(routes);
  }
  const known = new Set([
    ...Object.keys(input.appliedPlan?.services ?? {}),
    ...Object.keys(input.plan.services),
  ]);
  const authorities = new Map<string, ProxyAuthority>();
  const facts = new Map<string, RouteFacts>();
  for (const service of targets) {
    const route = known.has(service) ? primaryConcreteRoute(routes, service) : undefined;
    if (route === undefined) {
      if (input.retainedTargets?.has(service)) continue;
      return yield* noRoute(service);
    }
    const authorized = authorizedRouteFacts(route, available);
    if (authorized === undefined) {
      // An incomplete observation cannot prove that a retained target lost its URL.
      if (input.observedAuthorities === undefined && input.retainedTargets?.has(service)) continue;
      return yield* unsupported(service);
    }
    authorities.set(service, authorized.authority);
    facts.set(service, authorized.facts);
  }
  return { [preparedRouteUrls]: true, routes, authorities, facts } satisfies PreparedRouteUrls;
});

export const lowerRouteUrls = <P extends AppPlanBase>(
  plan: P,
  proof?: PreparedRouteUrls,
): Result.Result<P, RouteUrlBindingError> => {
  const references = routeUrlConsumers(plan);
  const first = references[0];
  if (first === undefined) return Result.succeed(plan);
  if (proof === undefined) return Result.fail(unsupported(first.service));
  const services: Record<string, ServicePlan> = {};
  for (const [name, service] of Object.entries(plan.services)) {
    const environment: Record<string, EnvironmentValue> = {};
    for (const [key, value] of Object.entries(service.environment)) {
      if (!isRouteText(value)) {
        environment[key] = value;
        continue;
      }
      const text = lowerRouteText(value, (target) => proof.facts.get(target));
      if (Result.isFailure(text)) return Result.fail(unsupported(text.failure));
      environment[key] = text.success;
    }
    services[name] = { ...service, environment };
  }
  return Result.succeed({ ...plan, services });
};

export const verifyPublishedRouteUrls = Effect.fn("Activation.verifyPublishedRouteUrls")(function* (
  proof: PreparedRouteUrls | undefined,
  authorities: readonly ProxyAuthority[],
) {
  if (proof === undefined) return;
  for (const [service, expected] of proof.authorities) {
    if (
      !authorities.some(
        (actual) =>
          actual.port === expected.port &&
          actual.scheme === expected.scheme &&
          actual.hostname.toLowerCase() === expected.hostname.toLowerCase(),
      )
    )
      return yield* new RouteUrlBindingError({
        reason: "authority-changed",
        service,
        message: `The published router authority for ${service} changed during activation.`,
        remediation:
          "The published router authority changed during activation. Rerun the same command; Lando recreates services whose bound environment values changed.",
      });
  }
});
