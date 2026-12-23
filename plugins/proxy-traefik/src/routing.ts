import {
  type AppRouteOwner,
  type ProxyAuthority,
  type RoutePlan,
  isWildcardHostname,
  routeHostnameMatchSource,
} from "@lando/sdk/schema";
import { doubleQuoteYamlScalar, quoteYamlScalar, yamlMappingKeyText, yamlScalarText } from "@lando/sdk/yaml";

import type { BackendTransportPlan } from "./backend-transport.ts";
import { TRAEFIK_HTTPS_PORT, TRAEFIK_HTTP_PORT } from "./ports.ts";
import { renderRouteFileMetadata } from "./route-file-metadata.ts";
import { routeBackendUrl, routeMiddlewareConfig } from "./route-provider-config.ts";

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

const hostnameFromRuleLine = (line: string): string | undefined => {
  const quoted = /rule:\s+("(?:\\.|[^"\\])*")/.exec(line)?.[1];
  if (quoted === undefined) return undefined;
  let rule: unknown;
  try {
    rule = JSON.parse(quoted);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  if (typeof rule !== "string") return undefined;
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

export const persistedAuthorities = (
  content: string,
  ports: AuthorityPorts,
): ReadonlyArray<ProxyAuthority> => {
  const lines = content.split("\n");
  return lines.flatMap((line, index) => {
    const hostname = hostnameFromRuleLine(line);
    if (hostname === undefined) return [];
    const entryPoint = lines
      .slice(index + 1, index + 5)
      .find((candidate) => candidate.includes("entryPoints:"));
    const scheme = entryPoint?.includes("websecure") === true ? "https" : "http";
    return [{ scheme, hostname, port: ports[scheme] }];
  });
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
  if (typeof value === "string") return doubleQuoteYamlScalar(value);
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(doubleQuoteYamlScalar).join(",")}]`;
  return `{${Object.entries(value)
    .map(([key, child]: [string, MiddlewareValue]) => {
      const text = yamlMappingKeyText(key, "", "flow");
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
      `    ${yamlMappingKeyText(`${namespace}${index}-${scheme}`, "    ")}:`,
      `      rule: ${doubleQuoteYamlScalar(routeRule(route))}`,
      `      entryPoints: [${scheme === "https" ? "websecure" : "web"}]`,
      `      priority: ${route.priority}`,
      `      service: ${yamlScalarText(`${namespace}${index}`)}`,
      ...(scheme === "https" ? ["      tls: {}"] : []),
      ...((route.filters?.length ?? 0) === 0
        ? []
        : [
            "      middlewares:",
            ...(route.filters ?? []).map(
              (filter, filterIndex) =>
                `        - ${quoteYamlScalar(`${namespace}${index}-f${filterIndex}-${filter.kind}`)}`,
            ),
          ]),
    ]),
  );
  const services = routes.flatMap((route, index) => {
    const reference = backendTransports?.references[index];
    return [
      `    ${yamlMappingKeyText(`${namespace}${index}`, "    ")}:`,
      "      loadBalancer:",
      // The browser's Host, including its port, must reach the backend so PHP and
      // the application see the public authority.
      "        passHostHeader: true",
      ...(reference === undefined
        ? []
        : [`        serversTransport: ${quoteYamlScalar(`${reference}@file`)}`]),
      "        servers:",
      `          - url: ${yamlScalarText(routeBackendUrl(route, owner.id))}`,
    ];
  });
  const serversTransports =
    backendTransports === undefined || backendTransports.transports.length === 0
      ? []
      : [
          "  serversTransports:",
          ...backendTransports.transports.flatMap((transport) => [
            `    ${yamlMappingKeyText(transport.name, "    ")}:`,
            `      serverName: ${quoteYamlScalar(transport.config.serverName)}`,
            "      rootCAs:",
            // Inline public root PEM; the watched dynamic directory already reaches
            // Traefik, so no key mount or separate CA mount is needed.
            ...transport.config.rootCAs.map((root) => `        - ${quoteYamlScalar(root)}`),
            "      insecureSkipVerify: false",
          ]),
        ];
  const middlewares = routes.flatMap((route, index) =>
    (route.filters ?? []).flatMap((filter, filterIndex) => {
      return [
        `    ${yamlMappingKeyText(`${namespace}${index}-f${filterIndex}-${filter.kind}`, "    ", "quoted")}: ${middlewareYaml(routeMiddlewareConfig(filter))}`,
      ];
    }),
  );
  const tls =
    tlsFiles === undefined
      ? []
      : [
          "tls:",
          "  certificates:",
          `    - certFile: ${yamlScalarText(tlsFiles.certFile)}`,
          `      keyFile: ${yamlScalarText(tlsFiles.keyFile)}`,
        ];
  return [
    renderRouteFileMetadata(owner.id),
    "http:",
    "  routers:",
    ...routers,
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
    `        certFile: ${yamlScalarText(files.certFile)}`,
    `        keyFile: ${yamlScalarText(files.keyFile)}`,
    "",
  ].join("\n");
