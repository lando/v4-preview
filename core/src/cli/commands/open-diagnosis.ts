import { routerEnabled } from "@lando/engine/config/router-config";
import {
  type OpenTarget,
  type OpenTargetSelection,
  browserRewrite,
  resolveOpenTargets,
} from "@lando/engine/operations/open-targets";
import { OpenTargetUnresolvedError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type PagePlan,
  type RoutePlan,
  type StartedService,
  isWildcardHostname,
  suggestionForUnknownKey,
} from "@lando/sdk/schema";

const knownServices = (plan: AppPlanBase) => Object.values(plan.services).map(({ name }) => String(name));
const knownServicesText = (services: readonly string[]) =>
  `Known services: ${services.join(", ") || "none"}.`;
const ENABLE_ROUTER = "Set `router:` `enabled: true` in your Landofile to publish the declared routes";
const CHOOSE_LISTENER =
  "For multiple HTTP listeners, pass the route hostname to `lando open` or mark the intended HTTP endpoint primary: true, then rerun `lando open`.";

export const diagnoseUnresolvedOpenTarget = (
  plan: AppPlanBase,
  options: OpenTargetSelection,
  connections: readonly StartedService[],
  page?: PagePlan,
): OpenTargetUnresolvedError => {
  const services = knownServices(plan);
  const known = knownServicesText(services);
  const subject =
    page === undefined
      ? plan.name
      : `page ${page.name} of ${plan.name}${page.service === undefined ? "" : `, which names service ${page.service}`}`;
  if (page?.service !== undefined && !services.includes(page.service)) {
    const guess = suggestionForUnknownKey(page.service, services);
    return new OpenTargetUnresolvedError({
      message: `No openable URL for ${subject}. That service has not been started. ${known}`,
      remediation: [
        ...(guess === undefined ? [] : [guess]),
        `If the service is new, run \`lando start\`. Otherwise correct pages.${page.name}.service in your Landofile.`,
      ].join(" "),
      app: plan.name,
      services,
    });
  }
  const routingEnabled = routerEnabled(plan);
  const unpublishedRoutes = !routingEnabled && plan.routes.length > 0;
  const selectedService = options.service;
  if (routingEnabled) {
    const hosts = plan.routes
      .filter((route) => selectedService === undefined || route.service === selectedService)
      .map((route) => route.hostname);
    if (hosts.length > 0 && hosts.every(isWildcardHostname)) {
      const selection = selectedService === undefined ? "the app" : `service ${selectedService}`;
      const patterns = [...new Set(hosts)].join(", ");
      return new OpenTargetUnresolvedError({
        message: `No openable URL for ${subject}: ${selection} declares only hostname-pattern routes (${patterns}), and a pattern names no single URL. ${known}`,
        remediation:
          "Run `lando open <hostname>` with a hostname the pattern matches, add a route with a concrete hostname, or publish an HTTP port.",
        app: plan.name,
        services,
      });
    }
  }
  if (selectedService !== undefined && resolveOpenTargets(plan, { all: true }, connections).length > 0) {
    return new OpenTargetUnresolvedError({
      message:
        page === undefined
          ? `No openable URL matched --service ${selectedService} for ${plan.name}. ${known}`
          : `No openable URL for ${subject}. ${known}`,
      remediation: `Choose one of the listed services or routes. ${CHOOSE_LISTENER}`,
      app: plan.name,
      services,
    });
  }
  return new OpenTargetUnresolvedError({
    message: unpublishedRoutes
      ? `No openable URL for ${subject}: its routes are declared but the router is disabled, and no service publishes an http host port. ${known}`
      : `No active host HTTP(S) connection for ${subject}. ${known}`,
    app: plan.name,
    services,
    remediation: unpublishedRoutes
      ? `${ENABLE_ROUTER}, or publish an http endpoint on a host port, then rerun \`lando open\`.`
      : `Start the app and ensure its proxy routes or HTTP host publications are active. ${CHOOSE_LISTENER}`,
  });
};

/** The pages a target could have named. */
export interface NamedPages {
  readonly planned: readonly PagePlan[];
  /** They come from the record of the last start, which an edited Landofile has not reached yet. */
  readonly recorded: boolean;
}

type HostnameResolutionFailure =
  | { readonly kind: "disabled" }
  | { readonly kind: "unmatched"; readonly pages?: NamedPages }
  | { readonly kind: "unpublished"; readonly routes: readonly RoutePlan[] }
  | { readonly kind: "inactive"; readonly route: RoutePlan }
  | { readonly kind: "ambiguous"; readonly url: string; readonly routes: ReadonlyMap<string, string> };

const routeHostnames = (routes: readonly RoutePlan[]): string =>
  [...new Set(routes.map(({ hostname }) => hostname))].join(", ") || "none";

export const diagnoseUnresolvedHostname = (
  plan: AppPlanBase,
  hostname: string,
  failure: HostnameResolutionFailure,
): OpenTargetUnresolvedError => {
  const services = knownServices(plan);
  const known = knownServicesText(services);
  const error = (message: string, remediation: string) =>
    new OpenTargetUnresolvedError({ app: plan.name, services, message, remediation });
  switch (failure.kind) {
    case "disabled":
      return error(
        `No openable URL for ${hostname} in ${plan.name}: a declared route matches it but the router is disabled. ${known}`,
        `${ENABLE_ROUTER}.`,
      );
    case "unmatched": {
      const serviceHint = services.includes(hostname)
        ? ` To open that service, run \`lando open --service ${hostname}\`.`
        : "";
      const startHint =
        failure.pages?.recorded === true
          ? " If you just added this page to your Landofile, run `lando start`."
          : "";
      const pages = (failure.pages?.planned ?? []).map(({ name }) => name);
      const guess = suggestionForUnknownKey(hostname, pages);
      if (pages.length > 0)
        return error(
          `No page or route of ${plan.name} matches ${hostname}. Pages: ${pages.join(", ")}. Declared route hostnames: ${routeHostnames(plan.routes)}. ${known}`,
          `${guess === undefined ? "" : `${guess} `}Pass one of those page names, or a hostname one of those routes matches.${startHint}${serviceHint}`,
        );
      return error(
        `No route of ${plan.name} matches ${hostname}. Declared route hostnames: ${routeHostnames(plan.routes)}. ${known}`,
        `Pass a hostname one of those routes matches, or add a route for it and run \`lando start\`.${startHint}${serviceHint}`,
      );
    }
    case "unpublished":
      return error(
        `Route ${routeHostnames(failure.routes)} of ${plan.name} matches ${hostname} but the router is not serving it. ${known}`,
        "Run `lando start`, then check the route with `lando info`.",
      );
    case "inactive":
      return error(
        `Route ${failure.route.hostname} matches ${hostname}, but service ${failure.route.service} is not running. ${known}`,
        `Run \`lando start\`, then rerun \`lando open ${hostname}\`.`,
      );
    case "ambiguous": {
      const names = [...failure.routes.keys()];
      const owners = `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      return error(
        `${failure.url} is matched equally by routes of services ${owners} (${[...failure.routes.values()].join(", ")}). Lando cannot guarantee which service answers. ${known}`,
        "Give one route a more specific hostname or a longer path prefix.",
      );
    }
    default:
      return failure satisfies never;
  }
};

export const diagnoseBrowserRoute = (
  plan: AppPlanBase,
  target: OpenTarget,
  pathPrefix: string,
): OpenTargetUnresolvedError | undefined => {
  const { hostname } = target;
  const rewrite = browserRewrite(target, pathPrefix);
  if (rewrite === undefined) return undefined;
  const fields = { app: plan.name, services: knownServices(plan) };
  if (rewrite.part === "hostname") {
    return new OpenTargetUnresolvedError({
      ...fields,
      message: `Browsers cannot open ${hostname} as written: they reject it or read it as a different address.`,
      remediation: "Choose a canonical hostname, for example one whose last label is not a number.",
    });
  }
  return new OpenTargetUnresolvedError({
    ...fields,
    message: `Browsers normalize the route prefix ${pathPrefix} for ${hostname} to ${rewrite.pathname}.`,
    remediation: "Configure the route with a canonical path prefix that browsers do not rewrite.",
  });
};
