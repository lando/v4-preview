import {
  ConfigLintRule,
  type LandofileShape,
  type ServiceConfig,
  type ValidationIssuePath,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import type { PlannerIssue } from "./resolved-validation.ts";

export const invalidServiceDnsNameReason = "invalid-service-dns-name";

export interface DnsNameClaim {
  readonly network: string;
  readonly name: string;
  readonly service: string;
  readonly path: ValidationIssuePath;
  /** Service keys and derived names are concrete even when a field inside the service is blocked. */
  readonly concrete: boolean;
  /** True when the name is authored, so the reserved `lando-<app>--<service>` shape applies. */
  readonly authored: boolean;
}

/**
 * Every DNS name a service claims: its key, any `hostnames:`, network aliases,
 * and the derived `<service>.<slug>.internal` names.
 */
export const dnsNameClaims = (input: {
  readonly services: Readonly<Record<string, ServiceConfig>> | undefined;
  readonly appSlug?: string | undefined;
}): ReadonlyArray<DnsNameClaim> => {
  const claims: DnsNameClaim[] = [];
  for (const [name, service] of Object.entries(input.services ?? {})) {
    const servicePath: ValidationIssuePath = ["services", name];
    claims.push({
      network: "default",
      name,
      service: name,
      path: servicePath,
      concrete: true,
      authored: true,
    });
    if (input.appSlug !== undefined)
      claims.push({
        network: "default",
        name: `${name}.${input.appSlug}.internal`,
        service: name,
        path: servicePath,
        concrete: true,
        authored: false,
      });
    for (const [index, hostname] of (service.hostnames ?? []).entries())
      claims.push({
        network: "default",
        name: hostname,
        service: name,
        path: [...servicePath, "hostnames", index],
        concrete: false,
        authored: true,
      });
    const networks =
      service.from === undefined
        ? service.networks
        : Object.hasOwn(input.services ?? {}, service.from)
          ? input.services?.[service.from]?.networks
          : undefined;
    for (const [network, attachment] of Object.entries(networks ?? {})) {
      const path: ValidationIssuePath = [...servicePath, "networks", network];
      if (network !== "default" && input.appSlug !== undefined)
        claims.push({
          network,
          name: `${name}.${input.appSlug}.internal`,
          service: name,
          path,
          concrete: true,
          authored: false,
        });
      for (const [index, alias] of (service.from === undefined ? (attachment.aliases ?? []) : []).entries())
        claims.push({
          network,
          name: alias,
          service: name,
          path: [...path, "aliases", index],
          concrete: false,
          authored: true,
        });
    }
  }
  return claims;
};

/** The names the planned services claim, app-feature clones included. */
export const plannedDnsNameClaims = (
  drafts: ReadonlyArray<{
    readonly name: string;
    readonly draft: { readonly normalizedConfig: ServiceConfig };
  }>,
  appSlug: string,
): ReadonlyArray<DnsNameClaim> =>
  dnsNameClaims({
    services: Object.fromEntries(drafts.map((entry) => [entry.name, entry.draft.normalizedConfig])),
    appSlug,
  });

/**
 * Every DNS name a service answers to must be its own: service keys, `hostnames:`, network aliases,
 * and the derived `<service>.<slug>.internal` and container names share one namespace per network,
 * compared case-insensitively.
 */
export const dnsNameIssues = (input: {
  readonly landofile: LandofileShape;
  readonly isBlocked: (path: ValidationIssuePath) => boolean;
  readonly isLoadBlocked?: (path: ValidationIssuePath) => boolean;
  readonly isDeferredAncestor?: (path: ValidationIssuePath) => boolean;
  readonly appSlug: string | undefined;
  readonly nativeSlug?: string | undefined;
}): ReadonlyArray<PlannerIssue> => {
  const { landofile, isBlocked } = input;
  const issues: PlannerIssue[] = [];
  const dnsNamespaces = new Map<string, Map<string, string>>();
  const dnsCollisionSites = new Set<string>();
  const containerNames = new Map<string, string>();
  for (const name of Object.keys(landofile.services ?? {})) {
    const internal = input.appSlug === undefined ? undefined : `${name}.${input.appSlug}.internal`;
    if (internal !== undefined && internal.length > 253)
      issues.push({
        path: ["services", name],
        rule: ConfigLintRule.LandofileDnsName,
        reason: invalidServiceDnsNameReason,
        message: `Service key ${JSON.stringify(name)} makes its internal DNS name exceed 253 characters.`,
        suggestion:
          "Shorten the service key or app name so the full internal name fits within 253 characters.",
      });
  }
  for (const claim of dnsNameClaims({ services: landofile.services, appSlug: input.appSlug })) {
    if (claim.network !== "default" && input.isLoadBlocked?.(["networks", claim.network])) continue;
    if (claim.concrete) {
      // A service key is known even when its body is not, unlike attachment membership.
      if (
        claim.path.length > 2 &&
        (input.isLoadBlocked?.(claim.path) || input.isDeferredAncestor?.(claim.path))
      )
        continue;
    } else if (isBlocked(claim.path)) continue;
    if (claim.authored && !claim.name.includes(".") && /^lando-.*--/iu.test(claim.name)) {
      issues.push({
        path: claim.path,
        rule: ConfigLintRule.LandofileDnsName,
        message: `DNS name ${claim.name} uses the lando-<app>--<service> shape reserved for Lando's container names.`,
        suggestion:
          "Rename this service or DNS alias to a name that does not start with lando- and contain --.",
      });
    }
    if (claim.network !== "default" && !Object.hasOwn(landofile.networks ?? {}, claim.network)) continue;
    const names = dnsNamespaces.get(claim.network) ?? new Map<string, string>();
    dnsNamespaces.set(claim.network, names);
    const other = names.get(claim.name.toLowerCase());
    if (other !== undefined && other !== claim.service) {
      const site = JSON.stringify([claim.network, claim.path]);
      if (!dnsCollisionSites.has(site)) {
        dnsCollisionSites.add(site);
        issues.push({
          path: claim.path,
          rule: ConfigLintRule.LandofileDnsName,
          message: `DNS name ${claim.name} is already claimed by service ${other} on network ${claim.network}.`,
          suggestion:
            "Rename one of the services or its DNS aliases so each name identifies one service on this network.",
        });
      }
    } else names.set(claim.name.toLowerCase(), claim.service);
  }
  const nativeSlug = input.nativeSlug ?? input.appSlug;
  if (nativeSlug !== undefined) {
    for (const [name] of Object.entries(landofile.services ?? {})) {
      const containerName = landoServiceContainerName(nativeSlug, name);
      const other = containerNames.get(containerName);
      if (other === undefined) containerNames.set(containerName, name);
      else
        issues.push({
          path: ["services", name],
          rule: ConfigLintRule.LandofileDnsName,
          message: `Services ${other} and ${name} would share the container name ${containerName}.`,
          suggestion: "Rename one of the services.",
        });
    }
  }
  return issues;
};
