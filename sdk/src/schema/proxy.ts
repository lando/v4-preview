import { Schema } from "effect";

import { withDefaultKey } from "./default-key.ts";
import { DomainName, RouteHostname, domainWithoutNumericLastLabel } from "./hostname.ts";
import { RoutePlan } from "./networking.ts";
import { AppId, PortNumber } from "./primitives.ts";
import { SHA256_HEX_PATTERN, patternString } from "./string-forms.ts";
import { type ValidationIssue, validationIssue } from "./validation-issue.ts";

// ============================================================================
// Proxy service contracts
// Proxy and routing schemas.
// ============================================================================

/** Shared host-router candidate order; engine config and Traefik use the same policy. */
export const DEFAULT_ROUTER_HTTP_PORTS = [80, 8080, 8000, 8888, 8008, 18080, 28080, 38080] as const;
export const DEFAULT_ROUTER_HTTPS_PORTS = [443, 8443, 4443, 4433, 4444, 444, 18443, 28443, 38443] as const;

export const ROUTER_LAST_RESORT_HTTP_PORT = 38080;
export const ROUTER_LAST_RESORT_HTTPS_PORT = 38443;

/**
 * Checks whether an HTTP/HTTPS host-port pair can work together, filling unset
 * ports with their defaults (80 and 443). Equal ports are reported on `equalPortsKey`.
 */
export const routerPortPairIssues = (
  pair: {
    readonly httpPort?: number | undefined;
    readonly httpsPort?: number | undefined;
  },
  equalPortsKey: "httpPort" | "httpsPort" = "httpsPort",
): ReadonlyArray<ValidationIssue> => {
  const httpPort = pair.httpPort ?? DEFAULT_ROUTER_HTTP_PORTS[0];
  const httpsPort = pair.httpsPort ?? DEFAULT_ROUTER_HTTPS_PORTS[0];
  const issues: ValidationIssue[] = [];
  if (httpPort === DEFAULT_ROUTER_HTTPS_PORTS[0]) {
    issues.push(
      validationIssue(
        ["router", "httpPort"],
        "router.httpPort cannot be 443: inside app networks the router always serves HTTPS (router.httpsPort) there.",
        "Choose a port other than 443 for router.httpPort.",
      ),
    );
  }
  if (httpsPort === DEFAULT_ROUTER_HTTP_PORTS[0]) {
    issues.push(
      validationIssue(
        ["router", "httpsPort"],
        "router.httpsPort cannot be 80: inside app networks the router always serves plain HTTP (router.httpPort) there.",
        "Choose a port other than 80 for router.httpsPort.",
      ),
    );
  }
  if (httpPort === httpsPort && issues.length === 0) {
    issues.push(
      validationIssue(
        ["router", equalPortsKey],
        `router.httpPort and router.httpsPort cannot both be ${httpPort}.`,
        "Choose distinct ports for router.httpPort and router.httpsPort.",
      ),
    );
  }
  return issues;
};

export const RouterPortPair = Schema.Struct({ httpPort: PortNumber, httpsPort: PortNumber });
export type RouterPortPair = typeof RouterPortPair.Type;

export const RouterFallbackReason = Schema.Literals(["occupied", "permission-denied", "unknown", "retained"]);
export type RouterFallbackReason = typeof RouterFallbackReason.Type;

export const RouterPortMode = Schema.Literals(["direct", "fallback", "needs-helper", "helper"]);
export type RouterPortMode = typeof RouterPortMode.Type;

export const RouterSchemeSelection = Schema.Struct({
  port: PortNumber.annotateKey({ description: "Selected externally visible host port." }),
  preferredPort: PortNumber.annotateKey({ description: "First-choice host port for this scheme." }),
  fallbackReason: Schema.optionalKey(RouterFallbackReason).annotateKey({
    description: "Reason the selected port differs from the preferred port; absent when they match.",
  }),
  refusedBy: Schema.optionalKey(Schema.Literals(["host", "engine"])).annotateKey({
    description: "Source of the preferred port refusal, when known.",
  }),
});
export type RouterSchemeSelection = typeof RouterSchemeSelection.Type;

export const RouterPortSelection = Schema.Struct({
  mode: RouterPortMode.annotateKey({ description: "How the router selected its public ports." }),
  bindAddress: Schema.String.annotateKey({ description: "Host bind address used for port selection." }),
  http: RouterSchemeSelection.annotateKey({ description: "Recorded HTTP port selection." }),
  https: RouterSchemeSelection.annotateKey({ description: "Recorded HTTPS port selection." }),
});
export type RouterPortSelection = typeof RouterPortSelection.Type;

// ==== App route ownership (rename-stable key for durable router artifacts)

/**
 * Rename-stable owner of one app's durable router artifacts.
 *
 * `id` is the current app identity (may change on rename); `ownerKey` is the
 * lowercase SHA-256 ownership key derived from the canonical app root via
 * {@link appIdentityKey} / {@link planAppIdentity}, and is the only key the
 * router uses to replace or withdraw that app's routes and certificates.
 */
export const AppRouteOwner = Schema.Struct({
  id: AppId.annotate({
    description: "Current application identity associated with these routes.",
  }),
  ownerKey: patternString(SHA256_HEX_PATTERN, {
    message: "Expected a lowercase SHA-256 hex digest.",
    toJsonSchema: () => ({ pattern: SHA256_HEX_PATTERN.source }),
  }).annotate({
    description: "Rename-stable ownership key derived from the canonical app root.",
  }),
}).annotate({
  identifier: "AppRouteOwner",
  title: "App Route Owner",
  description: "Rename-stable owner of durable router artifacts for one application.",
});
export type AppRouteOwner = typeof AppRouteOwner.Type;

export const ProxyCapabilities = Schema.Struct({
  wildcardHostnames: Schema.Boolean.annotateKey({
    description: "Whether wildcard Host rules are supported.",
  }),
  tls: Schema.Boolean.annotateKey({
    description: "Whether HTTPS route intent is supported.",
  }),
  pathPrefixes: Schema.Boolean.annotateKey({
    description: "Whether path-prefix route matching is supported.",
  }),
});
export type ProxyCapabilities = typeof ProxyCapabilities.Type;

const bindAddress = Schema.optionalKey(Schema.String).annotate({
  description: "Host address the shared router binds to.",
});

/** Router settings an app may state for itself; `InstallationRouterConfig` adds the ones only this machine sets. */
export const RouterConfig = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the shared host router is enabled.",
  }),
  httpPort: Schema.optionalKey(PortNumber).annotate({
    description: "Preferred host HTTP port for the shared router.",
  }),
  httpsPort: Schema.optionalKey(PortNumber).annotate({
    description: "Preferred host HTTPS port for the shared router.",
  }),
  httpFallbacks: Schema.optionalKey(Schema.Array(PortNumber)).annotate({
    description: "Ordered fallback host HTTP ports when the preferred port is unavailable.",
  }),
  httpsFallbacks: Schema.optionalKey(Schema.Array(PortNumber)).annotate({
    description: "Ordered fallback host HTTPS ports when the preferred port is unavailable.",
  }),
}).annotate({ identifier: "RouterConfig", title: "Router Config" });
export type RouterConfig = typeof RouterConfig.Type;

export const InstallationRouterConfig = Schema.Struct({
  ...RouterConfig.fields,
  defaultDomain: DomainName.pipe(
    Schema.check(domainWithoutNumericLastLabel),
    withDefaultKey("lndo.site", {
      description:
        "Plain DNS domain used when routes omit a custom domain (global router.defaultDomain), without a scheme, port, path, or wildcard; its last label cannot be a number.",
    }),
  ),
  bindAddress,
  portHelper: Schema.Boolean.pipe(
    withDefaultKey(true, {
      description: "Allow Lando to install and activate the host port helper for HTTP and HTTPS.",
    }),
  ),
}).annotate({ identifier: "InstallationRouterConfig", title: "Installation Router Config" });
export type InstallationRouterConfig = typeof InstallationRouterConfig.Type;

export const ProxyConfig = Schema.Struct({
  defaultDomain: DomainName.pipe(Schema.check(domainWithoutNumericLastLabel)).annotateKey({
    description:
      "Plain DNS domain used when routes omit a custom domain, without a scheme, port, path, or wildcard; its last label cannot be a number.",
  }),
  router: Schema.optionalKey(Schema.Struct({ ...RouterConfig.fields, bindAddress })).annotate({
    description: "Shared host-router bind address and port policy.",
  }),
  portHelper: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether installation policy allows the host router's port helper. Defaults to true.",
  }),
  routerPin: Schema.optionalKey(
    Schema.Struct({
      httpPort: Schema.optionalKey(PortNumber).annotate({
        description: "Pinned host HTTP port the running router must already hold.",
      }),
      httpsPort: Schema.optionalKey(PortNumber).annotate({
        description: "Pinned host HTTPS port the running router must already hold.",
      }),
    }).annotate({ identifier: "RouterPin", title: "Router Pin" }),
  ).annotate({
    description: "Persisted host-router ports that setup must reuse when the router is already running.",
  }),
});
export type ProxyConfig = typeof ProxyConfig.Type;

export const ProxyAuthority = Schema.Struct({
  scheme: Schema.Literals(["http", "https"]).annotateKey({
    description: "Externally visible authority scheme.",
  }),
  hostname: RouteHostname.annotateKey({
    description: "Externally visible authority hostname.",
  }),
  port: PortNumber,
});
export type ProxyAuthority = typeof ProxyAuthority.Type;

export const RouteEvidence = Schema.Struct({
  previewPortsStable: Schema.optionalKey(Schema.Literal(true)).annotateKey({
    description: "Startup can reuse these authorities under the requested preview configuration.",
  }),
  configuredAuthorities: Schema.Array(ProxyAuthority).annotate({
    description: "Configured ingress authorities, independent of runtime evidence.",
  }),
  observation: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("unknown").annotate({
        description: "Live route publication could not be established.",
      }),
    }),
    Schema.Struct({
      status: Schema.Literal("missing").annotate({
        description: "Requested route publication is proven absent.",
      }),
    }),
    Schema.Struct({
      status: Schema.Literal("present").annotate({
        description: "Live router publication evidence is available.",
      }),
      publications: Schema.Array(
        Schema.Struct({
          route: RoutePlan.annotate({
            description: "Requested route whose owned rule and backend were observed.",
          }),
          authority: ProxyAuthority.annotate({
            description: "Observed ingress authority publishing this route.",
          }),
        }),
      ).annotate({ description: "Observed matches for requested routes and actual ingress authorities." }),
    }),
  ]).annotate({ description: "Read-only live evidence, never inferred from setup or apply success." }),
});
export type RouteEvidence = typeof RouteEvidence.Type;

export const ProxyApplyResult = Schema.Struct({
  app: AppId.annotateKey({
    description: "Current app id from the route owner whose durable route set was replaced.",
  }),
  appliedRoutes: Schema.Array(RoutePlan).annotateKey({
    description: "Complete route set accepted by the proxy.",
  }),
  authorities: Schema.Array(ProxyAuthority).annotateKey({
    description: "Externally visible authorities selected by the proxy.",
  }),
});
export type ProxyApplyResult = typeof ProxyApplyResult.Type;

export const ProxyStatus = Schema.Struct({
  state: Schema.Literals(["running", "stopped"]).annotateKey({
    description: "Current proxy ingress state.",
  }),
  ports: Schema.optionalKey(
    Schema.Struct({
      http: PortNumber.annotateKey({ description: "Host HTTP listen port." }),
      https: PortNumber.annotateKey({ description: "Host HTTPS listen port." }),
    }),
  ).annotate({
    description: "Host ports the running ingress listens on; absent when stopped or unavailable.",
  }),
  authorities: Schema.Array(ProxyAuthority).annotateKey({
    description: "Authorities currently exposed by the proxy.",
  }),
  configuredApps: Schema.Array(AppId).annotateKey({
    description: "Apps with durable route configuration.",
  }),
});
export type ProxyStatus = typeof ProxyStatus.Type;
