import { effectiveRoutePath } from "@lando/engine/operations/connection-url";
import { activeHostHttpAddresses } from "@lando/engine/operations/service-connections";
import type { AppPlanBase, EndpointPlan, EndpointRef, StartedService } from "@lando/sdk/schema";
import { SchemaCallerTextAnnotationId, routeListenerPreference, selectHttpEndpoint } from "@lando/sdk/schema";
import { Schema } from "effect";

export const OpenTargetSchema = Schema.Struct({
  service: Schema.String,
  hostname: Schema.String,
  scheme: Schema.Literals(["http", "https"]),
  // `--path` is the caller's own text, and a URL with part of it masked opens nothing.
  url: Schema.String.annotate({ [SchemaCallerTextAnnotationId]: true }),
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
