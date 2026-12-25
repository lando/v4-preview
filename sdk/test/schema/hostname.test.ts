import { expect, test } from "bun:test";
import { parseRouteHostname, parseRoutePathPrefix, parseRouteShorthand } from "@lando/sdk/landofile";
import {
  CertificateName,
  DomainName,
  HostAliasName,
  RouteHostname,
  RoutePathPrefix,
  RoutePlan,
  ServiceName,
  certificateNameForHostname,
  getJsonSchemaWithDeprecations,
  hostnameMatchesRoute,
  hostnamePatternsOverlap,
  isWildcardHostname,
  routeHostnameMatchSource,
  routeHostnameUrlProblem,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const longestHostname = [63, 63, 63, 61].map((length) => "a".repeat(length)).join(".");

const routeFixture = (hostname: string, scheme: "http" | "https" | "both" = "https") =>
  ({
    hostname,
    scheme,
    service: ServiceName.make("web"),
    backend: { service: ServiceName.make("web"), protocol: "http", port: 80 },
  }) as const;

test.each([
  "localhost",
  "lndo.site",
  "APP-1.lando.test",
  "a".repeat(63),
  longestHostname,
  "*.site",
  "*-app.site",
  "api*.app.lndo.site",
])("accepts and round-trips concrete host pattern %s", (hostname) => {
  // Given
  const route = routeFixture(hostname, "https");
  // When
  const decoded = Schema.decodeUnknownSync(RoutePlan)(route);
  // Then
  expect(Schema.encodeSync(RoutePlan)(decoded).hostname).toBe(hostname);
  expect(parseRouteHostname(hostname)).toEqual(Result.succeed(hostname));
  expect(parseRouteShorthand(`${hostname}:8080/api`)).toEqual(
    Result.succeed({ hostname, endpoint: 8080, pathPrefix: "/api" }),
  );
});

test.each(["wild.*.site", "a**b.*x*.site"])(
  "decodes deep-wildcard host pattern %s on every RoutePlan scheme so applied plans stay readable",
  (hostname) => {
    for (const scheme of ["http", "https", "both"] as const)
      expect(Schema.decodeUnknownSync(RoutePlan)(routeFixture(hostname, scheme)).hostname).toBe(hostname);
    expect(parseRouteHostname(hostname)).toEqual(Result.succeed(hostname));
  },
);

test.each([
  ["app.test", false],
  ["127.0.0.1", false],
  ["*.app.test", true],
  ["a*b.test", true],
  ["x.*.test", true],
] as const)("classifies hostname %s as wildcard: %s", (hostname, expected) => {
  expect(isWildcardHostname(hostname)).toBe(expected);
});

test.each([
  ["*.app.lndo.site", "docs.app.lndo.site", true],
  ["*.app.lndo.site", "Docs.App.lndo.site", true],
  ["*.app.lndo.site", "app.lndo.site", false],
  ["*.app.lndo.site", "a.b.app.lndo.site", false],
  ["*.app.lndo.site", "my_site.app.lndo.site", false],
  ["*.app.lndo.site", "docsxappxlndoxsite", false],
  ["*-app.lndo.site", "foo-app.lndo.site", true],
  ["*-app.lndo.site", "-app.lndo.site", false],
  ["api*.app.lndo.site", "api2.app.lndo.site", true],
  ["api*.app.lndo.site", "api.app.lndo.site", false],
  ["wild.*.app.lndo.site", "wild.x.app.lndo.site", true],
  ["wild.*.app.lndo.site", "wild.app.lndo.site", false],
  ["wild.*.app.lndo.site", "wild.x.y.app.lndo.site", false],
  ["*.*.lndo.site", "a.b.lndo.site", true],
  ["*.*.lndo.site", "a.lndo.site", false],
  ["a*b*c.lndo.site", "axbyc.lndo.site", true],
  ["a*b*c.lndo.site", "abc.lndo.site", false],
  ["app.lndo.site", "APP.lndo.site", true],
  ["app.lndo.site", "xapp.lndo.site", false],
] as const)("route hostname %s matches %s: %s", (pattern, hostname, expected) => {
  expect(hostnameMatchesRoute(hostname, pattern)).toBe(expected);
});

function* stringsUpTo(alphabet: string, length: number, prefix = ""): Iterable<string> {
  yield prefix;
  if (length === 0) return;
  for (const character of alphabet) yield* stringsUpTo(alphabet, length - 1, prefix + character);
}

test("matches the router's expression for every admissible pattern up to 5 characters of ab*-. and every hostname up to 5 characters of ab-._", () => {
  // Given every admissible route hostname and every short request host over small alphabets
  const hostnames = [...stringsUpTo("ab-._", 5)];
  const patterns = [...stringsUpTo("ab*-.", 5)].filter(Schema.is(RouteHostname));
  // When Lando's matcher and the expression the router loads judge each pair
  const disagreements = patterns.flatMap((pattern) => {
    const expression = new RegExp(routeHostnameMatchSource(pattern), "u");
    return hostnames.flatMap((hostname) =>
      hostnameMatchesRoute(hostname, pattern) === expression.test(hostname) ? [] : [{ pattern, hostname }],
    );
  });
  // Then they agree on every pair
  expect(disagreements).toEqual([]);
}, 30_000);

test("rejects a long hostname against a many-wildcard near miss", () => {
  expect(hostnameMatchesRoute(`${"a".repeat(62)}b.x`, `${"*-".repeat(30)}a.x`)).toBe(false);
});

test.each([
  "",
  "a..site",
  "-a.site",
  "a-.site",
  "app.site\n",
  "a_b.site",
  "app.site:8080",
  "a".repeat(64),
  `${longestHostname}a`,
])("rejects invalid host patterns at every concrete boundary: %j", (hostname) => {
  // Given / When
  const decoded = Schema.decodeUnknownResult(RouteHostname)(hostname);
  // Then
  expect(Result.isFailure(decoded)).toBe(true);
  expect(Result.isFailure(parseRouteHostname(hostname))).toBe(true);
});

test.each(["a".repeat(64), `${longestHostname}a`])("rejects overlong shorthand hostnames: %s", (hostname) => {
  // Given / When
  const result = parseRouteShorthand(`${hostname}/api`);
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toMatch(/63|253/);
});

test.each(["lndo.site", "localhost", "lando.test", longestHostname])("accepts plain domain %s", (domain) => {
  // Given / When
  const decoded = Schema.decodeUnknownSync(DomainName)(domain);
  // Then
  expect(decoded).toBe(domain);
});

test.each([
  "*.site",
  "a*b.site",
  "https://site",
  "site:80",
  "site/path",
  "site\n",
  "a".repeat(64),
  `${longestHostname}a`,
])("rejects non-domain %j", (domain) => {
  // Given / When
  const decoded = Schema.decodeUnknownResult(DomainName)(domain);
  // Then
  expect(Result.isFailure(decoded)).toBe(true);
});

test.each(["host.lando.internal", "my_db", "API.example.test", "_db", "db_", "_"])(
  "accepts HostAliasName %s",
  (name) => {
    // Given / When
    const decoded = Schema.decodeUnknownSync(HostAliasName)(name);
    // Then
    expect(decoded).toBe(name);
  },
);

test.each(["bad host", "*.x.test", "x.test:80", "x.test.", "-x.test"])("rejects HostAliasName %j", (name) => {
  // Given / When
  const decoded = Schema.decodeUnknownResult(HostAliasName)(name);
  // Then
  expect(Result.isFailure(decoded)).toBe(true);
});

test.each([
  "web",
  "localhost",
  "my_db.app.internal",
  "*.app.lndo.site",
  "*.localhost",
  "*.site",
  "127.0.0.1",
  "::1",
  "xn--bcher-kva.example",
  "_db.app.internal",
])("accepts CertificateName %s", (name) => {
  // Given / When
  const decoded = Schema.decodeUnknownSync(CertificateName)(name);
  // Then
  expect(decoded).toBe(name);
});

test.each([
  "*-app.lndo.site",
  "wild.*.lndo.site",
  "[::1]",
  "a.b.",
  "bücher.example",
  "fe80::1%eth0",
  "::1\n",
  `*.${longestHostname}`,
])("rejects CertificateName %j", (name) => {
  // Given / When
  const decoded = Schema.decodeUnknownResult(CertificateName)(name);
  // Then
  expect(Result.isFailure(decoded)).toBe(true);
});

test.each([
  ["localhost", "localhost"],
  ["app.localhost", "app.localhost"],
  ["app.lndo.site", "app.lndo.site"],
  ["*.app.lndo.site", "*.app.lndo.site"],
  ["*-app.lndo.site", "*.lndo.site"],
  ["api*.app.lndo.site", "*.app.lndo.site"],
  ["*.localhost", undefined],
  ["foo-*.localhost", undefined],
  ["api-*.localhost", undefined],
  ["a.*.localhost", undefined],
  ["*.*.localhost", undefined],
  ["*.site", undefined],
  ["*.demo.localhost", "*.demo.localhost"],
  ["api-*.demo.localhost", "*.demo.localhost"],
  ["wild.*.app.lndo.site", undefined],
  ["*.*.lndo.site", undefined],
  ["bad !*.app.lndo.site", undefined],
] as const)("certificateNameForHostname(%s) -> %s", (hostname, expected) => {
  // Given / When / Then
  expect(certificateNameForHostname(hostname)).toBe(expected);
});

test.each(["/", "/api", "/a:b", "/a%20b", "", "api", "/a b", "/api\n", "/a?b", "/a#b"])(
  "shares path-prefix validation: %j",
  (pathPrefix) => {
    // Given / When
    const decoded = Schema.decodeUnknownResult(RoutePathPrefix)(pathPrefix);
    // Then
    expect(Result.isSuccess(decoded)).toBe(Result.isSuccess(parseRoutePathPrefix(pathPrefix)));
  },
);

test.each([
  ["RouteHostname", RouteHostname],
  ["DomainName", DomainName],
  ["RoutePathPrefix", RoutePathPrefix],
  ["HostAliasName", HostAliasName],
  ["CertificateName", CertificateName],
] as const)("publishes %s pattern", (_name, schema) => {
  // Given / When
  const json = getJsonSchemaWithDeprecations(schema);
  // Then
  expect(JSON.stringify(json)).toMatch(/"pattern":|"format":|"anyOf":/);
});

test("RoutePlan published JSON Schema keeps object properties", () => {
  // Given / When
  const json = getJsonSchemaWithDeprecations(RoutePlan);
  // Then
  expect(json.type).toBe("object");
  expect(json.properties).toMatchObject({
    hostname: expect.anything(),
    scheme: expect.anything(),
    service: expect.anything(),
    backend: expect.anything(),
  });
});

test("rejects a port-bearing RoutePlan hostname on decode and encode", () => {
  // Given
  const route = {
    hostname: "app.lndo.site:8080",
    scheme: "https",
    service: "web",
    backend: { service: "web", protocol: "http", port: 80 },
  };
  // When
  const decoded = Schema.decodeUnknownResult(RoutePlan)(route);
  const encoded = Schema.encodeUnknownResult(RoutePlan)(route);
  // Then
  expect(Result.isFailure(decoded)).toBe(true);
  expect(Result.isFailure(encoded)).toBe(true);
  if (Result.isFailure(decoded)) expect(decoded.failure.message).toContain("hostname");
});

test.each([
  "app.lndo.site",
  "APP-1.lando.test",
  "localhost",
  "127.0.0.1",
  "8.3.app.lndo.site",
  "web.123a",
  "web.0xg",
  "web.*",
  "web.1*",
  "*.site",
  "xn--bcher-kva.example",
])("accepts URL-carriable route hostname %s", (hostname) => {
  // Given / When / Then
  expect(routeHostnameUrlProblem(hostname)).toBeUndefined();
});

test.each(["web.123", "127.1", "1.2.3.4.5", "010.1.1.1", "256.1.1.1", "web.0x1f", "web.0X", "*.123", "123"])(
  "refuses route hostname %s whose last label is read as a number",
  (hostname) => {
    // Given / When
    const problem = routeHostnameUrlProblem(hostname);
    // Then
    expect(problem).toBeDefined();
    expect(problem?.message).toContain(hostname);
    expect(problem?.message).toContain("number");
    expect(problem?.suggestion).toContain("127.0.0.1");
  },
);

test("matches the runtime URL parser for every concrete route hostname", () => {
  const hostnames = [
    "app.lndo.site",
    "APP-1.lando.test",
    "localhost",
    "127.0.0.1",
    "0.0.0.0",
    "8.3.app.lndo.site",
    "web.123a",
    "web.0xg",
    "web.123",
    "127.1",
    "1.2.3.4.5",
    "1.2.3.4",
    "010.1.1.1",
    "256.1.1.1",
    "web.0x1f",
    "web.0X",
    "web.0x",
    "web.00",
    "web.1.2.3.4",
    "123",
  ];
  for (const hostname of hostnames) {
    const carried = URL.parse(`http://${hostname}/`)?.hostname === hostname.toLowerCase();
    expect([hostname, routeHostnameUrlProblem(hostname) === undefined]).toEqual([hostname, carried]);
  }
});

test("still decodes a route hostname recorded before planning refused it", () => {
  // Given / When
  const decoded = Schema.decodeUnknownSync(RoutePlan)(routeFixture("web.123", "http"));
  // Then
  expect(decoded.hostname).toBe("web.123");
  expect(Schema.decodeUnknownSync(RouteHostname)("web.123")).toBe("web.123");
});

/** Every string of one to `length` characters over `alphabet`. */
const words = (alphabet: string, length: number): string[] => {
  const all: string[] = [];
  let last = [""];
  for (let size = 1; size <= length; size += 1) {
    last = last.flatMap((word) => [...alphabet].map((character) => word + character));
    all.push(...last);
  }
  return all;
};

test("two route patterns overlap exactly when some host matches both", () => {
  // Given every short pattern, and every host long enough to be the shortest one two of them share
  const patterns = words("a-.*", 3);
  const hosts = words("ab-.", 5);
  const matches = new Map(
    patterns.map((pattern) => [pattern, hosts.filter((host) => hostnameMatchesRoute(host, pattern))]),
  );
  // When
  const disagreements = patterns.flatMap((left) => {
    const shared = new Set(matches.get(left));
    return patterns.flatMap((right) => {
      const expected = matches.get(right)?.some((host) => shared.has(host)) ?? false;
      return hostnamePatternsOverlap(left, right) === expected ? [] : [`${left} ${right}`];
    });
  });
  // Then
  expect(disagreements).toEqual([]);
});

test.each([
  ["*.app.lndo.site", "docs*.app.lndo.site", true],
  ["*.APP.lndo.site", "docs-*.app.lndo.site", true],
  ["*-api.lndo.site", "docs-*.lndo.site", true],
  ["*.app.lndo.site", "*.lndo.site", false],
  ["a*.lndo.site", "b*.lndo.site", false],
  ["*.app.lndo.site", "docs.app.lndo.site", true],
  ["web.lndo.site", "web.lndo.site", true],
] as const)("%s and %s overlap: %s", (left, right, expected) => {
  expect(hostnamePatternsOverlap(left, right)).toBe(expected);
  expect(hostnamePatternsOverlap(right, left)).toBe(expected);
});

test("comparing the longest patterns with many wildcards stays fast", () => {
  const labels = (last: string) => [...Array.from({ length: 3 }, () => "*a".repeat(31)), last].join(".");
  const started = performance.now();
  expect(hostnamePatternsOverlap(labels("*b".repeat(30)), labels("*c".repeat(30)))).toBe(false);
  expect(performance.now() - started).toBeLessThan(1000);
});
