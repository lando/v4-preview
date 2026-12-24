import { listenerDiagnostic } from "@lando/container-runtime/listener-diagnostic";
import { expectedTcpListener } from "@lando/container-runtime/listener-observation";
import { trustRemediation } from "@lando/http-client/transport-failure";
import type {
  AppPlanBase,
  EndpointRef,
  ListenerObservation,
  ServiceName,
  ServicePlan,
} from "@lando/sdk/schema";
import type { ScanEndpoint, ScanFailureCause, ScanVerdict } from "@lando/sdk/services";
import { DEFAULT_ROUTER_DOMAIN } from "../planner/naming.ts";
import { routerMarkerCause } from "../subsystems/scanner/classify.ts";

export interface ScanTargetUrl {
  readonly service: ServiceName;
  readonly url: string;
  readonly endpoint?: EndpointRef;
  /** Whether the URL is a published port or a router route; a route never names the service listener. */
  readonly via?: "publication" | "route";
  /** Why Lando cannot request this address, so the check settles without a probe. */
  readonly problem?: string;
}

export interface ScanOutcome {
  readonly verdict: ScanVerdict;
  readonly cause?: ScanFailureCause;
  /** The caller redacts these diagnostics before publishing them. */
  readonly detail: string;
  readonly finding?: string;
  readonly remediation?: string;
  readonly listener?: ListenerObservation;
}

export interface SelectedScanTarget extends ScanTargetUrl {
  /** The redacted check id the result carries. */
  readonly id: string;
  /** The task-tree child key: the check id, suffixed only when redaction makes two ids equal. */
  readonly key: string;
  readonly label: string;
}

/** The id a URL check carries in results and `--only`, redacted like every other check field. */
export const scanCheckId = (
  target: Pick<ScanTargetUrl, "service" | "url">,
  redact: (value: string) => string,
): string => redact(`http:${target.service}:${target.url}`);

// Use address text so an unparseable HTTP URL still gets a diagnostic.
export const selectScanTargets = (
  urls: ReadonlyArray<ScanTargetUrl>,
  plan: Pick<AppPlanBase, "services">,
): ReadonlyArray<ScanTargetUrl> =>
  urls.filter(
    (target) =>
      (target.url.startsWith("http://") || target.url.startsWith("https://")) &&
      plan.services[target.service]?.scanner?.enabled !== false,
  );

export const keyScanTargets = (
  targets: ReadonlyArray<ScanTargetUrl>,
  redact: (value: string) => string,
): ReadonlyArray<SelectedScanTarget> => {
  const seen = new Map<string, number>();
  return targets.map((target) => {
    const id = scanCheckId(target, redact);
    const occurrence = (seen.get(id) ?? 0) + 1;
    seen.set(id, occurrence);
    return {
      ...target,
      id,
      key: occurrence === 1 ? id : `${id}-${occurrence}`,
      label: `${target.service} ${target.url}`,
    };
  });
};

const UNREQUESTABLE_URL_REMEDIATION = "Edit the route hostname so Lando can request the URL a browser opens.";

/** True only for a name that ends in `.<domain>`; a bare domain is not under itself. */
const underDomain = (hostname: string, domain: string): boolean =>
  hostname.toLowerCase().endsWith(`.${domain.toLowerCase()}`);

const dnsRemediation = (hostname: string, defaultDomain: string): string => {
  const underDefault = underDomain(hostname, defaultDomain);
  if (underDomain(hostname, DEFAULT_ROUTER_DOMAIN))
    return `${DEFAULT_ROUTER_DOMAIN} relies on public DNS, which fails when this machine is offline or its resolver drops loopback answers (DNS-rebinding protection). Add a local DNS rule (dnsmasq or your OS resolver) that resolves *.${DEFAULT_ROUTER_DOMAIN} to 127.0.0.1, or a hosts entry for ${hostname}${underDefault ? "; `lando doctor` checks the default router domain" : ""}.`;
  if (underDefault)
    return `Lando does not configure DNS for ${defaultDomain}. Add a local DNS rule for *.${defaultDomain} (or hosts entries) that resolves ${hostname} to 127.0.0.1; \`lando doctor\` checks it.`;
  return `Add a hosts-file entry or local DNS rule that resolves ${hostname} to 127.0.0.1.`;
};

const proxyRemediation = (hostname: string, trustKind: ScanEndpoint["trustKind"]): string => {
  if (trustKind === undefined)
    return `Lando could not reach ${hostname} through its network path. Check outboundProxy / NO_PROXY, or allow the host through your firewall.`;
  return trustRemediation(trustKind);
};

const tlsRemediation = (hostname: string, trustKind: ScanEndpoint["trustKind"]): string => {
  switch (trustKind) {
    case "missing-custom-ca":
      // The issuer is not necessarily Lando's root, so name the CA first and point at Lando's only
      // when Lando issued the leaf.
      return `${trustRemediation(trustKind)} If Lando issued this certificate, run \`lando setup\` to trust Lando's local CA.`;
    case "certificate-invalid":
    case "tls-interception":
    case "proxy-authentication":
    case "proxy-tunnel-refused":
    case "blocked-endpoint":
      return trustRemediation(trustKind);
    case undefined:
      return `TLS negotiation with ${hostname} failed. Check that the service serves HTTPS on this port and that no proxy is intercepting the connection.`;
  }
};

const routeConnectionRemediation = (hostname: string): string =>
  `The connection to the Lando router for ${hostname} failed. Check that the name resolves to this machine, that the router is running (\`lando doctor\` reports it), and that no outbound proxy intercepts it (NO_PROXY).`;

const hostnameOf = (url: string): string => URL.parse(url)?.hostname ?? url;

const targetsExpectedListener = (target: ScanTargetUrl, service: ServicePlan | undefined): boolean =>
  service !== undefined &&
  target.endpoint !== undefined &&
  target.endpoint.transport === "tcp" &&
  target.endpoint.port === expectedTcpListener(service)?.port;

/**
 * An unmarked gateway status from the router says nothing about the service until its listener is
 * read: a missing or loopback-only listener is the likely cause.
 */
const routeGateway = (target: ScanTargetUrl, endpoint: ScanEndpoint, reported: boolean): boolean =>
  target.via === "route" &&
  reported &&
  endpoint.verdict === "service-error" &&
  endpoint.routerMarker === undefined &&
  (endpoint.statusCode === 502 || endpoint.statusCode === 504);

const scanCause = (endpoint: ScanEndpoint): ScanFailureCause | undefined =>
  endpoint.verdict === "lando-error"
    ? (endpoint.cause ?? routerMarkerCause(endpoint.routerMarker))
    : undefined;

export const needsListenerEvidence = (input: {
  readonly target: ScanTargetUrl;
  readonly endpoint: ScanEndpoint;
  readonly reported: boolean;
  readonly service: ServicePlan | undefined;
}): boolean => {
  const { target, endpoint, reported, service } = input;
  if (!targetsExpectedListener(target, service)) return false;
  if (routeGateway(target, endpoint, reported)) return true;
  const cause: ScanEndpoint["cause"] = scanCause(endpoint);
  switch (cause) {
    case undefined:
      return (
        endpoint.trustKind !== "blocked-endpoint" &&
        endpoint.verdict === "lando-error" &&
        endpoint.routerMarker === undefined &&
        !endpoint.reachable &&
        reported
      );
    case "timeout":
    case "upstream":
      return true;
    case "connection":
      return target.via !== "route";
    case "dns":
    case "proxy":
    case "tls":
    case "no-route":
      return false;
  }
};

const listenerRemedy = (
  evidence: ListenerObservation | undefined,
  service: ServicePlan | undefined,
): { readonly finding?: string; readonly remediation?: string } => {
  if (evidence === undefined || service === undefined) return {};
  const diagnostic = listenerDiagnostic(evidence, service, "scan");
  return {
    finding: diagnostic.finding,
    remediation: `${diagnostic.action}${diagnostic.authority === undefined ? "" : ` ${diagnostic.authority}`}`,
  };
};

export const planScanOutcome = (input: {
  readonly target: ScanTargetUrl;
  readonly endpoint: ScanEndpoint;
  readonly reported: boolean;
  readonly service: ServicePlan | undefined;
  readonly evidence: ListenerObservation | undefined;
  readonly defaultDomain: string;
}): ScanOutcome => {
  const { target, endpoint, reported, service, evidence, defaultDomain } = input;
  const reattributed =
    targetsExpectedListener(target, service) &&
    routeGateway(target, endpoint, reported) &&
    evidence !== undefined &&
    (evidence.state === "not-listening" || evidence.state === "loopback-only");
  const verdict: ScanVerdict = reattributed ? "lando-error" : endpoint.verdict;
  const cause = reattributed ? "upstream" : scanCause(endpoint);
  const listener = verdict === "lando-error" ? evidence : undefined;
  const { finding, remediation: listenerAction } = listenerRemedy(listener, service);
  const detail =
    verdict === "expected" && endpoint.detail !== undefined
      ? endpoint.detail
      : reattributed
        ? `HTTP ${endpoint.statusCode} from the router`
        : endpoint.routerMarker === "no-route"
          ? "no route matched this hostname"
          : endpoint.routerMarker === "upstream-unreachable"
            ? `the router could not reach ${target.service}`
            : (endpoint.detail ?? "no response reported");
  const remediation = ((): string | undefined => {
    if (verdict !== "lando-error") return undefined;
    if (target.problem !== undefined) return UNREQUESTABLE_URL_REMEDIATION;
    const hostname = hostnameOf(target.url);
    switch (cause) {
      case "dns":
        return dnsRemediation(hostname, defaultDomain);
      case "tls":
        return tlsRemediation(hostname, endpoint.trustKind);
      case "proxy":
        return proxyRemediation(hostname, endpoint.trustKind);
      case "no-route":
        return undefined;
      case "connection":
        return target.via === "route" ? routeConnectionRemediation(hostname) : listenerAction;
      case "timeout":
      case "upstream":
        return listenerAction;
      case undefined:
        // A blocked path names no cause but still has its own network-path advice.
        return endpoint.trustKind === undefined
          ? listenerAction
          : proxyRemediation(hostname, endpoint.trustKind);
    }
  })();
  return {
    verdict,
    detail,
    ...(cause === undefined ? {} : { cause }),
    ...(finding === undefined ? {} : { finding }),
    ...(remediation === undefined ? {} : { remediation }),
    ...(listener === undefined ? {} : { listener }),
  };
};
