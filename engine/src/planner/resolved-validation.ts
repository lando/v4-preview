import type { LandofileProvenance } from "@lando/landofile/provenance";
import { type NormalizedRoute, normalizeRoute } from "@lando/landofile/route-normalize";
import { getLandofileValueSource, pathHasPrefix } from "@lando/landofile/validation";
import type { ConfigExpressionError } from "@lando/sdk/errors";
import {
  type ConfigLintRuleId,
  DomainName,
  HostAliasName,
  LANDO_SHARED_CROSS_APP_NETWORK,
  type LandofileShape,
  RouteHostname,
  type RouteInput,
  ServiceName,
  type ValidationIssue,
  type ValidationIssuePath,
  isLandoScopedSharedNetworkName,
  landoAuthoredNetworkName,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { secretDefinitionIssues } from "./authored-secret-files.ts";
import { dnsNameIssues } from "./dns-name-validation.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import { appNetworkName } from "./naming.ts";
import { resolvedProbeIssues } from "./resolved-probe-issues.ts";
import { httpsAlternative, httpsRouteCoverageGap } from "./route-coverage.ts";

export type PlannerIssue = ValidationIssue & { readonly rule: ConfigLintRuleId };

export const expressionPlannerIssue = (error: ConfigExpressionError): PlannerIssue => ({
  rule: "landofile.expression",
  path: error.path,
  message: error.message,
  suggestion: error.remediation,
  ...(error.source === undefined ? {} : { source: error.source }),
});

export const attributePlannerIssue = (
  provenance: LandofileProvenance | undefined,
  issue: PlannerIssue,
): PlannerIssue => {
  // A producer that already knows the physical source (for example a service type's project
  // file) is more specific than the Landofile value origin for the issue's destination path.
  if (issue.source !== undefined || issue.path[0] === "pluginEndpoints") return issue;
  const source = getLandofileValueSource(provenance, issue.path);
  return { ...issue, ...(source === undefined ? {} : { source }) };
};

/** Validate authored fields only after every available planner scope has materialized. */
export const validateResolvedLandofile = (input: {
  readonly landofile: LandofileShape;
  readonly provenance?: LandofileProvenance | undefined;
  readonly landofilePath: string;
  readonly blocked?: readonly ValidationIssuePath[] | undefined;
  readonly loadBlocked?: readonly ValidationIssuePath[] | undefined;
  readonly appSlug?: string;
  readonly nativeSlug?: string;
}) => {
  const { landofile, blocked } = input;
  const issues: PlannerIssue[] = [];
  const networkIssue = (path: ValidationIssuePath, message: string, suggestion: string) => {
    if (!isBlocked(path)) issues.push({ path, rule: "landofile.network", message, suggestion });
  };
  const routes = new Map<string, ReadonlyArray<NormalizedRoute> | undefined>();
  const isLoadBlocked = (path: ValidationIssuePath) => pathIsBlocked(input.loadBlocked, path);
  // Compare paths, not their containing entry, so a deferred route field doesn't hide siblings.
  const isBlocked = (path: ValidationIssuePath) => isLoadBlocked(path) || pathIsBlocked(blocked, path);
  const isDeferredAncestor = (path: ValidationIssuePath) =>
    blocked?.some((site) => pathHasPrefix(path, site)) ?? false;
  // Certificate coverage depends only on the hostname and scheme, so another failing or unresolved field doesn't hide it.
  const certificateCoverageIssue = (
    entry: RouteInput,
    result: ReturnType<typeof normalizeRoute>,
    path: ValidationIssuePath,
  ): PlannerIssue | undefined => {
    const shorthand = typeof entry === "string";
    const hostnamePath = shorthand ? path : [...path, "hostname"];
    if (isBlocked(hostnamePath) || (!shorthand && isBlocked([...path, "scheme"]))) return undefined;
    const route = shorthand ? (Result.isSuccess(result) ? result.success : undefined) : entry;
    if (route === undefined || !Schema.is(RouteHostname)(route.hostname)) return undefined;
    const gap = httpsRouteCoverageGap(route.hostname, route.scheme);
    if (gap === undefined) return undefined;
    return {
      path: hostnamePath,
      rule: "landofile.route",
      message: gap.message,
      suggestion: `${httpsAlternative(gap)}, or keep this pattern ${shorthand ? "in the object form " : ""}with scheme: http.`,
    };
  };
  const checkRoutes = (entries: readonly RouteInput[] | undefined, prefix: ValidationIssuePath) => {
    const normalized: NormalizedRoute[] = [];
    for (const [index, entry] of (entries ?? []).entries()) {
      const path = [...prefix, index];
      if (isLoadBlocked(path) || isDeferredAncestor(path)) continue;
      const source = getLandofileValueSource(input.provenance, path);
      const result = normalizeRoute(entry, {
        path,
        file: source?.file ?? input.landofilePath,
        ...(source === undefined ? {} : { provenance: source }),
      });
      const coverage = certificateCoverageIssue(entry, result, path);
      if (coverage !== undefined) issues.push(coverage);
      // A blocked value still holds expression text; report only the fields that were evaluated.
      if (Result.isFailure(result)) {
        for (const issue of result.failure)
          if (!isBlocked(issue.path)) issues.push({ ...issue, rule: "landofile.route" });
      } else if (coverage === undefined && !isBlocked(path)) normalized.push(result.success);
    }
    return normalized;
  };
  for (const { path, message, suggestion } of secretDefinitionIssues(landofile.secrets))
    if (!isBlocked(path) && !isDeferredAncestor(path))
      issues.push({ rule: "landofile.secret", path, message, suggestion });
  const nativeSlug = input.nativeSlug ?? input.appSlug;
  const bridgeName = nativeSlug === undefined ? undefined : appNetworkName(nativeSlug);
  for (const [key, network] of Object.entries(landofile.networks ?? {})) {
    const path = ["networks", key];
    // A blocked network entry is treated as declared for membership and skipped here.
    if (isLoadBlocked(path)) continue;
    if (key === "default")
      networkIssue(
        path,
        "Lando owns the default app network.",
        "Declare a separately keyed network and list it on the services that should join it.",
      );
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(key))
      networkIssue(
        path,
        `Invalid network key ${JSON.stringify(key)}.`,
        "Start network keys with a letter or digit and use only letters, digits, underscores, dots, and hyphens.",
      );
    if (blocked !== undefined && isBlocked([...path, "external"])) continue;
    if (network.external === true && network.driver !== undefined)
      networkIssue(
        [...path, "driver"],
        "External networks cannot declare a driver.",
        "Remove driver; the existing network owns its driver configuration.",
      );
    if (network.external !== true && network.name !== undefined)
      networkIssue(
        [...path, "name"],
        "App-owned networks cannot declare a physical name.",
        "Lando names the networks it creates. To join a network that already exists, set external: true.",
      );
    const name = network.name ?? key;
    if (
      network.external === true &&
      nativeSlug !== undefined &&
      name.startsWith(landoAuthoredNetworkName(nativeSlug, ""))
    )
      networkIssue(
        path,
        `External network ${name} uses a name Lando generates for this app's own networks.`,
        "Remove external and name to let Lando manage this network, or join a network another project owns by its own name.",
      );
    if (
      network.external === true &&
      (name === bridgeName || name === LANDO_SHARED_CROSS_APP_NETWORK || isLandoScopedSharedNetworkName(name))
    )
      networkIssue(
        path,
        `External network ${name} is already a Lando app or shared network.`,
        "Remove this declaration; services already join Lando's app and shared networks.",
      );
  }
  const joined = new Set(
    blocked === undefined && input.loadBlocked === undefined
      ? Object.values(landofile.services ?? {}).flatMap((service) => Object.keys(service.networks ?? {}))
      : Object.entries(landofile.services ?? {}).flatMap(([name, service]) =>
          Object.keys(service.networks ?? {}).filter((key) => {
            const path = ["services", name, "networks", key];
            return !isLoadBlocked(path) && !isDeferredAncestor(path);
          }),
        ),
  );
  const physicalNames = new Map<string, string>();
  for (const [key, network] of Object.entries(landofile.networks ?? {})) {
    if (!joined.has(key) || nativeSlug === undefined || isLoadBlocked(["networks", key])) continue;
    if (
      blocked !== undefined &&
      (isBlocked(["networks", key, "external"]) ||
        (network.external === true && isBlocked(["networks", key, "name"])))
    )
      continue;
    const name =
      network.external === true ? (network.name ?? key) : landoAuthoredNetworkName(nativeSlug, key);
    const other = physicalNames.get(name);
    if (other !== undefined)
      networkIssue(
        ["networks", key],
        `Networks ${other} and ${key} both resolve to network ${name}.`,
        "Give each external network its own name, or join one network entry from every service that needs it.",
      );
    else physicalNames.set(name, key);
  }
  issues.push(
    ...dnsNameIssues({
      landofile,
      isBlocked,
      isLoadBlocked,
      isDeferredAncestor,
      appSlug: input.appSlug,
      nativeSlug,
    }),
  );
  for (const [name, service] of Object.entries(landofile.services ?? {})) {
    for (const hostname of Object.keys(service.extra_hosts ?? {})) {
      const path = ["services", name, "extra_hosts", hostname];
      if (isBlocked(path) || hostname.includes("{{")) continue;
      if (!Schema.is(HostAliasName)(hostname))
        issues.push({
          path,
          rule: "landofile.hostname",
          message: `Invalid host alias ${JSON.stringify(hostname)}.`,
          suggestion:
            "Use labels of at most 63 letters, digits, hyphens, or underscores, with no leading or trailing hyphen and at most 253 characters total; omit wildcards, schemes, ports, paths, whitespace, and trailing dots.",
        });
    }
    for (const key of Object.keys(service.networks ?? {})) {
      if (
        key !== "default" &&
        !Object.hasOwn(landofile.networks ?? {}, key) &&
        !isLoadBlocked(["networks", key]) &&
        !isDeferredAncestor(["networks", key])
      )
        networkIssue(
          ["services", name, "networks", key],
          `Service ${name} joins undeclared network ${key}.`,
          `Declare ${key} under top-level networks:, or remove the service attachment.`,
        );
    }
    const proxy = isLoadBlocked(["proxy", name]) ? undefined : landofile.proxy?.[ServiceName.make(name)];
    if (service.from !== undefined && proxy !== undefined && proxy.length > 0)
      issues.push({
        rule: "landofile.route",
        reason: "derived-service.route",
        path: ["proxy", name],
        message: "A derived service does not publish routes.",
        suggestion: "Remove the proxy entry or target an ordinary service instead.",
      });
    const serviceRoutes = checkRoutes(service.routes, ["services", name, "routes"]);
    const proxyRoutes = checkRoutes(proxy, ["proxy", name]);
    routes.set(
      name,
      service.routes === undefined && proxy === undefined ? undefined : [...serviceRoutes, ...proxyRoutes],
    );
    for (const [index, hostname] of (service.hostnames ?? []).entries()) {
      const path = ["services", name, "hostnames", index];
      if (isBlocked(path)) continue;
      if (Result.isFailure(Schema.decodeUnknownResult(DomainName)(hostname))) {
        issues.push({
          path,
          rule: "landofile.hostname",
          message: `Invalid hostname ${JSON.stringify(hostname)}.`,
          suggestion:
            "Use a DNS hostname with letters, digits, and hyphens in each label, such as app.lndo.site; do not include a scheme, port, path, or wildcard.",
        });
      }
    }
    issues.push(
      ...resolvedProbeIssues({
        service: name,
        config: service,
        provenance: input.provenance,
        scope: { hasDeferredSites: blocked !== undefined, isBlocked, isLoadBlocked },
      }),
    );
  }
  // Proxy entries need validation even when no service with that name was declared.
  for (const [name, entries] of Object.entries(landofile.proxy ?? {})) {
    if (routes.has(name) || isLoadBlocked(["proxy", name])) continue;
    const normalized = checkRoutes(entries, ["proxy", name]);
    routes.set(name, normalized);
    for (const route of normalized) {
      issues.push({
        rule: "landofile.route",
        path: route.source?.path ?? ["proxy", name],
        message: `Proxy route ${route.hostname} targets undeclared service ${name}.`,
        suggestion: `Declare service ${name} under services:, or change proxy.${name} to an existing service name.`,
      });
    }
  }
  return { routes, issues: issues.map((issue) => attributePlannerIssue(input.provenance, issue)) };
};
