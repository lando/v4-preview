import {
  type AppRouteOwner,
  type ProxyAuthority,
  type RoutePlan,
  isWildcardHostname,
  routeHostnameMatchSource,
} from "@lando/sdk/schema";
import { Option, Schema } from "effect";
import type { BackendTransportPlan } from "./backend-transport.ts";
import { entryPointsYaml } from "./entrypoints.ts";
import {
  HTTPS_UPGRADE_SERVICE,
  renderHttpsUpgradeMiddleware,
  renderHttpsUpgradeRouters,
} from "./https-upgrade.ts";
import { TRAEFIK_HTTPS_PORT, TRAEFIK_HTTP_PORT } from "./ports.ts";
import { renderRouteFileMetadata } from "./route-file-metadata.ts";
import { routeBackendUrl, routeMiddlewareConfig } from "./route-provider-config.ts";
import { quoteTraefikScalar, traefikMappingKeyText, traefikScalarText } from "./template-text.ts";

export const quoteRuleArgument = (value: string): string =>
  `"${value.toWellFormed().replace(/["\\\p{Cc}\uFEFF]/gu, (character) => {
    switch (character) {
      case '"':
        return '\\"';
      case "\\":
        return "\\\\";
      case "\n":
        return "\\n";
      case "\t":
        return "\\t";
      case "\r":
        return "\\r";
      default:
        return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
    }
  })}"`;

export const routeRule = (route: RoutePlan): string => {
  const host = isWildcardHostname(route.hostname)
    ? `HostRegexp(${quoteRuleArgument(routeHostnameMatchSource(route.hostname))})`
    : `Host(${quoteRuleArgument(route.hostname)})`;
  return route.pathPrefix === undefined
    ? host
    : `${host} && PathPrefix(${quoteRuleArgument(route.pathPrefix)})`;
};

const routeRuleScalar = (route: RoutePlan): string => quoteTraefikScalar(routeRule(route));

export const routeSchemes = (route: RoutePlan): ReadonlyArray<"http" | "https"> =>
  route.scheme === "both" ? ["http", "https"] : [route.scheme];

export interface AuthorityPorts {
  readonly http: number;
  readonly https: number;
}

export const DEFAULT_AUTHORITY_PORTS: AuthorityPorts = {
  http: TRAEFIK_HTTP_PORT,
  https: TRAEFIK_HTTPS_PORT,
};

const portFromUrl = (parsed: URL): number | undefined => {
  if (parsed.port !== "") {
    const port = Number(parsed.port);
    return Number.isSafeInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
  }
  if (parsed.protocol === "http:") return 80;
  if (parsed.protocol === "https:") return 443;
  return undefined;
};

export const authorityPortsFrom = (endpoints: ReadonlyArray<string>): AuthorityPorts => {
  const ports = { ...DEFAULT_AUTHORITY_PORTS };
  for (const endpoint of endpoints) {
    if (!URL.canParse(endpoint)) continue;
    const parsed = new URL(endpoint);
    const port = portFromUrl(parsed);
    if (port === undefined) continue;
    if (parsed.protocol === "http:") ports.http = port;
    if (parsed.protocol === "https:") ports.https = port;
  }
  return ports;
};

export const authoritiesFor = (
  routes: ReadonlyArray<RoutePlan>,
  ports: AuthorityPorts,
): ReadonlyArray<ProxyAuthority> =>
  routes.flatMap((route) =>
    routeSchemes(route).map((scheme) => ({
      scheme,
      hostname: route.hostname,
      port: ports[scheme],
    })),
  );

const hostnameFromRule = (rule: string): string | undefined => {
  const match = /^(Host|HostRegexp)\(("(?:\\.|[^"\\])*")\)(?: && |$)/.exec(rule);
  if (match?.[2] === undefined) return undefined;
  let argument: unknown;
  try {
    argument = JSON.parse(match[2]);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  if (typeof argument !== "string") return undefined;
  if (match[1] === "Host") return argument;
  if (!argument.startsWith("^") || !argument.endsWith("$")) return undefined;
  return argument.slice(1, -1).replaceAll("[a-z0-9-]+", "*").replace(/\\(.)/g, "$1");
};

const PersistedRouters = Schema.Struct({
  http: Schema.optionalKey(
    Schema.Struct({
      routers: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            rule: Schema.optionalKey(Schema.String),
            entryPoints: Schema.optionalKey(Schema.Array(Schema.String)),
            service: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    }),
  ),
});

export const persistedAuthorities = (
  content: string,
  ports: AuthorityPorts,
): ReadonlyArray<ProxyAuthority> => {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(content);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return [];
    throw error;
  }
  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(PersistedRouters)(parsed));
  const routers = decoded?.http?.routers;
  if (routers === undefined) return [];
  const authorities: ProxyAuthority[] = [];
  for (const router of Object.values(routers)) {
    if (router.rule === undefined || router.service === HTTPS_UPGRADE_SERVICE) continue;
    const hostname = hostnameFromRule(router.rule);
    if (hostname === undefined) continue;
    const scheme = router.entryPoints?.some((entryPoint) => entryPoint.includes("websecure"))
      ? "https"
      : "http";
    authorities.push({ scheme, hostname, port: ports[scheme] });
  }
  return authorities;
};

export interface TraefikTlsFiles {
  readonly certFile: string;
  readonly keyFile: string;
}

export const routeNamespace = (owner: AppRouteOwner): string =>
  `route-${owner.ownerKey}-${encodeURIComponent(String(owner.id))}-`;

type MiddlewareValue = string | boolean | readonly string[] | { readonly [key: string]: MiddlewareValue };

// Preserve the compact flow representation used in persisted route files.
const middlewareYaml = (value: MiddlewareValue): string => {
  if (typeof value === "string") return quoteTraefikScalar(value);
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(quoteTraefikScalar).join(",")}]`;
  return `{${Object.entries(value)
    .map(([key, child]: [string, MiddlewareValue]) => {
      const text = traefikMappingKeyText(key, "", "flow");
      const separator = text.startsWith("? ") ? ": " : ":";
      return `${text}${separator}${middlewareYaml(child)}`;
    })
    .join(",")}}`;
};

export const renderTraefikDynamicConfig = (
  routes: ReadonlyArray<RoutePlan>,
  owner: AppRouteOwner,
  tlsFiles?: TraefikTlsFiles,
  backendTransports?: BackendTransportPlan,
): string => {
  const namespace = routeNamespace(owner);
  const routers = routes.flatMap((route, index) =>
    routeSchemes(route).flatMap((scheme) => [
      `    ${traefikMappingKeyText(`${namespace}${index}-${scheme}`, "    ")}:`,
      `      rule: ${routeRuleScalar(route)}`,
      `      entryPoints: ${entryPointsYaml(scheme)}`,
      `      priority: ${route.priority}`,
      `      service: ${traefikScalarText(`${namespace}${index}`)}`,
      ...(scheme === "https" ? ["      tls: {}"] : []),
      ...((route.filters?.length ?? 0) === 0
        ? []
        : [
            "      middlewares:",
            ...(route.filters ?? []).map(
              (filter, filterIndex) =>
                `        - ${quoteTraefikScalar(`${namespace}${index}-f${filterIndex}-${filter.kind}`)}`,
            ),
          ]),
    ]),
  );
  const services = routes.flatMap((route, index) => {
    const reference = backendTransports?.references[index];
    return [
      `    ${traefikMappingKeyText(`${namespace}${index}`, "    ")}:`,
      "      loadBalancer:",
      // The browser's Host, including its port, must reach the backend so PHP and
      // the application see the public authority.
      "        passHostHeader: true",
      ...(reference === undefined
        ? []
        : [`        serversTransport: ${quoteTraefikScalar(`${reference}@file`)}`]),
      "        servers:",
      `          - url: ${traefikScalarText(routeBackendUrl(route, owner.id))}`,
    ];
  });
  const serversTransports =
    backendTransports === undefined || backendTransports.transports.length === 0
      ? []
      : [
          "  serversTransports:",
          ...backendTransports.transports.flatMap((transport) => [
            `    ${traefikMappingKeyText(transport.name, "    ")}:`,
            `      serverName: ${quoteTraefikScalar(transport.config.serverName)}`,
            "      rootCAs:",
            // Inline public root PEM; the watched dynamic directory already reaches
            // Traefik, so no key mount or separate CA mount is needed.
            ...transport.config.rootCAs.map((root) => `        - ${quoteTraefikScalar(root)}`),
            "      insecureSkipVerify: false",
          ]),
        ];
  const upgradeRouters = renderHttpsUpgradeRouters(routes, namespace, routeRuleScalar);
  const middlewares = [
    ...routes.flatMap((route, index) =>
      (route.filters ?? []).flatMap((filter, filterIndex) => {
        return [
          `    ${traefikMappingKeyText(`${namespace}${index}-f${filterIndex}-${filter.kind}`, "    ", "quoted")}: ${middlewareYaml(routeMiddlewareConfig(filter))}`,
        ];
      }),
    ),
    ...renderHttpsUpgradeMiddleware(routes, namespace),
  ];
  const tls =
    tlsFiles === undefined
      ? []
      : [
          "tls:",
          "  certificates:",
          `    - certFile: ${traefikScalarText(tlsFiles.certFile)}`,
          `      keyFile: ${traefikScalarText(tlsFiles.keyFile)}`,
        ];
  return [
    renderRouteFileMetadata(owner.id),
    "http:",
    "  routers:",
    ...routers,
    ...upgradeRouters,
    "  services:",
    ...services,
    ...(middlewares.length === 0 ? [] : ["  middlewares:", ...middlewares]),
    ...serversTransports,
    ...tls,
    "",
  ].join("\n");
};

export const renderTraefikDefaultTlsConfig = (files: TraefikTlsFiles): string =>
  [
    "tls:",
    "  stores:",
    "    default:",
    "      defaultCertificate:",
    `        certFile: ${traefikScalarText(files.certFile)}`,
    `        keyFile: ${traefikScalarText(files.keyFile)}`,
    "",
  ].join("\n");
