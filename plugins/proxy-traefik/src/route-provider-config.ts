import { type AppRouteOwner, type RoutePlan, serviceInternalAlias } from "@lando/sdk/schema";

/** Shared authored provider config; Traefik omits false redirect permanence. */
export const routeMiddlewareConfig = (filter: NonNullable<RoutePlan["filters"]>[number]) => {
  switch (filter.kind) {
    case "stripPrefix":
      return { stripPrefix: { prefixes: [filter.prefix] } };
    case "addPrefix":
      return { addPrefix: { prefix: filter.prefix } };
    case "requestHeader":
      return { headers: { customRequestHeaders: { [filter.header]: filter.value } } };
    case "responseHeader":
      return { headers: { customResponseHeaders: { [filter.header]: filter.value } } };
    case "redirect":
      return {
        redirectRegex: {
          regex: "^.*$",
          replacement: filter.to,
          ...(filter.permanent === undefined ? {} : { permanent: filter.permanent }),
        },
      };
    default:
      throw new TypeError(`Unsupported route filter: ${filter satisfies never}`);
  }
};

export const routeBackendUrl = (route: RoutePlan, owner: AppRouteOwner): string => {
  const host =
    route.backend.host ?? serviceInternalAlias(route.backend.service, { slug: owner.id, kind: owner.kind });
  const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${route.backend.protocol}://${authority}:${route.backend.port}`;
};
