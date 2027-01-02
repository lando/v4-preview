import type { AppPlanBase, EndpointPlan, EndpointRef, ServicePlan, StartedService } from "@lando/sdk/schema";
import {
  SchemaKnownSecretsOnlyAnnotationId,
  isWildcardHostname,
  routeListenerPreference,
  selectHttpEndpoint,
} from "@lando/sdk/schema";
import { REDACTED, type Redactor } from "@lando/sdk/secrets";
import { Schema } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { effectiveRoutePath } from "./connection-url.ts";
import { activeHostHttpAddresses } from "./service-connections.ts";

export const OpenTargetSchema = Schema.Struct({
  service: Schema.String,
  hostname: Schema.String,
  scheme: Schema.Literals(["http", "https"]),
  // A URL with part of it masked opens nothing.
  url: Schema.String.annotate({ [SchemaKnownSecretsOnlyAnnotationId]: true }),
});
export type OpenTarget = typeof OpenTargetSchema.Type;
type SelectedOpenTarget = OpenTarget & { readonly routePath?: string };

export interface OpenTargetSelection {
  readonly service?: string;
  readonly all?: boolean;
}

/**
 * The listeners a service's default routes reach, chosen with the same rule the
 * planner binds routes with. An HTTP route prefers an HTTP listener; an HTTPS
 * route prefers an HTTPS listener only when the service holds a generated
 * certificate the router can verify. Without one both schemes reach the plain
 * primary or the single listener, so the union collapses to that listener.
 */
export const defaultHttpListeners = (
  endpoints: readonly EndpointPlan[],
  generatedCertificate: boolean,
): readonly EndpointRef[] => {
  const listeners = (["http", "https"] as const).flatMap((scheme) => {
    const listener = selectHttpEndpoint(
      endpoints,
      undefined,
      routeListenerPreference(scheme, generatedCertificate),
    );
    return listener.status === "selected" ? [listener.endpoint] : [];
  });
  return listeners.filter(
    (listener, index) =>
      listeners.findIndex(
        (other) => other.port === listener.port && other.transport === listener.transport,
      ) === index,
  );
};

/** Whether a concrete route reaches the listener a plain `lando open` uses for this service. */
export const hasDefaultRoute = (
  plan: AppPlanBase,
  service: Pick<ServicePlan, "name" | "endpoints" | "certs">,
): boolean => {
  const listeners = defaultHttpListeners(service.endpoints, service.certs !== undefined);
  return (
    routerEnabled(plan) &&
    plan.routes.some(
      (route) =>
        route.service === service.name &&
        !isWildcardHostname(route.hostname) &&
        listeners.some((listener) => listener.transport === "tcp" && listener.port === route.backend.port),
    )
  );
};

/** What a browser would do to a target's hostname or route prefix instead of opening it as written. */
export const browserRewrite = (
  { hostname, url }: Pick<OpenTarget, "hostname" | "url">,
  pathPrefix: string,
): { readonly part: "hostname" } | { readonly part: "prefix"; readonly pathname: string } | undefined => {
  const parsed = URL.parse(url);
  if (parsed?.hostname !== hostname) return { part: "hostname" };
  return parsed.pathname === effectiveRoutePath(pathPrefix)
    ? undefined
    : { part: "prefix", pathname: parsed.pathname };
};

/** Put a page's path under a resolved URL. `new URL(path, url)` would drop the route prefix. */
export const joinOpenPath = (url: string, path: string): string => {
  const { origin, pathname } = new URL(url);
  return new URL(`${origin}${pathname.replace(/\/+$/u, "")}/${path.replace(/^[/\\]+/u, "")}`).href;
};

const decodeUrl = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/giu, (bytes) => {
    try {
      return decodeURIComponent(bytes);
    } catch {
      return bytes;
    }
  });

/**
 * Whether a page's path holds a known secret, as written or in a URL it was joined into. The URL
 * parser re-encodes only some characters, and a form writes a space as `+`: spellings the redactor
 * does not look for.
 */
export const pathHoldsSecret = (redactor: Redactor, path: string, urls: readonly string[]): boolean => {
  const redact = redactor.redactKnown ?? redactor.redactString;
  const pages = [path, ...urls.map((url) => url.slice(new URL(url).origin.length))];
  return [...pages, ...pages.flatMap((page) => [page, page.replaceAll("+", " ")].map(decodeUrl))].some(
    (text) => redact(text) !== text,
  );
};

/** A URL to show in place of one whose path holds a known secret. */
export const hiddenPathUrl = (url: string): string => `${new URL(url).origin}/${REDACTED}`;

const preferHttps = (targets: readonly SelectedOpenTarget[]): readonly SelectedOpenTarget[] => {
  const target = targets.find((target) => target.scheme === "https") ?? targets[0];
  return target === undefined ? [] : [target];
};

export const resolveOpenTargets = (
  plan: Pick<AppPlanBase, "services">,
  selection: OpenTargetSelection,
  rows: readonly StartedService[],
): readonly SelectedOpenTarget[] => {
  const candidates = rows.flatMap((row) =>
    activeHostHttpAddresses(row).map((address) => ({
      source: address.via,
      endpoint: address.endpoint,
      pathPrefix: address.pathPrefix,
      target: {
        service: row.name,
        hostname: address.host,
        scheme: address.protocol,
        url: address.url,
        ...(address.via === "route" ? { routePath: address.pathPrefix } : {}),
      } satisfies SelectedOpenTarget,
    })),
  );
  const listeners = new Map(
    Object.values(plan.services).map((service) => [
      String(service.name),
      defaultHttpListeners(service.endpoints, service.certs !== undefined),
    ]),
  );
  const scoped = candidates.filter(({ target, endpoint }) => {
    if (selection.service !== undefined && target.service !== selection.service) return false;
    if (selection.all === true) return true;
    return (listeners.get(target.service) ?? []).some(
      (listener) => endpoint.port === listener.port && endpoint.transport === listener.transport,
    );
  });
  const routes = scoped.filter(({ source }) => source === "route");
  // HTTP and HTTPS observations of the same route remain one --all target.
  const distinct =
    routes.length === 0
      ? scoped
      : routes.filter(
          ({ target, pathPrefix }) =>
            target.scheme === "https" ||
            !routes.some(
              ({ target: other, pathPrefix: otherPathPrefix }) =>
                other.scheme === "https" &&
                other.service === target.service &&
                other.hostname === target.hostname &&
                effectiveRoutePath(otherPathPrefix) === effectiveRoutePath(pathPrefix),
            ),
        );
  if (selection.all === true) return distinct.map(({ target }) => target);
  for (const service of Object.values(plan.services)) {
    const selected = preferHttps(
      distinct.flatMap(({ target }) => (target.service === service.name ? [target] : [])),
    );
    if (selected.length > 0) return selected;
  }
  return [];
};
