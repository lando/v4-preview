/**
 * Canonical pure outbound network-trust resolver.
 *
 * This is the single source of truth for proxy precedence, `NO_PROXY` matching,
 * and Bun `fetch` proxy/CA application used by every Lando-owned egress path
 * (the Effect HTTP client, Downloader, and setup preflight).
 *
 * The module is intentionally PURE: string/URL/config logic only, no `node:fs`,
 * no `Effect`. CA certificates are referenced by PATH in the resolved PLAN
 * (`resolveNetworkTrustPlan`); reading those paths into PEM strings is an IO
 * concern that lives in the consuming runtime (core). A consumer reads the PEMs
 * and assembles the applied {@link ResolvedNetworkTrust} object, which
 * {@link fetchInitForNetwork} turns into a Bun `fetch` init.
 */

import type { OutboundProxyConfig, OutboundRedirectsConfig, TlsConfig } from "../schema/config.ts";
import { matchesIpPattern } from "./ip-match.ts";

export { type IpAddressClass, classifyIpLiteral, isLexicalLoopbackHost } from "./ip-match.ts";
export { parseProxyUrl, proxyUrlWithHost } from "./proxy-url.ts";

/** Already-resolved, already-loaded outbound network trust applied to a fetch. */
export interface ResolvedNetworkTrust {
  readonly proxy: {
    readonly http?: string;
    readonly https?: string;
    readonly noProxy: ReadonlyArray<string>;
  };
  /** Custom CA certificates as PEM strings (already read from disk). */
  readonly caPems: ReadonlyArray<string>;
  /**
   * Whether the host default trust store is merged in (`tls.ca.trustHost`).
   * When `true`, `fetchInitForNetwork` prepends the injected host root PEMs so
   * both default roots and custom CAs are trusted. When `false`, only the custom
   * CAs apply (an empty list fails closed and trusts nothing).
   */
  readonly trustHost: boolean;
  /** Redirect target policy; absent means no private-network redirect hosts are allowed. */
  readonly redirects?: {
    readonly allowPrivateHosts: ReadonlyArray<string>;
  };
}

/**
 * A resolved trust PLAN: proxy precedence and `NO_PROXY` are fully decided, but
 * CA certificates are still referenced by path. Reading the paths is the
 * consumer's IO step; the result becomes a {@link ResolvedNetworkTrust}.
 */
export interface NetworkTrustPlan {
  readonly proxy: {
    readonly http?: string;
    readonly https?: string;
    readonly noProxy: ReadonlyArray<string>;
  };
  /** CA certificate file paths (config first, then env), to be read by the consumer. */
  readonly caCertPaths: ReadonlyArray<string>;
  /** Whether the host trust store should also be trusted (`tls.ca.trustHost`). */
  readonly trustHost: boolean;
  /** Redirect target policy (`outboundRedirects`). */
  readonly redirects?: {
    readonly allowPrivateHosts: ReadonlyArray<string>;
  };
}

/** The global config settings that decide outbound network trust; a whole `GlobalConfig` fits. */
export interface NetworkTrustConfigInput {
  readonly tls?: TlsConfig | undefined;
  readonly outboundProxy?: OutboundProxyConfig | undefined;
  readonly outboundRedirects?: OutboundRedirectsConfig | undefined;
}

/** Raised when an environment variable that adds trusted CA certificates cannot be used. */
export class NetworkTrustResolutionError extends Error {
  readonly _tag = "NetworkTrustResolutionError";
  readonly remediation: string;
  constructor(message: string, options: { readonly remediation: string; readonly cause?: unknown }) {
    super(message, "cause" in options ? { cause: options.cause } : {});
    this.remediation = options.remediation;
    this.name = "NetworkTrustResolutionError";
  }
}

/** Lexical loopback always bypasses; other hosts require an explicit NO_PROXY match, never DNS. */
export const shouldBypassProxy = (url: string, noProxy: ReadonlyArray<string>): boolean => {
  const parsedUrl = new URL(url);
  const host = parsedUrl.hostname.toLowerCase();
  if (host === "localhost" || matchesIpPattern(host, "127.0.0.0/8") || matchesIpPattern(host, "::1"))
    return true;
  const port = parsedUrl.port || (parsedUrl.protocol === "https:" ? "443" : "80");
  const hostWithPort = `${host}:${port}`;
  return noProxy.some((raw) => {
    const pattern = raw.trim().toLowerCase();
    if (pattern === "") return false;
    if (pattern === "*") return true;
    if (pattern === hostWithPort) return true;
    if (pattern.includes(":") || pattern.includes("/") || /^[\d.]+$/u.test(pattern)) {
      return matchesIpPattern(host, pattern);
    }
    if (pattern === host) return true;
    if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
    if (pattern.startsWith(".")) return host.endsWith(pattern);
    return host.endsWith(`.${pattern}`);
  });
};

/**
 * Build the Bun `fetch` init (proxy + `tls.ca`) for a URL under resolved trust,
 * always with an explicit proxy decision. Bun's `proxy: false` suppresses
 * ambient HTTP_PROXY/HTTPS_PROXY/ALL_PROXY; selected proxies disable Bun's own NO_PROXY parsing.
 *
 * Bun's `tls.ca` replaces the default trust store, so `systemCaPems` (the host's
 * default root PEMs, read by the consumer) are merged in when `trust.trustHost`
 * is enabled. The resulting `tls.ca` is omitted only when the fetch would trust
 * exactly the default store (`trustHost` with no custom CAs); every other case
 * sets an explicit list so trust is never silently widened.
 */
export const fetchInitForNetwork = (
  url: string,
  trust: ResolvedNetworkTrust,
  systemCaPems: ReadonlyArray<string>,
): BunFetchRequestInit => {
  const parsedUrl = new URL(url);
  const bypassProxy = shouldBypassProxy(url, trust.proxy.noProxy);
  let proxyCandidate: string | undefined;
  if (!bypassProxy) {
    if (parsedUrl.protocol === "https:") proxyCandidate = trust.proxy.https;
    else if (parsedUrl.protocol === "http:") proxyCandidate = trust.proxy.http;
  }
  const proxy = typeof proxyCandidate === "string" && proxyCandidate.length > 0 ? proxyCandidate : undefined;
  const customCa = [...trust.caPems];
  const omitCa = trust.trustHost && customCa.length === 0;
  const ca = trust.trustHost ? [...systemCaPems, ...customCa] : customCa;
  return {
    proxy: proxy === undefined ? false : { url: proxy, respectNoProxy: false },
    ...(omitCa ? {} : { tls: { ca } }),
  };
};

const firstEnv = (env: NodeJS.ProcessEnv, names: ReadonlyArray<string>): string | undefined => {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
};

/** Which host variables supply the two proxy URLs before config overrides. */
export const proxyEnvironmentNames = (env: NodeJS.ProcessEnv) => ({
  http: ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].find((name) => env[name]),
  https: ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].find((name) => env[name]),
});

const splitNoProxy = (value: string | undefined): ReadonlyArray<string> =>
  value === undefined
    ? []
    : value
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

/** Whether `outboundProxy` in Lando config decides the proxy, so the environment does not. */
export const hasConfiguredProxy = (candidate: OutboundProxyConfig | undefined): boolean => {
  if (candidate === undefined) return false;
  return (
    candidate.http === null ||
    candidate.https === null ||
    (typeof candidate.http === "string" && candidate.http.length > 0) ||
    (typeof candidate.https === "string" && candidate.https.length > 0) ||
    (candidate.noProxy?.length ?? 0) > 0
  );
};

const CA_CERTS_VARIABLE = "LANDO_TLS_CA_CERTS";
const CA_CERTS_REMEDIATION = `Set ${CA_CERTS_VARIABLE} to a JSON array such as \`["/path/to/corp-root.pem"]\`, or set tls.ca.certs in the global config instead.`;

const envCaCertPaths = (env: NodeJS.ProcessEnv): ReadonlyArray<string> => {
  const raw = env[CA_CERTS_VARIABLE];
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new NetworkTrustResolutionError(
      `${CA_CERTS_VARIABLE} is not valid JSON; expected a JSON array of certificate paths.`,
      { remediation: CA_CERTS_REMEDIATION, cause },
    );
  }
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === "string")) {
    throw new NetworkTrustResolutionError(`${CA_CERTS_VARIABLE} must be a JSON array of certificate paths.`, {
      remediation: CA_CERTS_REMEDIATION,
    });
  }
  return parsed;
};

/**
 * Resolve a {@link NetworkTrustPlan} from global config and the environment.
 *
 * Proxy precedence: an explicit `outboundProxy` in config wins over the
 * `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` (and lowercase) environment variables.
 * In env mode each scheme falls back to `ALL_PROXY`/`all_proxy`.
 * A `null` config proxy value disables that proxy without falling back to env.
 * CA certificate paths are collected config-first then env (`LANDO_TLS_CA_CERTS`).
 *
 * Pure: returns paths, never reads files. The consumer reads the PEMs and builds
 * a {@link ResolvedNetworkTrust}.
 */
export const resolveNetworkTrustPlan = (
  config: NetworkTrustConfigInput,
  env: NodeJS.ProcessEnv = process.env,
): NetworkTrustPlan => {
  const { outboundProxy, outboundRedirects } = config;
  const ca = config.tls?.ca;
  const useConfigProxy = hasConfiguredProxy(outboundProxy);
  const names = useConfigProxy ? undefined : proxyEnvironmentNames(env);
  const http = useConfigProxy
    ? outboundProxy?.http === null
      ? undefined
      : outboundProxy?.http
    : names?.http === undefined
      ? undefined
      : env[names.http];
  const https = useConfigProxy
    ? outboundProxy?.https === null
      ? undefined
      : outboundProxy?.https
    : names?.https === undefined
      ? undefined
      : env[names.https];
  const noProxy = useConfigProxy
    ? (outboundProxy?.noProxy ?? [])
    : splitNoProxy(firstEnv(env, ["NO_PROXY", "no_proxy"]));

  const caCertPaths = [...(ca?.certs ?? []), ...envCaCertPaths(env)];

  return {
    proxy: {
      ...(http === undefined ? {} : { http }),
      ...(https === undefined ? {} : { https }),
      noProxy,
    },
    caCertPaths,
    trustHost: ca?.trustHost ?? true,
    redirects: { allowPrivateHosts: outboundRedirects?.allowPrivateHosts ?? [] },
  };
};

/**
 * The proxy variables Lando sets where its own choice may be overridden: the environment of a
 * service and the predefined build args of an image build. Each variable is spelled in both cases,
 * because curl reads only `http_proxy`, apt and wget only lowercase, and other tools only uppercase.
 * A variable the author already set, in either case, stays the author's alone, and an authored
 * `ALL_PROXY` keeps both proxy URLs.
 */
export const proxyVariables = (
  proxy: NetworkTrustPlan["proxy"],
  authored: Iterable<string>,
): Readonly<Record<string, string>> => {
  const taken = new Set([...authored].map((name) => name.toLowerCase()));
  const free = (name: string): boolean => !taken.has(name);
  const variables: Record<string, string> = {};
  const set = (name: string, value: string): void => {
    variables[name.toUpperCase()] = value;
    variables[name] = value;
  };
  if (proxy.http !== undefined && free("http_proxy") && free("all_proxy")) set("http_proxy", proxy.http);
  if (proxy.https !== undefined && free("https_proxy") && free("all_proxy")) set("https_proxy", proxy.https);
  if (free("no_proxy")) set("no_proxy", proxy.noProxy.join(","));
  return variables;
};
