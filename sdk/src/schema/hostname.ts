import { Schema } from "effect";

// ============================================================================
// Concrete route hostnames, DNS domains, host-alias names, certificate names,
// and request path prefixes
// ============================================================================

export const ROUTE_HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9*](?:[A-Za-z0-9*-]{0,61}[A-Za-z0-9*])?(?:\.[A-Za-z0-9*](?:[A-Za-z0-9*-]{0,61}[A-Za-z0-9*])?)*(?![\s\S])/u;
export const DOMAIN_NAME_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?![\s\S])/u;
const HOST_ALIAS_LABEL = "[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?";
export const HOST_ALIAS_NAME_PATTERN = new RegExp(
  `^(?=.{1,253}$)${HOST_ALIAS_LABEL}(?:\\.${HOST_ALIAS_LABEL})*(?![\\s\\S])`,
  "u",
);
const CERTIFICATE_DNS_PATTERN = new RegExp(
  `^(?=.{1,253}$)(?:\\*\\.)?${HOST_ALIAS_LABEL}(?:\\.${HOST_ALIAS_LABEL})*(?![\\s\\S])`,
  "u",
);
export const ROUTE_PATH_PREFIX_PATTERN = /^\/[^\s?#]*(?![\s\S])/u;

const IPV4_LITERAL_PATTERN = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/u;

const isIpv4Literal = (value: string): boolean =>
  IPV4_LITERAL_PATTERN.test(value) && value.split(".").every((part) => Number(part) <= 255);

const NUMERIC_LAST_LABEL_PATTERN = /^(?:[0-9]+|0[xX][0-9A-Fa-f]*)$/u;

const isIpv6Literal = (value: string): boolean => {
  if (!value.includes(":") || !/^[A-Fa-f0-9:.]+(?![\s\S])/u.test(value)) {
    return false;
  }
  try {
    return new URL(`http://[${value}]/`).hostname.length > 2;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
};

const isCertificateName = (value: string): boolean =>
  CERTIFICATE_DNS_PATTERN.test(value) || isIpv4Literal(value) || isIpv6Literal(value);

// X.509 permits a wildcard only as the whole leftmost label of a name with at least two labels
// after it, so `*.localhost` is not a valid certificate identity even though CertificateName
// keeps historical records carrying it decodable.
const isX509CertificateName = (value: string): boolean =>
  isCertificateName(value) && (!value.startsWith("*.") || value.slice(2).includes("."));

export const RouteHostname = Schema.String.check(
  Schema.isPattern(ROUTE_HOSTNAME_PATTERN, {
    message:
      "Expected a host pattern such as app.lndo.site or *.app.lndo.site, without a scheme, port, or path.",
  }),
).annotate({
  identifier: "RouteHostname",
  title: "Route Hostname",
  description:
    "Dot-separated host pattern of letters, digits, hyphens, and * wildcards, without empty labels or leading or trailing hyphens; at most 63 characters per label and 253 overall.",
});
export type RouteHostname = typeof RouteHostname.Type;

/** Whether a route hostname holds a wildcard, so it matches many request hosts and names no URL. */
export const isWildcardHostname = (hostname: string): boolean => hostname.includes("*");

export interface RouteHostnameUrlProblem {
  readonly message: string;
  readonly suggestion: string;
}

/**
 * Why no URL can carry a route hostname: its last label is a number, so browsers and other URL
 * parsers read the name as an IPv4 address and reject or rewrite it. A last label holding `*`
 * names no URL, and a canonical dotted-quad IPv4 literal is already an address, so both are exempt.
 * Planning policy, not plan shape: hostnames recorded in applied state stay readable.
 */
export const routeHostnameUrlProblem = (hostname: string): RouteHostnameUrlProblem | undefined => {
  const labels = hostname.split(".");
  const last = labels[labels.length - 1] ?? "";
  if (last.includes("*") || !NUMERIC_LAST_LABEL_PATTERN.test(last) || isIpv4Literal(hostname))
    return undefined;
  return {
    message: `Route hostname ${JSON.stringify(hostname)} has a last label that is read as a number, so browsers and other URL parsers treat the name as an IPv4 address and reject or rewrite it.`,
    suggestion:
      "Use a last label that is not a number, such as web.123.lndo.site or web-123.test, or a full IPv4 address such as 127.0.0.1.",
  };
};

// Check a suffix in a hostname, where a bare IPv4 address is no longer an exception.
export const domainWithoutNumericLastLabel = Schema.makeFilter(
  (domain: string) => routeHostnameUrlProblem(`x.${domain}`) === undefined,
  {
    message:
      "Expected a domain whose last label is not a number; browsers and other URL parsers read a numeric last label as an IPv4 address.",
  },
);

/**
 * Anchored regular-expression source a router loads for a wildcard route hostname.
 * Each `*` becomes `[a-z0-9-]+`; every other character is literal.
 */
export const routeHostnameMatchSource = (routeHostname: string): string =>
  `^${routeHostname
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, (character) => (character === "*" ? "[a-z0-9-]+" : `\\${character}`))}$`;

const WILDCARD_CHARACTER = /^[a-z0-9-]$/u;

/**
 * Whether a router selects `routeHostname` for a request whose host is `hostname`. Case-insensitive.
 * Each `*` takes one or more letters, digits, or hyphens and never a dot, so it stays inside one label.
 * Runs in time proportional to hostname length times pattern length; it builds no regular expression.
 */
export const hostnameMatchesRoute = (hostname: string, routeHostname: string): boolean => {
  const host = hostname.toLowerCase();
  const pattern = routeHostname.toLowerCase();
  if (!isWildcardHostname(pattern)) return host === pattern;
  // A position j means pattern[0..j) matched everything read so far.
  let positions = new Set([0]);
  for (const character of host) {
    const next = new Set<number>();
    for (const j of positions) {
      if (j > 0 && pattern[j - 1] === "*" && WILDCARD_CHARACTER.test(character)) next.add(j);
      const token = pattern[j];
      if (token === undefined) continue;
      if (token === "*" ? WILDCARD_CHARACTER.test(character) : token === character) next.add(j + 1);
    }
    if (next.size === 0) return false;
    positions = next;
  }
  return positions.has(pattern.length);
};

/**
 * Whether one request host can match both route hostnames, by the rules of `hostnameMatchesRoute`.
 * Runs in time proportional to the product of the pattern lengths; it builds no regular expression.
 */
export const hostnamePatternsOverlap = (left: string, right: string): boolean => {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (!isWildcardHostname(a)) return hostnameMatchesRoute(a, b);
  if (!isWildcardHostname(b)) return hostnameMatchesRoute(b, a);
  const width = b.length + 1;
  // Position [i, j] means some host matches a[0..i) and b[0..j).
  const seen = new Set([0]);
  // The tokens that can take the next character: the next one, or a `*` that keeps going.
  const steps = (pattern: string, position: number): readonly (readonly [string, number])[] => {
    const token = pattern[position];
    return [
      ...(token === undefined ? [] : [[token, position + 1] as const]),
      ...(position > 0 && pattern[position - 1] === "*" ? [["*", position] as const] : []),
    ];
  };
  const share = (x: string, y: string) =>
    x === y || (x === "*" && WILDCARD_CHARACTER.test(y)) || (y === "*" && WILDCARD_CHARACTER.test(x));
  // A Set visits entries added while it is iterated, so this walks every reachable position once.
  for (const position of seen) {
    const nextRight = steps(b, position % width);
    for (const [x, i] of steps(a, Math.floor(position / width)))
      for (const [y, j] of nextRight) if (share(x, y)) seen.add(i * width + j);
  }
  return seen.has(a.length * width + b.length);
};

export const DomainName = Schema.String.check(
  Schema.isPattern(DOMAIN_NAME_PATTERN, {
    message: "Expected a plain DNS domain such as lndo.site, without a scheme, port, path, or wildcard.",
  }),
).annotate({
  identifier: "DomainName",
  title: "Domain Name",
  description:
    "Plain DNS domain without a scheme, port, path, or wildcard; dot-separated labels of letters, digits, and hyphens, at most 63 characters per label and 253 overall, without leading or trailing hyphens.",
});
export type DomainName = typeof DomainName.Type;

export const HostAliasName = Schema.String.check(
  Schema.isPattern(HOST_ALIAS_NAME_PATTERN, {
    message:
      "Expected a host-alias name such as host.lando.internal or my_db, without a wildcard, scheme, port, path, whitespace, or trailing dot.",
  }),
).annotate({
  identifier: "HostAliasName",
  title: "Host Alias Name",
  description:
    "DNS-shaped name for /etc/hosts and Compose aliases: letters, digits, hyphens, and underscores; no wildcard, scheme, port, path, whitespace, or trailing dot; at most 63 characters per label and 253 overall, without leading or trailing hyphens.",
});
export type HostAliasName = typeof HostAliasName.Type;

export const CertificateName = Schema.String.check(
  Schema.makeFilter(isCertificateName, {
    message:
      "Expected a certificate name: an unbracketed IPv4/IPv6 literal, or a DNS name with an optional leftmost *. wildcard label (ASCII only).",
    toJsonSchema: () => ({
      anyOf: [
        { pattern: CERTIFICATE_DNS_PATTERN.source },
        { format: "ipv4" },
        { format: "ipv6", pattern: "^[A-Fa-f0-9:.]+(?![\\s\\S])" },
      ],
    }),
  }),
).annotate({
  identifier: "CertificateName",
  title: "Certificate Name",
  description:
    "Leaf certificate identity: an unbracketed IPv4 or IPv6 literal (no port or zone id), or a HostAliasName-grammar DNS name optionally prefixed by *. as the whole leftmost label. ASCII only; case-insensitive.",
});
export type CertificateName = typeof CertificateName.Type;

export const RoutePathPrefix = Schema.String.check(
  Schema.isPattern(ROUTE_PATH_PREFIX_PATTERN, {
    message: "Expected a path prefix beginning with /, without whitespace, a query string, or a fragment.",
  }),
).annotate({
  identifier: "RoutePathPrefix",
  title: "Route Path Prefix",
  description:
    "Request path prefix beginning with / and containing no whitespace, query string, or fragment.",
});
export type RoutePathPrefix = typeof RoutePathPrefix.Type;

/**
 * Map a route hostname to the certificate identity that covers it.
 *
 * Valid certificate names pass through, except wildcard names with fewer than
 * two labels after `*.` (`*.localhost`), which no X.509 certificate can carry.
 * When every `*` sits in the leftmost label only, the broader leftmost wildcard
 * SAN (`*.<rest>`) covers every host Traefik's `*` matcher can select when
 * `<rest>` has at least two labels. A `*` in any lower label, or a wildcard over
 * a single-label domain, cannot be covered and returns `undefined`.
 */
export const certificateNameForHostname = (hostname: string): CertificateName | undefined => {
  if (isX509CertificateName(hostname)) return hostname;
  if (!Schema.is(RouteHostname)(hostname)) return undefined;
  const candidate = `*.${hostname.split(".").slice(1).join(".")}`;
  return isX509CertificateName(candidate) ? candidate : undefined;
};
